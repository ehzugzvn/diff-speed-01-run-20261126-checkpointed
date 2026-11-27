# diff-speed-01-run-20261126-checkpointed

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/ehzugzvn/diff-speed-01-run-20261126-checkpointed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/ehzugzvn/diff-speed-01-run-20261126-checkpointed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

A fast drop-in for makefun-diff 1.0.0 — entry for the [make.fun bounty](https://make.fun/bounty/diff-speed-01-run-20261126) "Diff two texts faster".

## Design: checkpointed V-history Myers

`solve.js` exports `run(input)`, returning byte-identical output to
makefun-diff 1.0.0's `diffPatch` for every input: same line splitting
(after every `\n`, `\r` stays part of its line), same prefix-then-suffix
trim, same greedy Myers search (furthest-x per diagonal, deletion preferred
on ties, no edge pruning, snakes followed to the end), same patch format
(`makefun-diff/1` header, hunks with 3 lines of context, runs at most 6
kept lines apart sharing a hunk, deletions before insertions, `%` after a
line with no trailing newline).

The speed comes from three changes that never change the path:

1. **Line interning** — one `Map` pass per text maps each line to an
   integer id, so every snake comparison is an int comparison.
2. **Typed-array V** — the search runs on a single reused `Int32Array`
   instead of allocating a path object per step.
3. **Checkpointed history** — only every 64th V-array is kept (~60
   snapshots, under 1 MB total). Backtracking re-runs the forward search
   inside one 64-wide segment at a time from its starting snapshot, writing
   each diagonal's furthest-x straight into a reused flat row buffer, which
   reproduces the exact same greedy path with ~2x the forward work and tiny
   memory.

`main.ts` is the harness driver: it reads `/input/cases.json`, answers each
case alone with `run`, and writes `/output/answers.json`.

## Verification

- Practice set: 4/4 byte-identical to the kit's expected answers.
- 24 fresh cases generated from other seeds/indices with the kit generator:
  24/24 byte-identical to the baseline vendor `diffPatch`.
- 19 hand-built edge cases (empty texts, identical texts, bare endings,
  CRLF, all-delete/all-insert, pure repeated lines): 19/19 exact.
- Local timing (same machine, median CPU over 7 runs/case, net of a
  null-entry control): ~2.3x faster than the house baseline in total.
