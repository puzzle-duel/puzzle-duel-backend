# PZD-64 occupancy sweep (isolated experiment)

Generated: 2026-12-08T19:37:33.299Z
Phase: **tune**
Seeds: **80** (offset 0)
Engines: raw_v4, coe_v4
Bots: casual_lookahead, greedy_immediate_match
COE: candidates=6 budget=600
Corpus tag: `23e2ba2a5d32d82148aae92e9c48d3e425c8890c237e203dad8dda23ff61941e`

Production defaults unchanged (Easy/Med/Hard occupied 10/15/22). Sweep uses ephemeral profile clones.
Fixed: boards 5/6/7, obstacles 1/2/4, base moves 25/22/20, specials 5/4/3, bonus caps 8/6/5, cascade/shift/score semantics.

## Results matrix (combo2+ of scoring moves / games-with-combo / bonusAvg)

| Config | Engine | Profile | Bot | combo2+ | games w/ combo | bonusAvg | earlyFull | score p50 | turns p50 | avgOcc |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| 16/13/18 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/13/18 | raw_v4 | easy | greedy_immediate_match | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/13/18 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 16/13/18 | raw_v4 | medium | greedy_immediate_match | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 16/13/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 16/13/18 | raw_v4 | hard | greedy_immediate_match | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 16/13/18 | coe_v4 | easy | casual_lookahead | 10.64% | 83.75% | 0.050 | 0.00% | 3800 | 25 | 9.2 |
| 16/13/18 | coe_v4 | easy | greedy_immediate_match | 10.64% | 83.75% | 0.050 | 0.00% | 3800 | 25 | 9.2 |
| 16/13/18 | coe_v4 | medium | casual_lookahead | 7.83% | 53.75% | 0.013 | 0.00% | 2900 | 22 | 9.3 |
| 16/13/18 | coe_v4 | medium | greedy_immediate_match | 7.83% | 53.75% | 0.013 | 0.00% | 2900 | 22 | 9.3 |
| 16/13/18 | coe_v4 | hard | casual_lookahead | 8.48% | 56.25% | 0.050 | 0.00% | 2800 | 20 | 13.0 |
| 16/13/18 | coe_v4 | hard | greedy_immediate_match | 8.48% | 56.25% | 0.050 | 0.00% | 2800 | 20 | 13.0 |
| 16/15/18 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/15/18 | raw_v4 | easy | greedy_immediate_match | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/15/18 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 16/15/18 | raw_v4 | medium | greedy_immediate_match | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 16/15/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 16/15/18 | raw_v4 | hard | greedy_immediate_match | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 16/15/18 | coe_v4 | easy | casual_lookahead | 10.64% | 83.75% | 0.050 | 0.00% | 3800 | 25 | 9.2 |
| 16/15/18 | coe_v4 | easy | greedy_immediate_match | 10.64% | 83.75% | 0.050 | 0.00% | 3800 | 25 | 9.2 |
| 16/15/18 | coe_v4 | medium | casual_lookahead | 9.00% | 65.00% | 0.050 | 0.00% | 3200 | 22 | 9.6 |
| 16/15/18 | coe_v4 | medium | greedy_immediate_match | 9.00% | 65.00% | 0.050 | 0.00% | 3200 | 22 | 9.6 |
| 16/15/18 | coe_v4 | hard | casual_lookahead | 8.48% | 56.25% | 0.050 | 0.00% | 2800 | 20 | 13.0 |
| 16/15/18 | coe_v4 | hard | greedy_immediate_match | 8.48% | 56.25% | 0.050 | 0.00% | 2800 | 20 | 13.0 |
| 14/15/18 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/15/18 | raw_v4 | easy | greedy_immediate_match | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/15/18 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 14/15/18 | raw_v4 | medium | greedy_immediate_match | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 14/15/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 14/15/18 | raw_v4 | hard | greedy_immediate_match | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 14/15/18 | coe_v4 | easy | casual_lookahead | 8.75% | 68.75% | 0.037 | 0.00% | 3600 | 25 | 8.8 |
| 14/15/18 | coe_v4 | easy | greedy_immediate_match | 8.75% | 68.75% | 0.037 | 0.00% | 3600 | 25 | 8.8 |
| 14/15/18 | coe_v4 | medium | casual_lookahead | 9.00% | 65.00% | 0.050 | 0.00% | 3200 | 22 | 9.6 |
| 14/15/18 | coe_v4 | medium | greedy_immediate_match | 9.00% | 65.00% | 0.050 | 0.00% | 3200 | 22 | 9.6 |
| 14/15/18 | coe_v4 | hard | casual_lookahead | 8.48% | 56.25% | 0.050 | 0.00% | 2800 | 20 | 13.0 |
| 14/15/18 | coe_v4 | hard | greedy_immediate_match | 8.48% | 56.25% | 0.050 | 0.00% | 2800 | 20 | 13.0 |
| 14/13/18 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/13/18 | raw_v4 | easy | greedy_immediate_match | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/13/18 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 14/13/18 | raw_v4 | medium | greedy_immediate_match | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 14/13/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 14/13/18 | raw_v4 | hard | greedy_immediate_match | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 14/13/18 | coe_v4 | easy | casual_lookahead | 8.75% | 68.75% | 0.037 | 0.00% | 3600 | 25 | 8.8 |
| 14/13/18 | coe_v4 | easy | greedy_immediate_match | 8.75% | 68.75% | 0.037 | 0.00% | 3600 | 25 | 8.8 |
| 14/13/18 | coe_v4 | medium | casual_lookahead | 7.83% | 53.75% | 0.013 | 0.00% | 2900 | 22 | 9.3 |
| 14/13/18 | coe_v4 | medium | greedy_immediate_match | 7.83% | 53.75% | 0.013 | 0.00% | 2900 | 22 | 9.3 |
| 14/13/18 | coe_v4 | hard | casual_lookahead | 8.48% | 56.25% | 0.050 | 0.00% | 2800 | 20 | 13.0 |
| 14/13/18 | coe_v4 | hard | greedy_immediate_match | 8.48% | 56.25% | 0.050 | 0.00% | 2800 | 20 | 13.0 |
| 14/15/20 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/15/20 | raw_v4 | easy | greedy_immediate_match | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/15/20 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 14/15/20 | raw_v4 | medium | greedy_immediate_match | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 14/15/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 14/15/20 | raw_v4 | hard | greedy_immediate_match | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 14/15/20 | coe_v4 | easy | casual_lookahead | 8.75% | 68.75% | 0.037 | 0.00% | 3600 | 25 | 8.8 |
| 14/15/20 | coe_v4 | easy | greedy_immediate_match | 8.75% | 68.75% | 0.037 | 0.00% | 3600 | 25 | 8.8 |
| 14/15/20 | coe_v4 | medium | casual_lookahead | 9.00% | 65.00% | 0.050 | 0.00% | 3200 | 22 | 9.6 |
| 14/15/20 | coe_v4 | medium | greedy_immediate_match | 9.00% | 65.00% | 0.050 | 0.00% | 3200 | 22 | 9.6 |
| 14/15/20 | coe_v4 | hard | casual_lookahead | 7.26% | 51.25% | 0.013 | 0.00% | 2900 | 20 | 13.9 |
| 14/15/20 | coe_v4 | hard | greedy_immediate_match | 7.26% | 51.25% | 0.013 | 0.00% | 2900 | 20 | 13.9 |
| 10/15/22 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/15/22 | raw_v4 | easy | greedy_immediate_match | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/15/22 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 10/15/22 | raw_v4 | medium | greedy_immediate_match | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 10/15/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 10/15/22 | raw_v4 | hard | greedy_immediate_match | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 10/15/22 | coe_v4 | easy | casual_lookahead | 4.16% | 30.00% | 0.013 | 0.00% | 3000 | 25 | 7.8 |
| 10/15/22 | coe_v4 | easy | greedy_immediate_match | 4.16% | 30.00% | 0.013 | 0.00% | 3000 | 25 | 7.8 |
| 10/15/22 | coe_v4 | medium | casual_lookahead | 9.00% | 65.00% | 0.050 | 0.00% | 3200 | 22 | 9.6 |
| 10/15/22 | coe_v4 | medium | greedy_immediate_match | 9.00% | 65.00% | 0.050 | 0.00% | 3200 | 22 | 9.6 |
| 10/15/22 | coe_v4 | hard | casual_lookahead | 7.87% | 56.25% | 0.025 | 0.00% | 3200 | 20 | 14.4 |
| 10/15/22 | coe_v4 | hard | greedy_immediate_match | 7.87% | 56.25% | 0.025 | 0.00% | 3200 | 20 | 14.4 |

## Casual vs greedy proxy audit (coe_v4)

| Config | Profile | casual 2+ | greedy 2+ | casual−greedy | casual games w/ combo | greedy games w/ combo | casual turns p50 | greedy turns p50 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 16/13/18 | easy | 10.64% | 10.64% | 0.00pp | 83.75% | 83.75% | 25 | 25 |
| 16/13/18 | medium | 7.83% | 7.83% | 0.00pp | 53.75% | 53.75% | 22 | 22 |
| 16/13/18 | hard | 8.48% | 8.48% | 0.00pp | 56.25% | 56.25% | 20 | 20 |
| 16/15/18 | easy | 10.64% | 10.64% | 0.00pp | 83.75% | 83.75% | 25 | 25 |
| 16/15/18 | medium | 9.00% | 9.00% | 0.00pp | 65.00% | 65.00% | 22 | 22 |
| 16/15/18 | hard | 8.48% | 8.48% | 0.00pp | 56.25% | 56.25% | 20 | 20 |
| 14/15/18 | easy | 8.75% | 8.75% | 0.00pp | 68.75% | 68.75% | 25 | 25 |
| 14/15/18 | medium | 9.00% | 9.00% | 0.00pp | 65.00% | 65.00% | 22 | 22 |
| 14/15/18 | hard | 8.48% | 8.48% | 0.00pp | 56.25% | 56.25% | 20 | 20 |
| 14/13/18 | easy | 8.75% | 8.75% | 0.00pp | 68.75% | 68.75% | 25 | 25 |
| 14/13/18 | medium | 7.83% | 7.83% | 0.00pp | 53.75% | 53.75% | 22 | 22 |
| 14/13/18 | hard | 8.48% | 8.48% | 0.00pp | 56.25% | 56.25% | 20 | 20 |
| 14/15/20 | easy | 8.75% | 8.75% | 0.00pp | 68.75% | 68.75% | 25 | 25 |
| 14/15/20 | medium | 9.00% | 9.00% | 0.00pp | 65.00% | 65.00% | 22 | 22 |
| 14/15/20 | hard | 7.26% | 7.26% | 0.00pp | 51.25% | 51.25% | 20 | 20 |
| 10/15/22 | easy | 4.16% | 4.16% | 0.00pp | 30.00% | 30.00% | 25 | 25 |
| 10/15/22 | medium | 9.00% | 9.00% | 0.00pp | 65.00% | 65.00% | 22 | 22 |
| 10/15/22 | hard | 7.87% | 7.87% | 0.00pp | 56.25% | 56.25% | 20 | 20 |

- Proxy validity: greedy prefers immediate matches then falls back to any legal placement; turns p50 should track casual closely. Large turn gaps indicate the match-only abort pathology.

## Ordering check (coe_v4 / casual_lookahead combo2+)

- 16/13/18: easy=10.64% medium=7.83% hard=8.48% ordered=false gamesCombo=83.75%/53.75%/56.25%
- 16/15/18: easy=10.64% medium=9.00% hard=8.48% ordered=true gamesCombo=83.75%/65.00%/56.25%
- 14/15/18: easy=8.75% medium=9.00% hard=8.48% ordered=false gamesCombo=68.75%/65.00%/56.25%
- 14/13/18: easy=8.75% medium=7.83% hard=8.48% ordered=false gamesCombo=68.75%/53.75%/56.25%
- 14/15/20: easy=8.75% medium=9.00% hard=7.26% ordered=false gamesCombo=68.75%/65.00%/51.25%
- 10/15/22: easy=4.16% medium=9.00% hard=7.87% ordered=false gamesCombo=30.00%/65.00%/56.25%

## Board diagnostics (initial, sample ≤40 boards, coe_v4)

| Config | Profile | genFail | meanNN | freeShift | shapes | dirs |
|---|---|---:|---:|---:|---|---|
| 16/13/18 | easy | 0 | 1.07 | 31.09% | {"triangle":0.3359375,"circle":0.3296875,"diamond":0.334375} | {"right":0.2265625,"left":0.240625,"down":0.2765625,"up":0.25625} |
| 16/13/18 | medium | 0 | 1.28 | 52.31% | {"triangle":0.3211538461538462,"diamond":0.3384615384615385,"circle":0.3403846153846155} | {"right":0.24807692307692303,"up":0.21346153846153845,"down":0.28461538461538466,"left":0.2538461538461538} |
| 16/13/18 | hard | 0 | 1.24 | 48.61% | {"circle":0.33611111111111114,"triangle":0.33194444444444454,"diamond":0.3319444444444445} | {"down":0.25555555555555554,"up":0.25833333333333336,"left":0.2347222222222222,"right":0.2513888888888889} |
| 16/15/18 | easy | 0 | 1.07 | 31.09% | {"triangle":0.3359375,"circle":0.3296875,"diamond":0.334375} | {"right":0.2265625,"left":0.240625,"down":0.2765625,"up":0.25625} |
| 16/15/18 | medium | 0 | 1.22 | 46.00% | {"triangle":0.34333333333333343,"circle":0.31333333333333346,"diamond":0.3433333333333334} | {"up":0.2666666666666667,"right":0.20000000000000004,"left":0.2950000000000001,"down":0.23833333333333337} |
| 16/15/18 | hard | 0 | 1.24 | 48.61% | {"circle":0.33611111111111114,"triangle":0.33194444444444454,"diamond":0.3319444444444445} | {"down":0.25555555555555554,"up":0.25833333333333336,"left":0.2347222222222222,"right":0.2513888888888889} |
| 14/15/18 | easy | 0 | 1.09 | 35.36% | {"diamond":0.3000000000000001,"circle":0.3500000000000002,"triangle":0.35000000000000003} | {"up":0.2767857142857143,"right":0.2821428571428572,"left":0.225,"down":0.21607142857142855} |
| 14/15/18 | medium | 0 | 1.22 | 46.00% | {"triangle":0.34333333333333343,"circle":0.31333333333333346,"diamond":0.3433333333333334} | {"up":0.2666666666666667,"right":0.20000000000000004,"left":0.2950000000000001,"down":0.23833333333333337} |
| 14/15/18 | hard | 0 | 1.24 | 48.61% | {"circle":0.33611111111111114,"triangle":0.33194444444444454,"diamond":0.3319444444444445} | {"down":0.25555555555555554,"up":0.25833333333333336,"left":0.2347222222222222,"right":0.2513888888888889} |
| 14/13/18 | easy | 0 | 1.09 | 35.36% | {"diamond":0.3000000000000001,"circle":0.3500000000000002,"triangle":0.35000000000000003} | {"up":0.2767857142857143,"right":0.2821428571428572,"left":0.225,"down":0.21607142857142855} |
| 14/13/18 | medium | 0 | 1.28 | 52.31% | {"triangle":0.3211538461538462,"diamond":0.3384615384615385,"circle":0.3403846153846155} | {"right":0.24807692307692303,"up":0.21346153846153845,"down":0.28461538461538466,"left":0.2538461538461538} |
| 14/13/18 | hard | 0 | 1.24 | 48.61% | {"circle":0.33611111111111114,"triangle":0.33194444444444454,"diamond":0.3319444444444445} | {"down":0.25555555555555554,"up":0.25833333333333336,"left":0.2347222222222222,"right":0.2513888888888889} |
| 14/15/20 | easy | 0 | 1.09 | 35.36% | {"diamond":0.3000000000000001,"circle":0.3500000000000002,"triangle":0.35000000000000003} | {"up":0.2767857142857143,"right":0.2821428571428572,"left":0.225,"down":0.21607142857142855} |
| 14/15/20 | medium | 0 | 1.22 | 46.00% | {"triangle":0.34333333333333343,"circle":0.31333333333333346,"diamond":0.3433333333333334} | {"up":0.2666666666666667,"right":0.20000000000000004,"left":0.2950000000000001,"down":0.23833333333333337} |
| 14/15/20 | hard | 0 | 1.19 | 45.63% | {"triangle":0.33374999999999994,"circle":0.32249999999999995,"diamond":0.34374999999999994} | {"left":0.23499999999999996,"up":0.26375,"down":0.24249999999999994,"right":0.25875} |
| 10/15/22 | easy | 0 | 1.22 | 47.75% | {"circle":0.3225,"diamond":0.36,"triangle":0.31750000000000006} | {"up":0.265,"left":0.2674999999999999,"right":0.23999999999999994,"down":0.22750000000000004} |
| 10/15/22 | medium | 0 | 1.22 | 46.00% | {"triangle":0.34333333333333343,"circle":0.31333333333333346,"diamond":0.3433333333333334} | {"up":0.2666666666666667,"right":0.20000000000000004,"left":0.2950000000000001,"down":0.23833333333333337} |
| 10/15/22 | hard | 0 | 1.13 | 41.82% | {"circle":0.34318181818181814,"diamond":0.3306818181818182,"triangle":0.3261363636363638} | {"left":0.2375,"right":0.26022727272727275,"down":0.26022727272727264,"up":0.24204545454545454} |

## Top configurations (coe_v4 casual evidence score)

| Rank | Config | Easy/Med/Hard 2+ | ordered | Easy games w/ combo | Easy bonus | earlyFull max | Hard score p50 / infl. | score |
|---:|---|---|:---:|---:|---:|---:|---:|---:|
| 1 | 16/15/18 | 10.64% / 9.00% / 8.48% | true | 83.75% | 0.050 | 0.00% | 2800 / 0.88x | 9.302 |
| 2 | 16/13/18 | 10.64% / 7.83% / 8.48% | false | 83.75% | 0.050 | 0.00% | 2800 / 0.88x | 4.288 |
| 3 | 14/15/18 | 8.75% / 9.00% / 8.48% | false | 68.75% | 0.037 | 0.00% | 2800 / 0.88x | 3.518 |
| 4 | 14/15/20 | 8.75% / 9.00% / 7.26% | false | 68.75% | 0.037 | 0.00% | 2900 / 0.91x | 3.518 |
| 5 | 14/13/18 | 8.75% / 7.83% / 8.48% | false | 68.75% | 0.037 | 0.00% | 2800 / 0.88x | 3.512 |
| 6 | 10/15/22 | 4.16% / 9.00% / 7.87% | false | 30.00% | 0.013 | 0.00% | 3200 / 1.00x | 1.413 |

## Notes

- No production `V4_DIFFICULTIES` mutation; owner approval required before default cutover.
- Candidate 14/15/20 prioritized in tune grid ordering but ranking is evidence-based.
- Spec 60/50/40 casual targets remain aspirational; report does not fabricate acceptance.
- Full 10k acceptance corpus remains a separate owner-gated step.
- Ranking engine for this report: **coe_v4**. Mid-game avgOcc often depletes below initial occupied — occupancy alone may not sustain combos.
