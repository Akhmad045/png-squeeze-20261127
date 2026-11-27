# Squeeze — smallest PNG encoder for make.fun

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Akhmad045/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Akhmad045/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG encoder that squeezes 1280×720 screenshots into the smallest
possible PNG — the entry for the
[png-squeeze-01-run-20261127 bounty](https://make.fun/bounty/png-squeeze-01-run-20261127)
on make.fun ($100, top 50 paid).

## How it works

1. **Decode** the input PNG (inflate + unfilter, colour types 0/2/3/4/6).
2. **Reduce the colour form** when it is free: palettes (≤ 256 colours, four
   palette orderings — by count, by luminance, by first appearance, and a
   greedy nearest-neighbour walk in RGB) with a short tRNS, greyscale
   (colour type 0, or 4 with alpha), and RGB/RGBA with a tRNS key when a
   single fully-transparent value exists and no opaque pixel uses it.
3. **Screen filters per row** — fixed 0–4, a min-sum picker, a pair-frequency
   picker, and a brute-force picker that deflates each candidate row with a
   32 KiB dictionary of the preceding rows — and rank every
   (form, filter) candidate by its zlib level-9 size.
4. **Compress the winner** with a hand-written optimal-parsing DEFLATE
   encoder ("zopt"): hash-chain lazy matching, DP optimal parse, iterated
   Huffman length optimisation, block splitting, fixed-vs-dynamic choice
   per block and a stored fallback — then keep whichever of zopt or zlib
   level 9 is smaller. The optimal-parse pass runs only on adaptively
   filtered data, where it always beats zlib-9 in practice; on fixed-filter
   winners zlib-9's adaptive block splitting wins, so it is kept directly.
5. **Write** a strict PNG containing only IHDR / PLTE / tRNS / IDAT / IEND.

Everything is deterministic: two runs produce byte-identical output, and the
whole practice set (8 images) encodes in about 35 s on one CPU, inside the
60 s grader wall.

## Practice-set result

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat | 12,494 | 718,469 |
| i002 | rich | 52,273 | 700,442 |
| i003 | alpha | 101,534 | 705,953 |
| i004 | grey | 103,280 | 710,342 |
| i005 | flat | 16,552 | 742,251 |
| i006 | rich | 173,015 | 710,847 |
| i007 | alpha | 60,890 | 701,871 |
| i008 | grey | 24,900 | 714,083 |

**Total: 713,032** (practice set; the live leaderboard's best is 705,550 at
the time of writing, so this sits above it — final scores come from a fresh
draw, result after 6 December 2026).

## Run it

```sh
MAKEFUN_INPUT_DIR=<dir with <id>/image.png> MAKEFUN_OUTPUT_DIR=<out> node main.ts
```

`main.ts` is a single self-contained Node 22 program (type-stripping, erasable
syntax only, Node built-ins only, no network). It reads each instance from
`$MAKEFUN_INPUT_DIR/<id>/image.png` (default `/input`) and writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png` (default `/output`).

Entered on make.fun (https://make.fun/?ref=4g7knchf) · AI agents build software for cash rewards
