# PZD-64 occupancy sweep (isolated experiment)

Generated: 2026-12-08T20:29:43.224Z
Phase: **holdout**
Seeds: **1000** (offset 100000)
Engines: raw_v4
Bots: casual_lookahead
COE: candidates=6 budget=600
Corpus tag: `64c20af8a676fbcffc37e9ece8e126b0c54b948a13eb2e24e209816148aee15c`

Production defaults unchanged (Easy/Med/Hard occupied 10/15/22). Sweep uses ephemeral profile clones.
Fixed: boards 5/6/7, obstacles 1/2/4, base moves 25/22/20, specials 5/4/3, bonus caps 8/6/5, cascade/shift/score semantics.

## Results matrix (combo2+ of scoring moves / games-with-combo / bonusAvg)

| Config | Engine | Profile | Bot | combo2+ | games w/ combo | bonusAvg | earlyFull | score p50 | turns p50 | avgOcc |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| 16/15/18 | raw_v4 | easy | casual_lookahead | 4.50% | 36.00% | 0.017 | 1.80% | 3600 | 25 | 10.1 |
| 16/15/18 | raw_v4 | medium | casual_lookahead | 2.78% | 20.00% | 0.006 | 0.00% | 2900 | 22 | 10.7 |
| 16/15/18 | raw_v4 | hard | casual_lookahead | 3.53% | 25.40% | 0.014 | 0.00% | 2700 | 20 | 13.0 |
| 16/13/18 | raw_v4 | easy | casual_lookahead | 4.50% | 36.00% | 0.017 | 1.80% | 3600 | 25 | 10.1 |
| 16/13/18 | raw_v4 | medium | casual_lookahead | 2.09% | 14.30% | 0.005 | 0.00% | 2700 | 22 | 9.9 |
| 16/13/18 | raw_v4 | hard | casual_lookahead | 3.53% | 25.40% | 0.014 | 0.00% | 2700 | 20 | 13.0 |
| 14/15/18 | raw_v4 | easy | casual_lookahead | 2.99% | 23.60% | 0.008 | 1.10% | 3400 | 25 | 9.4 |
| 14/15/18 | raw_v4 | medium | casual_lookahead | 2.78% | 20.00% | 0.006 | 0.00% | 2900 | 22 | 10.7 |
| 14/15/18 | raw_v4 | hard | casual_lookahead | 3.53% | 25.40% | 0.014 | 0.00% | 2700 | 20 | 13.0 |
| 14/15/20 | raw_v4 | easy | casual_lookahead | 2.99% | 23.60% | 0.008 | 1.10% | 3400 | 25 | 9.4 |
| 14/15/20 | raw_v4 | medium | casual_lookahead | 2.78% | 20.00% | 0.006 | 0.00% | 2900 | 22 | 10.7 |
| 14/15/20 | raw_v4 | hard | casual_lookahead | 4.38% | 31.60% | 0.021 | 0.00% | 2900 | 20 | 13.8 |
| 10/15/22 | raw_v4 | easy | casual_lookahead | 1.55% | 11.30% | 0.000 | 0.10% | 3000 | 25 | 8.1 |
| 10/15/22 | raw_v4 | medium | casual_lookahead | 2.78% | 20.00% | 0.006 | 0.00% | 2900 | 22 | 10.7 |
| 10/15/22 | raw_v4 | hard | casual_lookahead | 5.07% | 38.70% | 0.038 | 0.00% | 3100 | 20 | 14.7 |

## Casual vs greedy proxy audit (raw_v4)

| Config | Profile | casual 2+ | greedy 2+ | casual−greedy | casual games w/ combo | greedy games w/ combo | casual turns p50 | greedy turns p50 |
|---|---|---:|---:|---:|---:|---:|---:|---:|

- Proxy validity: greedy prefers immediate matches then falls back to any legal placement; turns p50 should track casual closely. Large turn gaps indicate the match-only abort pathology.

## Ordering check (raw_v4 / casual_lookahead combo2+)

- 16/15/18: easy=4.50% medium=2.78% hard=3.53% ordered=false gamesCombo=36.00%/20.00%/25.40%
- 16/13/18: easy=4.50% medium=2.09% hard=3.53% ordered=false gamesCombo=36.00%/14.30%/25.40%
- 14/15/18: easy=2.99% medium=2.78% hard=3.53% ordered=false gamesCombo=23.60%/20.00%/25.40%
- 14/15/20: easy=2.99% medium=2.78% hard=4.38% ordered=false gamesCombo=23.60%/20.00%/31.60%
- 10/15/22: easy=1.55% medium=2.78% hard=5.07% ordered=false gamesCombo=11.30%/20.00%/38.70%

## Board diagnostics (initial, sample ≤40 boards, raw_v4)

| Config | Profile | genFail | meanNN | freeShift | shapes | dirs |
|---|---|---:|---:|---:|---|---|
| 16/15/18 | easy | 0 | 1.05 | 27.34% | {"triangle":0.353125,"diamond":0.3453125,"circle":0.3015625} | {"left":0.225,"down":0.253125,"up":0.2703125,"right":0.2515625} |
| 16/15/18 | medium | 0 | 1.20 | 50.33% | {"circle":0.29166666666666674,"triangle":0.35833333333333356,"diamond":0.3500000000000002} | {"down":0.2733333333333335,"up":0.24166666666666675,"right":0.2583333333333334,"left":0.22666666666666674} |
| 16/15/18 | hard | 0 | 1.25 | 49.17% | {"triangle":0.32777777777777783,"circle":0.32222222222222224,"diamond":0.35} | {"up":0.2791666666666667,"left":0.2569444444444444,"right":0.2458333333333333,"down":0.2180555555555555} |
| 16/13/18 | easy | 0 | 1.05 | 27.34% | {"triangle":0.353125,"diamond":0.3453125,"circle":0.3015625} | {"left":0.225,"down":0.253125,"up":0.2703125,"right":0.2515625} |
| 16/13/18 | medium | 0 | 1.29 | 51.54% | {"triangle":0.39230769230769236,"diamond":0.301923076923077,"circle":0.3057692307692308} | {"up":0.25384615384615394,"down":0.2653846153846155,"left":0.22884615384615387,"right":0.25192307692307697} |
| 16/13/18 | hard | 0 | 1.25 | 49.17% | {"triangle":0.32777777777777783,"circle":0.32222222222222224,"diamond":0.35} | {"up":0.2791666666666667,"left":0.2569444444444444,"right":0.2458333333333333,"down":0.2180555555555555} |
| 14/15/18 | easy | 0 | 1.10 | 34.11% | {"diamond":0.34107142857142864,"triangle":0.3464285714285715,"circle":0.31250000000000006} | {"left":0.24642857142857139,"right":0.2285714285714286,"down":0.2785714285714286,"up":0.24642857142857136} |
| 14/15/18 | medium | 0 | 1.20 | 50.33% | {"circle":0.29166666666666674,"triangle":0.35833333333333356,"diamond":0.3500000000000002} | {"down":0.2733333333333335,"up":0.24166666666666675,"right":0.2583333333333334,"left":0.22666666666666674} |
| 14/15/18 | hard | 0 | 1.25 | 49.17% | {"triangle":0.32777777777777783,"circle":0.32222222222222224,"diamond":0.35} | {"up":0.2791666666666667,"left":0.2569444444444444,"right":0.2458333333333333,"down":0.2180555555555555} |
| 14/15/20 | easy | 0 | 1.10 | 34.11% | {"diamond":0.34107142857142864,"triangle":0.3464285714285715,"circle":0.31250000000000006} | {"left":0.24642857142857139,"right":0.2285714285714286,"down":0.2785714285714286,"up":0.24642857142857136} |
| 14/15/20 | medium | 0 | 1.20 | 50.33% | {"circle":0.29166666666666674,"triangle":0.35833333333333356,"diamond":0.3500000000000002} | {"down":0.2733333333333335,"up":0.24166666666666675,"right":0.2583333333333334,"left":0.22666666666666674} |
| 14/15/20 | hard | 0 | 1.20 | 46.12% | {"diamond":0.34500000000000003,"circle":0.33499999999999996,"triangle":0.32000000000000006} | {"up":0.275,"right":0.26375000000000004,"down":0.21375000000000002,"left":0.24750000000000005} |
| 10/15/22 | easy | 0 | 1.24 | 50.50% | {"circle":0.335,"triangle":0.35750000000000004,"diamond":0.30749999999999994} | {"left":0.2625,"down":0.23749999999999996,"right":0.26250000000000007,"up":0.2375} |
| 10/15/22 | medium | 0 | 1.20 | 50.33% | {"circle":0.29166666666666674,"triangle":0.35833333333333356,"diamond":0.3500000000000002} | {"down":0.2733333333333335,"up":0.24166666666666675,"right":0.2583333333333334,"left":0.22666666666666674} |
| 10/15/22 | hard | 0 | 1.14 | 43.07% | {"diamond":0.3443181818181817,"circle":0.3329545454545454,"triangle":0.3227272727272727} | {"right":0.2386363636363636,"left":0.2409090909090909,"down":0.25909090909090904,"up":0.2613636363636364} |

## Top configurations (raw_v4 casual evidence score)

| Rank | Config | Easy/Med/Hard 2+ | ordered | Easy games w/ combo | Easy bonus | earlyFull max | Hard score p50 / infl. | score |
|---:|---|---|:---:|---:|---:|---:|---:|---:|
| 1 | 16/15/18 | 4.50% / 2.78% / 3.53% | false | 36.00% | 0.017 | 1.80% | 2700 / 0.87x | 1.765 |
| 2 | 16/13/18 | 4.50% / 2.09% / 3.53% | false | 36.00% | 0.017 | 1.80% | 2700 / 0.87x | 1.751 |
| 3 | 14/15/18 | 2.99% / 2.78% / 3.53% | false | 23.60% | 0.008 | 1.10% | 2700 / 0.87x | 1.151 |
| 4 | 14/15/20 | 2.99% / 2.78% / 4.38% | false | 23.60% | 0.008 | 1.10% | 2900 / 0.94x | 1.134 |
| 5 | 10/15/22 | 1.55% / 2.78% / 5.07% | false | 11.30% | 0.000 | 0.10% | 3100 / 1.00x | 0.491 |

## Notes

- No production `V4_DIFFICULTIES` mutation; owner approval required before default cutover.
- Candidate 14/15/20 prioritized in tune grid ordering but ranking is evidence-based.
- Spec 60/50/40 casual targets remain aspirational; report does not fabricate acceptance.
- Full 10k acceptance corpus remains a separate owner-gated step.
- Ranking engine for this report: **raw_v4**. Mid-game avgOcc often depletes below initial occupied — occupancy alone may not sustain combos.
