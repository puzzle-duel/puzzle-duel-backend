# PZD-64 balance charts (n=100 staged corpus)

Parameters: seeds=1..100; COE candidates=6, nodeBudget=600; bots as labeled.
Candidate casual 2+ targets (spec §9): Easy 60% / Medium 50% / Hard 40% — **not** claimed as met.

## Before vs after — casual_lookahead combo2+ (scoring moves)

| Profile | Prior raw 10k greedy* | raw_v4 casual n=100 | coe_v4 casual n=100 |
|---------|----------------------:|--------------------:|--------------------:|
| Easy    | 1.21% (greedy)        | 1.30%               | **5.10%**           |
| Medium  | 2.71% (greedy)        | 2.79%               | **8.66%**           |
| Hard    | 4.92% (greedy)        | 5.15%               | **8.70%**           |

\*Prior report: `docs/engine/PZD-64-GEN-V2-SIM-REPORT.md` (raw generator, greedy bot).

```text
casual_lookahead combo2+ (%)

Easy    raw ██░░░░░░░░░░░░░░░░░░  1.3
Easy    coe █████░░░░░░░░░░░░░░░  5.1   ← uplift vs raw
Medium  raw ███░░░░░░░░░░░░░░░░░  2.8
Medium  coe █████████░░░░░░░░░░░  8.7
Hard    raw █████░░░░░░░░░░░░░░░  5.2
Hard    coe █████████░░░░░░░░░░░  8.7
target  Easy ████████████████████ 60
```

Ordering Easy ≥ Medium ≥ Hard for casual: **FAIL** on raw and coe (n=100).
COE reduces the Easy↔Hard gap (raw Hard−Easy ≈ 3.9pp → coe ≈ 3.6pp) and lifts Easy accessibility, but Hard remains too combo-rich for the product ordering.

## Greedy immediate match combo2+

| Profile | raw_v4 | coe_v4 |
|---------|-------:|-------:|
| Easy    | 2.66%  | 17.80% |
| Medium  | 7.46%  | 28.77% |
| Hard    | 11.11% | 20.46% |

## Bonus utilization (avg bonusGranted / game)

| Engine/bot (easy) | bonus |
|-------------------|------:|
| raw greedy        | 0.000 |
| coe greedy        | 0.010 |
| coe expert_beam   | 0.020 |
| coe hard expert   | 0.150 |

Bonus opportunities remain rare on Easy; Hard expert sees more grants (still << cap).

## Repro

```bash
npm run sim:pzd64-balance -- --seeds=100 --engines=legacy,raw_v4,coe_v4 \
  --bots=random_legal,greedy_immediate_match,casual_lookahead,expert_beam \
  --coe-candidates=6 --coe-budget=600 \
  --out=docs/engine/PZD-64-BALANCE-REPORT-100.md
```

Legacy n=100 shows 0% measured 2+ with current v3 bot harness (paired-seed baseline only; geometry/rules differ from v4).

## After Hard ranking density demotion (coe_v4 n=100, cand=8 budget=800)

See `PZD-64-BALANCE-REPORT-COE-HARDFIX-100.md`.
## Ordering check (casual_lookahead combo2+ on scoring moves)

- coe_v4: easy=6.05% medium=9.94% hard=6.01% orderedEasy≥Med≥Hard=false

## Notes


## Post-tuning COE casual ordering probes

| Run | Easy | Medium | Hard | Easy≥Med≥Hard |
|-----|-----:|-------:|-----:|:-------------:|
| coe n=100 cand6 (pre Hard density demotion) | 5.10 | 8.66 | 8.70 | no |
| coe n=100 cand8 Hard density demotion | 6.05 | 9.94 | 6.01 | no (Hard fixed under Medium) |
| coe n=80 cand8 Easy/Medium split ranking | 5.18 | 9.86 | 5.96 | no |

Honest gap: without changing approved 5/4/3 specials or base move/occupancy budgets, Medium geometry still yields higher casual mid-game combo rates than Easy. Owner gate required for profile occupancy/move-limit retune if Easy>Medium>Hard is a hard acceptance.

Full 10k×COE×4-bot acceptance corpus: **NOT_RUN** (CPU). Staged n=100 full matrix + n=80 ordering probe recorded.
