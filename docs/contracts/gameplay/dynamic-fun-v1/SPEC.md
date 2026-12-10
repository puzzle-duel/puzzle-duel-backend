# Ranked Dynamic Fun contract v1 — language-independent specification

**Feature:** PZD-64 Phase 1C. **Reference implementation:** Dart `packages/puzzle_duel_rules/lib/src/tournament_dynamic_fun.dart` (client repo). **Port:** TypeScript `src/engine/dynamic-fun/` (this repo). Any third implementation must reproduce `fixtures/` byte-for-byte; prose never overrides the fixtures.

## 1. Identities (all four are pinned together; none may change in place)

| Identity | Value |
| --- | --- |
| Rules | `core-001.v3.dynamic-fun.v1` |
| Generator | `gen-001.tournament.dynamic-fun.v1` |
| Balance | `tournament.dynamic-fun.balance.v1` |
| Math | `dfd-math.v1` |

Board physics are CORE-001.v3 unchanged (placement-first arrow move, runs ≥3, union clear, simultaneous one-cell post-clear shift, cascading ×wave score). Only the **offer replenishment** differs. `core-001.v3` and `core-001.v4` are not redefined.

## 2. Balance

| Difficulty | Board | Moves | Occupied | Obstacles | Offers | Specials | Bonus |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| easy | 5 | 25 | 10 | 1 | 3 | 0 | 0 |
| medium | 6 | 22 | 15 | 2 | 3 | 0 | 0 |
| hard | 7 | 20 | 22 | 4 | 3 | 0 | 0 |

Daily series E1 E2 E3 M1 M2 H1 = 139 moves. Difficulty parameters (per mille): easy β 2500 / ε 200 / entropy target 800; medium 1800 / 300 / 850; hard 1200 / 400 / 900.

## 3. Arithmetic

- Integers: all `idiv` is truncating division toward zero (Dart `~/`). Seeds are unsigned 32-bit; XOR-mix is `(a ^ b ^ …) >>> 0`; multiplications by golden constants are performed in IEEE double then XOR-truncated to 32 bits exactly as the reference does (the fixtures fix the result).
- `round` = ties away from zero (Dart `double.round`).
- `exp`/`log` = fdlibm 5.3 (Java `StrictMath`), implemented with IEEE-754 basic operations only. Host `Math.exp`/`Math.log` are forbidden (V8 differs in 8 exp / 171 log cases of the 56,339-vector corpus).
- Constants by bit pattern: `ln2 = 0x3FE62E42FEFA39EF`; fatigue weights `0.72^age`, age 0..7 = `3FF0000000000000, 3FE70A3D70A3D70A, 3FE096BB98C7E282, 3FD7E34B945308BB, 3FD133033797F1CE, 3FC8C4568D7EA3E1, 3FC1D50B1E32388D, 3FB9ADA99C1F5BAC`; combo utility `round(1000·ln(1+k)/ln 6)` for k = 0..5 = `0, 387, 613, 774, 898, 1000`.
- RNG: PCG32 exactly as `gen-001.v1` (`seed32`, `randBound` with rejection) — see client `docs/contracts/generator/gen-001.v1/`.

## 4. Seed domains

| Use | Seed |
| --- | --- |
| Board domain | `seed ^ 0xDF64E001` |
| Candidate probe jitter | `seed ^ (0xDF50 ^ candidate·0x9E3779B9)` |
| Permutation pool (cycle c) | `seed ^ 0xDF900101 ^ c·0x9E3779B9` |
| Replenishment sample | `seed ^ 0xDF5A3700 ^ turnsUsed·0x9E3779B9 ^ offerIndex·0x85EBCA6B ^ generatedCount·0xC2B2AE35` |
| Initial offer slot s | `seed ^ 0xDF111700 ^ s·0x9E3779B9 ^ poolLength·17` |

Daily subgame seed: first 4 bytes (big-endian) of `sha256("PZD-DAILY-001|pzd-daily-dfd-v1|gen-001.tournament.dynamic-fun.v1|tournament.dynamic-fun.balance.v1|<UTC date>|<ordinal>|<attempt>")`, attempts 0..63 until the start board differs from the same slot of the previous day and of pinned neighbours.

**No other inputs exist.** Player/account/device identity, advertising, spending, level, win/loss history, client wall-clock, latency and client randomness are not parameters of any function in this contract.

## 5. Initial generation (8 candidates, 256 board attempts, 120 legal probes)

1. Board: choose `obstacles` cells by partial Fisher–Yates over row-major cells (sorted row, column), then `occupied` cells from the remaining cells, each filled with `shape = randBound(3)`, `direction = randBound(4)`; reject if any orthogonal same-shape run ≥3 exists.
2. Pool: the 12 regular pieces (3 shapes × 4 directions, shape-major) Fisher–Yates shuffled with the cycle-c pool seed. Exhausted pools advance `cycleIndex`.
3. Three initial offers: per slot prefer (70%) pieces whose shape is not yet offered.
4. `futurePieces` are `moveLimit − 1` fixed placeholders (`shape[i mod 3]`, `direction[i mod 4]`); they are never drawn.
5. Candidate score: probe legal placements of the offers (≤120), `combo·10 + waves·3 + scoreDelta ~/ 100` per clearing placement, `+20/40/80` for combo ≥2/≥3/≥5, `−50` if nothing clears, `−1000` if nothing is legal, plus probe jitter `randBound(3)`. Highest score wins; ties go to the lower candidate index.

## 6. Transition order (one accepted move)

placement → match groups → clear/shift waves → score → combo trace → settle → **replenish only the consumed slot** → advance pool/history → terminal status → commit.

- The settled board after CORE-001.v3 resolution must leave every non-consumed offer unchanged.
- Replenishment evaluates every remaining pool piece in the consumed slot on the settled board (features: legal placements, action, setup, directional, strategic, board potential), builds hierarchical colour→direction softmax weights with ε-uniform mix, retries once with β·3/4 if normalized entropy < target − 150, then samples with the replenishment seed. The chosen piece leaves the pool; its shape is appended to `recentShapes` (last 8).
- Terminal status is re-derived on the replenished board (`move_limit_reached`, or `no_legal_moves`).
- Rejected, unsafe, duplicate or post-terminal moves change nothing: no pool draw, no history, no revision.

## 7. State envelope and hash

```json
{"contract":"core-001.v3.dynamic-fun.v1","generatorVersion":"gen-001.tournament.dynamic-fun.v1",
 "balanceVersion":"tournament.dynamic-fun.balance.v1","mathVersion":"dfd-math.v1",
 "subgameSeed":<u32>,"board":<CORE-001.v3 state JSON>,
 "supply":{"cycleIndex":<0..64>,"remainingPool":[<piece>…],"recentShapes":[<shape>…],"generatedCount":<int>}}
```

Closed schema: unknown or missing fields, identity mismatches, pool not a subsequence of its cycle permutation, history/generated-count inconsistencies, or a board whose balance does not match fail closed. `stateHash = sha256(canonicalJsonV3(envelope))` — the hash covers the adaptive supply, so a forged pool or history is detected.

## 8. Fairness invariant

Same initial envelope + same pinned identities + same seed + same ordered accepted moves ⇒ identical offers, pool, boards, combo trace, score and hash, on every implementation and host.

## 9. Conformance evidence

`fixtures/` (initial, full-game greedy/random, math vectors), `parity-evidence.json`, live Dart↔TS CI step in `.github/workflows/pzd-39-stage-e-pg.yml` (`PZD_REQUIRE_DART_PARITY=1`, fails closed on skip).
