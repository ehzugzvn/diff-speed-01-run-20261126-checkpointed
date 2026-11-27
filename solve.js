// Checkpointed V-history Myers diff — a fast drop-in for makefun-diff 1.0.0.
//
// The patch rule reproduced here is make.fun's own: lines are cut after every
// "\n" (a "\r" stays part of its line, a last line with no "\n" is a line too);
// the common prefix of lines is kept, then the common suffix of what is left;
// between them Myers's greedy search runs from the first lines, keeping on
// each diagonal the path furthest into the old text and preferring a deletion
// when a deletion and an insertion reach the same point, never moving past
// either text's end, pruning no edge diagonal, and following every run of
// equal lines as far as it goes; the first path to reach both ends wins.
//
// Speed comes from three changes over the reference program, none of which
// changes the path: lines are interned to integer ids (one Map pass per text,
// so every snake comparison is an int comparison), the search runs on a
// single reused Int32Array V instead of allocating a path object per step,
// and only every 64th V-array is kept — backtracking re-runs the forward
// search inside one 64-wide segment at a time from its starting snapshot,
// which reproduces the exact same greedy path with ~2x the forward work and
// a few hundred kilobytes of history instead of tens of megabytes.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** How many d-values apart the kept V snapshots are. */
const CHECKPOINT = 64;

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function linesOf(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    if (idx === -1) break;
    lines.push(text.slice(start, idx + 1));
    start = idx + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** The integer id of each line, shared across both texts so equal lines share an id. */
function intern(lines, map) {
  const ids = new Int32Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    let id = map.get(s);
    if (id === undefined) {
      id = map.size;
      map.set(s, id);
    }
    ids[i] = id;
  }
  return ids;
}

// ---------------------------------------------------------------- Myers's search

/**
 * One forward step: from V holding the furthest-x values of d - 1 (in the
 * slots whose diagonal has d - 1's parity), compute the furthest-x values of
 * d into the same array and return the diagonal k that reaches both ends,
 * or -1000000 when no diagonal does. x here is old lines consumed, so the
 * point on diagonal k is (x, x - k); a stored -1 means no path.
 */
function forwardStep(V, off, d, A, B, n, m) {
  let vi = off - d;
  for (let k = -d; k <= d; k += 2, vi += 2) {
    const prevDel = V[vi - 1];
    const prevIns = V[vi + 1];
    const canDel = prevDel >= 0 && prevDel < n;
    const canIns = prevIns >= 0 && prevIns - (k + 1) < m;
    if (!canDel && !canIns) {
      V[vi] = -1;
      continue;
    }
    // Deletion when it reaches at least as far into the old text as the insertion.
    let x = canDel && (!canIns || prevDel + 1 >= prevIns) ? prevDel + 1 : prevIns;
    let y = x - k;
    while (x < n && y < m && A[x] === B[y]) {
      x++;
      y++;
    }
    V[vi] = x;
    if (x === n && y === m) return k;
  }
  return -1000000;
}

/**
 * Re-run the forward search over one checkpoint segment (d0, d1] starting
 * from the snapshot at d0, writing each d's furthest-x values into a row of
 * the reused flat buffer (row d - d0, column (k + d) / 2, one column per
 * diagonal that d reaches), row 0 copied from the snapshot. Writing the rows
 * as the search runs costs one store per point and no per-d allocation or
 * copy. Returns flat.
 */
function rerunSegment(d0, d1, checkpoints, A, B, n, m, off, W, flat, width) {
  W.fill(-1);
  const snap = checkpoints[d0];
  W.set(snap, off - d0);
  for (let k = -d0, c = 0; k <= d0; k += 2, c++) flat[c] = snap[k + d0];
  for (let d = d0 + 1; d <= d1; d++) {
    const rowBase = (d - d0) * width;
    let vi = off - d;
    for (let k = -d; k <= d; k += 2, vi += 2) {
      const prevDel = W[vi - 1];
      const prevIns = W[vi + 1];
      const canDel = prevDel >= 0 && prevDel < n;
      const canIns = prevIns >= 0 && prevIns - (k + 1) < m;
      const col = rowBase + (k + d) / 2;
      if (!canDel && !canIns) {
        W[vi] = -1;
        flat[col] = -1;
        continue;
      }
      let x = canDel && (!canIns || prevDel + 1 >= prevIns) ? prevDel + 1 : prevIns;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) {
        x++;
        y++;
      }
      W[vi] = x;
      flat[col] = x;
    }
  }
  return flat;
}

/**
 * The edit script of the middle (after prefix/suffix trim) as a forward
 * Uint8Array of KEEP / DELETE / INSERT, one entry per line consumed.
 */
function myersOps(A, B, n, m) {
  if (n === 0 && m === 0) return new Uint8Array(0);
  const off = n + m + 1;
  const size = 2 * (n + m) + 3;
  const V = new Int32Array(size).fill(-1);
  const checkpoints = [];

  // d = 0: the snake from (0, 0).
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  V[off] = x;
  checkpoints[0] = V.slice(off, off + 1);

  let D;
  if (x === n && x === m) {
    D = 0;
  } else {
    D = -1;
    for (let d = 1; ; d++) {
      if (forwardStep(V, off, d, A, B, n, m) !== -1000000) {
        D = d;
        break;
      }
      if (d % CHECKPOINT === 0) checkpoints[d] = V.slice(off - d, off + d + 1);
    }
  }

  // Backtrack segment by segment, collecting ops in reverse. The flat row
  // buffer and the working V array are allocated once and reused per segment.
  const W = new Int32Array(size);
  const width = D + 1;
  const flat = new Int32Array((CHECKPOINT + 1) * width);
  const opsRev = [];
  let curD = D;
  let curK = n - m;
  let curX = n;
  while (curD > 0) {
    let d0 = Math.floor(curD / CHECKPOINT) * CHECKPOINT;
    // A segment must end strictly above its start: when curD is itself a
    // checkpoint, backtrack the segment below it instead.
    if (d0 === curD) d0 -= CHECKPOINT;
    rerunSegment(d0, curD, checkpoints, A, B, n, m, off, W, flat, width);
    for (let d = curD; d > d0; d--) {
      const prev = d - 1;
      const rowBase = (prev - d0) * width;
      const k = curK;
      const xEnd = curX;
      const lo = -prev;
      const hi = prev;
      const prevDel = k - 1 >= lo && k - 1 <= hi ? flat[rowBase + (k - 1 + prev) / 2] : -1;
      const prevIns = k + 1 >= lo && k + 1 <= hi ? flat[rowBase + (k + 1 + prev) / 2] : -1;
      const canDel = prevDel >= 0 && prevDel < n;
      const canIns = prevIns >= 0 && prevIns - (k + 1) < m;
      if (canDel && (!canIns || prevDel + 1 >= prevIns)) {
        // A deletion: one old line, then the snake that followed it.
        const xAfter = prevDel + 1;
        for (let i = xEnd - xAfter; i > 0; i--) opsRev.push(KEEP);
        opsRev.push(DELETE);
        curK = k - 1;
        curX = prevDel;
      } else if (canIns) {
        // An insertion: one new line, then the snake that followed it.
        const xAfter = prevIns;
        for (let i = xEnd - xAfter; i > 0; i--) opsRev.push(KEEP);
        opsRev.push(INSERT);
        curK = k + 1;
        curX = prevIns;
      } else {
        throw new Error('makefun-diff: backtrack reached a dead end');
      }
    }
    curD = d0;
    if (d0 === 0) {
      for (let i = curX; i > 0; i--) opsRev.push(KEEP);
    }
  }
  if (D === 0) {
    for (let i = x; i > 0; i--) opsRev.push(KEEP);
  }

  const ops = new Uint8Array(opsRev.length);
  for (let i = 0; i < opsRev.length; i++) ops[i] = opsRev[opsRev.length - 1 - i];
  return ops;
}

// ---------------------------------------------------------------- the patch

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new. */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const a = linesOf(input.old);
  const b = linesOf(input.new);
  const A = intern(a, map);
  const B = intern(b, map);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const mid = myersOps(
    A.subarray(prefix, n - suffix),
    B.subarray(prefix, m - suffix),
    n - prefix - suffix,
    m - prefix - suffix,
  );

  // The full op stream: prefix keeps, the middle script, suffix keeps.
  const ops = new Uint8Array(prefix + mid.length + suffix);
  ops.fill(KEEP, 0, prefix);
  ops.set(mid, prefix);
  ops.fill(KEEP, prefix + mid.length);

  // Coalesce the op stream into runs.
  const runs = [];
  for (let i = 0; i < ops.length; i++) {
    const kind = ops[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === kind) last.count++;
    else runs.push({ kind, count: 1 });
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
