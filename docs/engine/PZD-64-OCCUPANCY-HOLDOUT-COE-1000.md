# PZD-64 occupancy sweep (isolated experiment)

Generated: 2026-12-08T20:36:51.012Z
Phase: **holdout**
Seeds: **1000** (offset 100000)
Engines: coe_v4
Bots: casual_lookahead
COE: candidates=4 budget=400
Corpus tag: `1a10003318445cf22ac2392800d46a055cc0c73502b06d268536a66800b00acc`

Production defaults unchanged (Easy/Med/Hard occupied 10/15/22). Sweep uses ephemeral profile clones.
Fixed: boards 5/6/7, obstacles 1/2/4, base moves 25/22/20, specials 5/4/3, bonus caps 8/6/5, cascade/shift/score semantics.

## Results matrix (combo2+ of scoring moves / games-with-combo / bonusAvg)

| Config | Engine | Profile | Bot | combo2+ | games w/ combo | bonusAvg | earlyFull | score p50 | turns p50 | avgOcc |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| 16/15/18 | coe_v4 | easy | casual_lookahead | 9.10% | 71.40% | 0.043 | 1.20% | 3800 | 25 | 9.5 |
| 16/15/18 | coe_v4 | medium | casual_lookahead | 7.25% | 51.60% | 0.015 | 0.00% | 3000 | 22 | 10.2 |
| 16/15/18 | coe_v4 | hard | casual_lookahead | 7.65% | 52.30% | 0.020 | 0.00% | 2800 | 20 | 12.8 |
| 16/13/18 | coe_v4 | easy | casual_lookahead | 9.10% | 71.40% | 0.043 | 1.20% | 3800 | 25 | 9.5 |
| 16/13/18 | coe_v4 | medium | casual_lookahead | 5.30% | 36.80% | 0.004 | 0.00% | 2900 | 22 | 9.4 |
| 16/13/18 | coe_v4 | hard | casual_lookahead | 7.65% | 52.30% | 0.020 | 0.00% | 2800 | 20 | 12.8 |
| 14/15/18 | coe_v4 | easy | casual_lookahead | 7.60% | 59.10% | 0.022 | 0.20% | 3500 | 25 | 8.8 |
| 14/15/18 | coe_v4 | medium | casual_lookahead | 7.25% | 51.60% | 0.015 | 0.00% | 3000 | 22 | 10.2 |
| 14/15/18 | coe_v4 | hard | casual_lookahead | 7.65% | 52.30% | 0.020 | 0.00% | 2800 | 20 | 12.8 |

## Casual vs greedy proxy audit (coe_v4)

| Config | Profile | casual 2+ | greedy 2+ | casual−greedy | casual games w/ combo | greedy games w/ combo | casual turns p50 | greedy turns p50 |
|---|---|---:|---:|---:|---:|---:|---:|---:|

- Proxy validity: greedy prefers immediate matches then falls back to any legal placement; turns p50 should track casual closely. Large turn gaps indicate the match-only abort pathology.

## Ordering check (coe_v4 / casual_lookahead combo2+)

- 16/15/18: easy=9.10% medium=7.25% hard=7.65% ordered=false gamesCombo=71.40%/51.60%/52.30%
- 16/13/18: easy=9.10% medium=5.30% hard=7.65% ordered=false gamesCombo=71.40%/36.80%/52.30%
- 14/15/18: easy=7.60% medium=7.25% hard=7.65% ordered=false gamesCombo=59.10%/51.60%/52.30%

## Board diagnostics (initial, sample ≤40 boards, coe_v4)

| Config | Profile | genFail | meanNN | freeShift | shapes | dirs |
|---|---|---:|---:|---:|---|---|
| 16/15/18 | easy | 0 | 1.04 | 29.53% | {"diamond":0.34375,"circle":0.328125,"triangle":0.328125} | {"up":0.2390625,"right":0.2390625,"left":0.265625,"down":0.25625} |
| 16/15/18 | medium | 0 | 1.24 | 47.67% | {"diamond":0.3200000000000001,"circle":0.3300000000000001,"triangle":0.35000000000000003} | {"up":0.2500000000000001,"right":0.24000000000000005,"left":0.27833333333333343,"down":0.23166666666666677} |
| 16/15/18 | hard | 0 | 1.26 | 52.36% | {"triangle":0.34444444444444444,"circle":0.3416666666666667,"diamond":0.313888888888889} | {"up":0.23888888888888885,"left":0.27083333333333337,"right":0.2722222222222222,"down":0.2180555555555556} |
| 16/13/18 | easy | 0 | 1.04 | 29.53% | {"diamond":0.34375,"circle":0.328125,"triangle":0.328125} | {"up":0.2390625,"right":0.2390625,"left":0.265625,"down":0.25625} |
| 16/13/18 | medium | 0 | 1.29 | 52.69% | {"diamond":0.3403846153846154,"circle":0.3057692307692308,"triangle":0.3538461538461538} | {"up":0.23653846153846142,"right":0.24807692307692308,"left":0.2692307692307692,"down":0.24615384615384608} |
| 16/13/18 | hard | 0 | 1.26 | 52.36% | {"triangle":0.34444444444444444,"circle":0.3416666666666667,"diamond":0.313888888888889} | {"up":0.23888888888888885,"left":0.27083333333333337,"right":0.2722222222222222,"down":0.2180555555555556} |
| 14/15/18 | easy | 0 | 1.08 | 35.36% | {"triangle":0.3517857142857143,"circle":0.3125,"diamond":0.33571428571428574} | {"right":0.2517857142857142,"down":0.23392857142857143,"up":0.26071428571428573,"left":0.25357142857142867} |
| 14/15/18 | medium | 0 | 1.24 | 47.67% | {"diamond":0.3200000000000001,"circle":0.3300000000000001,"triangle":0.35000000000000003} | {"up":0.2500000000000001,"right":0.24000000000000005,"left":0.27833333333333343,"down":0.23166666666666677} |
| 14/15/18 | hard | 0 | 1.26 | 52.36% | {"triangle":0.34444444444444444,"circle":0.3416666666666667,"diamond":0.313888888888889} | {"up":0.23888888888888885,"left":0.27083333333333337,"right":0.2722222222222222,"down":0.2180555555555556} |

## Top configurations (coe_v4 casual evidence score)

| Rank | Config | Easy/Med/Hard 2+ | ordered | Easy games w/ combo | Easy bonus | earlyFull max | Hard score p50 / infl. | score |
|---:|---|---|:---:|---:|---:|---:|---:|---:|
| 1 | 16/15/18 | 9.10% / 7.25% / 7.65% | false | 71.40% | 0.043 | 1.20% | 2800 / 1.00x | 3.626 |
| 2 | 16/13/18 | 9.10% / 5.30% / 7.65% | false | 71.40% | 0.043 | 1.20% | 2800 / 1.00x | 3.587 |
| 3 | 14/15/18 | 7.60% / 7.25% / 7.65% | false | 59.10% | 0.022 | 0.20% | 2800 / 1.00x | 3.002 |

## Notes

- No production `V4_DIFFICULTIES` mutation; owner approval required before default cutover.
- Candidate 14/15/20 prioritized in tune grid ordering but ranking is evidence-based.
- Spec 60/50/40 casual targets remain aspirational; report does not fabricate acceptance.
- Full 10k acceptance corpus remains a separate owner-gated step.
- Ranking engine for this report: **coe_v4**. Mid-game avgOcc often depletes below initial occupied — occupancy alone may not sustain combos.
