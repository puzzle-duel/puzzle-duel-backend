# PZD-64 balance experiment report

Generated: 2026-12-08T19:05:04.372Z
Seeds/profile: **80**
Engines: coe_v4
Bots: casual_lookahead
COE candidates/budget: 8 / 800
Corpus tag: `e58cfabab447a8147f58461cc24e8f67a477fad05cee14504b3bd398460fc9ba`

Candidate casual 2+ targets (spec §9, not fabricated acceptance): Easy 60% / Medium 50% / Hard 40%.
Budgets 5/4/3 and base move limits unchanged.

## coe_v4 / easy / casual_lookahead

- games: 80
- combo2+ rate (of scoring moves): 5.18%
- zero-combo game rate: 63.75%
- avg bonusGranted: 0.000
- score p50/p90/p99: 3000 / 3600 / 4100
- first 2+ turn p50: 1
- special planned/offered/cleared/jokerCleared: 400 / 391 / 196 / 0
- series latency p50/p95 ms: 13.05 / 16.29
- wave share among scoring moves: {"1":0.9481865284974094,"2":0.05181347150259067}
- wall play seconds: 1.0

## coe_v4 / medium / casual_lookahead

- games: 80
- combo2+ rate (of scoring moves): 9.86%
- zero-combo game rate: 31.25%
- avg bonusGranted: 0.050
- score p50/p90/p99: 3100 / 3800 / 4300
- first 2+ turn p50: 1
- special planned/offered/cleared/jokerCleared: 320 / 320 / 163 / 0
- series latency p50/p95 ms: 20.46 / 24.78
- wave share among scoring moves: {"1":0.9014084507042254,"2":0.09154929577464789,"3":0.007042253521126761}
- wall play seconds: 1.7

## coe_v4 / hard / casual_lookahead

- games: 80
- combo2+ rate (of scoring moves): 5.96%
- zero-combo game rate: 55.00%
- avg bonusGranted: 0.025
- score p50/p90/p99: 3200 / 4100 / 4900
- first 2+ turn p50: 2
- special planned/offered/cleared/jokerCleared: 240 / 240 / 118 / 0
- series latency p50/p95 ms: 29.24 / 33.00
- wave share among scoring moves: {"1":0.9403669724770642,"2":0.05657492354740061,"3":0.0030581039755351682}
- wall play seconds: 2.4

## Ordering check (casual_lookahead combo2+ on scoring moves)

- coe_v4: easy=5.18% medium=9.86% hard=5.96% orderedEasy≥Med≥Hard=false

## Notes

- Balance acceptance is NOT claimed; owner gates O1–O7 unchanged.
- COE parameters above are the reproducible staged settings; full 16×10000 envelope remains CPU-bound.
- Legacy engine has no special stones; special metrics are v4-only.
- Before (raw greedy) rates from prior report: easy 1.21% / medium 2.71% / hard 4.92%.
