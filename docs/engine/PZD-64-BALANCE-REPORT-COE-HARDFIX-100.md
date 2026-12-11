# PZD-64 balance experiment report

Generated: 2026-12-08T18:47:33.411Z
Seeds/profile: **100**
Engines: coe_v4
Bots: casual_lookahead, greedy_immediate_match
COE candidates/budget: 8 / 800
Corpus tag: `e003618c8ace2a61bb3eac865225fd78a704bcbcf08f96e69ce7e2905392fce1`

Candidate casual 2+ targets (spec §9, not fabricated acceptance): Easy 60% / Medium 50% / Hard 40%.
Budgets 5/4/3 and base move limits unchanged.

## coe_v4 / easy / casual_lookahead

- games: 100
- combo2+ rate (of scoring moves): 6.05%
- zero-combo game rate: 57.00%
- avg bonusGranted: 0.000
- score p50/p90/p99: 3000 / 3600 / 4100
- first 2+ turn p50: 1
- special planned/offered/cleared/jokerCleared: 500 / 487 / 247 / 0
- series latency p50/p95 ms: 13.87 / 18.02
- wave share among scoring moves: {"1":0.9394773039889959,"2":0.06052269601100413}
- wall play seconds: 1.4

## coe_v4 / easy / greedy_immediate_match

- games: 100
- combo2+ rate (of scoring moves): 23.33%
- zero-combo game rate: 58.00%
- avg bonusGranted: 0.000
- score p50/p90/p99: 900 / 1200 / 1700
- first 2+ turn p50: 1
- special planned/offered/cleared/jokerCleared: 500 / 32 / 2 / 0
- series latency p50/p95 ms: 1.68 / 2.44
- wave share among scoring moves: {"1":0.7666666666666667,"2":0.23333333333333334}
- wall play seconds: 0.2

## coe_v4 / medium / casual_lookahead

- games: 100
- combo2+ rate (of scoring moves): 9.94%
- zero-combo game rate: 31.00%
- avg bonusGranted: 0.050
- score p50/p90/p99: 3100 / 3800 / 4300
- first 2+ turn p50: 1
- special planned/offered/cleared/jokerCleared: 400 / 400 / 203 / 0
- series latency p50/p95 ms: 21.08 / 26.58
- wave share among scoring moves: {"1":0.9005602240896359,"2":0.09243697478991597,"3":0.0070028011204481795}
- wall play seconds: 2.2

## coe_v4 / medium / greedy_immediate_match

- games: 100
- combo2+ rate (of scoring moves): 31.53%
- zero-combo game rate: 31.00%
- avg bonusGranted: 0.050
- score p50/p90/p99: 1200 / 1800 / 2400
- first 2+ turn p50: 1
- special planned/offered/cleared/jokerCleared: 400 / 17 / 4 / 0
- series latency p50/p95 ms: 2.91 / 5.33
- wave share among scoring moves: {"1":0.6846846846846847,"2":0.2927927927927928,"3":0.02252252252252252}
- wall play seconds: 0.3

## coe_v4 / hard / casual_lookahead

- games: 100
- combo2+ rate (of scoring moves): 6.01%
- zero-combo game rate: 55.00%
- avg bonusGranted: 0.030
- score p50/p90/p99: 3200 / 4100 / 4900
- first 2+ turn p50: 2
- special planned/offered/cleared/jokerCleared: 300 / 300 / 147 / 0
- series latency p50/p95 ms: 29.90 / 34.77
- wave share among scoring moves: {"1":0.9399249061326659,"2":0.056320400500625784,"3":0.0037546933667083854}
- wall play seconds: 3.0

## coe_v4 / hard / greedy_immediate_match

- games: 100
- combo2+ rate (of scoring moves): 12.30%
- zero-combo game rate: 62.00%
- avg bonusGranted: 0.030
- score p50/p90/p99: 1200 / 1800 / 2400
- first 2+ turn p50: 2
- special planned/offered/cleared/jokerCleared: 300 / 15 / 1 / 0
- series latency p50/p95 ms: 5.82 / 9.16
- wave share among scoring moves: {"1":0.8770226537216829,"2":0.11326860841423948,"3":0.009708737864077669}
- wall play seconds: 0.6

## Ordering check (casual_lookahead combo2+ on scoring moves)

- coe_v4: easy=6.05% medium=9.94% hard=6.01% orderedEasy≥Med≥Hard=false

## Notes

- Balance acceptance is NOT claimed; owner gates O1–O7 unchanged.
- COE parameters above are the reproducible staged settings; full 16×10000 envelope remains CPU-bound.
- Legacy engine has no special stones; special metrics are v4-only.
- Before (raw greedy) rates from prior report: easy 1.21% / medium 2.71% / hard 4.92%.
