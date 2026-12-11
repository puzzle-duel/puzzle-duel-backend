# PZD-64 occupancy sweep (isolated experiment)

Generated: 2026-12-08T19:32:01.302Z
Phase: **tune**
Seeds: **80** (offset 0)
Engines: raw_v4
Bots: casual_lookahead, greedy_immediate_match
COE: candidates=6 budget=600
Corpus tag: `03870eae68d1057c92de6d9d34d0ba3dd1d4925260f4dd4ca89ee99a1804597d`

Production defaults unchanged (Easy/Med/Hard occupied 10/15/22). Sweep uses ephemeral profile clones.
Fixed: boards 5/6/7, obstacles 1/2/4, base moves 25/22/20, specials 5/4/3, bonus caps 8/6/5, cascade/shift/score semantics.

## Results matrix (combo2+ of scoring moves / games-with-combo / bonusAvg)

| Config | Engine | Profile | Bot | combo2+ | games w/ combo | bonusAvg | earlyFull | score p50 | turns p50 | avgOcc |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| 14/15/20 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/15/20 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/15/20 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 14/15/20 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 14/15/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 14/15/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 10/15/20 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/15/20 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/15/20 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 10/15/20 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 10/15/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 10/15/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 12/15/20 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/15/20 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/15/20 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 12/15/20 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 12/15/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 12/15/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 14/13/20 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/13/20 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/13/20 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 14/13/20 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 14/13/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 14/13/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 14/14/20 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/14/20 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/14/20 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 14/14/20 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 14/14/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 14/14/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 14/15/18 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/15/18 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/15/18 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 14/15/18 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 14/15/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 14/15/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 14/15/22 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/15/22 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/15/22 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 14/15/22 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 14/15/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 14/15/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 14/16/20 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/16/20 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/16/20 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 14/16/20 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 14/16/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 14/16/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 16/15/20 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/15/20 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/15/20 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 16/15/20 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 16/15/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 16/15/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 10/13/20 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/13/20 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/13/20 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 10/13/20 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 10/13/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 10/13/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 10/14/20 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/14/20 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/14/20 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 10/14/20 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 10/14/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 10/14/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 10/15/18 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/15/18 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/15/18 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 10/15/18 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 10/15/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 10/15/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 10/15/22 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/15/22 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/15/22 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 10/15/22 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 10/15/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 10/15/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 10/16/20 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/16/20 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/16/20 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 10/16/20 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 10/16/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 10/16/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 12/13/20 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/13/20 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/13/20 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 12/13/20 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 12/13/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 12/13/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 12/14/20 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/14/20 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/14/20 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 12/14/20 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 12/14/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 12/14/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 12/15/18 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/15/18 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/15/18 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 12/15/18 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 12/15/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 12/15/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 12/15/22 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/15/22 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/15/22 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 12/15/22 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 12/15/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 12/15/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 12/16/20 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/16/20 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/16/20 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 12/16/20 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 12/16/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 12/16/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 14/13/18 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/13/18 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/13/18 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 14/13/18 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 14/13/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 14/13/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 14/13/22 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/13/22 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/13/22 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 14/13/22 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 14/13/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 14/13/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 14/14/18 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/14/18 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/14/18 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 14/14/18 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 14/14/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 14/14/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 14/14/22 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/14/22 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/14/22 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 14/14/22 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 14/14/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 14/14/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 14/16/18 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/16/18 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/16/18 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 14/16/18 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 14/16/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 14/16/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 14/16/22 | raw_v4 | easy | casual_lookahead | 3.91% | 31.25% | 0.013 | 0.00% | 3500 | 25 | 9.0 |
| 14/16/22 | raw_v4 | easy | greedy_immediate_match | 10.67% | 23.75% | 0.013 | 0.00% | 900 | 2 | 17.8 |
| 14/16/22 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 14/16/22 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 14/16/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 14/16/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 16/13/20 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/13/20 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/13/20 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 16/13/20 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 16/13/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 16/13/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 16/14/20 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/14/20 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/14/20 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 16/14/20 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 16/14/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 16/14/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 16/15/18 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/15/18 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/15/18 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 16/15/18 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 16/15/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 16/15/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 16/15/22 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/15/22 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/15/22 | raw_v4 | medium | casual_lookahead | 2.82% | 21.25% | 0.013 | 0.00% | 2900 | 22 | 10.8 |
| 16/15/22 | raw_v4 | medium | greedy_immediate_match | 7.10% | 16.25% | 0.013 | 0.00% | 800 | 2 | 19.3 |
| 16/15/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 16/15/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 16/16/20 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/16/20 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/16/20 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 16/16/20 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 16/16/20 | raw_v4 | hard | casual_lookahead | 4.33% | 32.50% | 0.013 | 0.00% | 2900 | 20 | 13.7 |
| 16/16/20 | raw_v4 | hard | greedy_immediate_match | 8.13% | 25.00% | 0.013 | 0.00% | 1200 | 3 | 23.4 |
| 10/13/18 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/13/18 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/13/18 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 10/13/18 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 10/13/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 10/13/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 10/13/22 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/13/22 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/13/22 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 10/13/22 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 10/13/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 10/13/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 10/14/18 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/14/18 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/14/18 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 10/14/18 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 10/14/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 10/14/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 10/14/22 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/14/22 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/14/22 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 10/14/22 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 10/14/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 10/14/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 10/16/18 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/16/18 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/16/18 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 10/16/18 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 10/16/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 10/16/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 10/16/22 | raw_v4 | easy | casual_lookahead | 1.47% | 11.25% | 0.000 | 0.00% | 3000 | 25 | 8.1 |
| 10/16/22 | raw_v4 | easy | greedy_immediate_match | 2.65% | 5.00% | 0.000 | 0.00% | 600 | 2 | 13.3 |
| 10/16/22 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 10/16/22 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 10/16/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 10/16/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 12/13/18 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/13/18 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/13/18 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 12/13/18 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 12/13/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 12/13/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 12/13/22 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/13/22 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/13/22 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 12/13/22 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 12/13/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 12/13/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 12/14/18 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/14/18 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/14/18 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 12/14/18 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 12/14/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 12/14/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 12/14/22 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/14/22 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/14/22 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 12/14/22 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 12/14/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 12/14/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 12/16/18 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/16/18 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/16/18 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 12/16/18 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 12/16/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 12/16/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 12/16/22 | raw_v4 | easy | casual_lookahead | 1.91% | 15.00% | 0.000 | 0.00% | 3200 | 25 | 8.8 |
| 12/16/22 | raw_v4 | easy | greedy_immediate_match | 5.13% | 10.00% | 0.000 | 0.00% | 600 | 2 | 16.4 |
| 12/16/22 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 12/16/22 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 12/16/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 12/16/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 16/13/18 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/13/18 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/13/18 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 16/13/18 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 16/13/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 16/13/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 16/13/22 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/13/22 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/13/22 | raw_v4 | medium | casual_lookahead | 2.32% | 16.25% | 0.000 | 0.00% | 2800 | 22 | 9.7 |
| 16/13/22 | raw_v4 | medium | greedy_immediate_match | 7.10% | 15.00% | 0.000 | 0.00% | 800 | 2 | 17.0 |
| 16/13/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 16/13/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 16/14/18 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/14/18 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/14/18 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 16/14/18 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 16/14/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 16/14/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 16/14/22 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/14/22 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/14/22 | raw_v4 | medium | casual_lookahead | 1.35% | 10.00% | 0.000 | 0.00% | 2800 | 22 | 10.3 |
| 16/14/22 | raw_v4 | medium | greedy_immediate_match | 4.17% | 8.75% | 0.000 | 0.00% | 600 | 2 | 19.2 |
| 16/14/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 16/14/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |
| 16/16/18 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/16/18 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/16/18 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 16/16/18 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 16/16/18 | raw_v4 | hard | casual_lookahead | 2.17% | 16.25% | 0.013 | 0.00% | 2700 | 20 | 12.9 |
| 16/16/18 | raw_v4 | hard | greedy_immediate_match | 4.87% | 13.75% | 0.013 | 0.00% | 1000 | 3 | 21.8 |
| 16/16/22 | raw_v4 | easy | casual_lookahead | 5.16% | 42.50% | 0.000 | 1.25% | 3600 | 25 | 9.9 |
| 16/16/22 | raw_v4 | easy | greedy_immediate_match | 13.40% | 35.00% | 0.000 | 0.00% | 1000 | 3 | 19.3 |
| 16/16/22 | raw_v4 | medium | casual_lookahead | 1.90% | 15.00% | 0.000 | 0.00% | 3100 | 22 | 11.1 |
| 16/16/22 | raw_v4 | medium | greedy_immediate_match | 4.50% | 11.25% | 0.000 | 0.00% | 900 | 2 | 19.9 |
| 16/16/22 | raw_v4 | hard | casual_lookahead | 4.81% | 33.75% | 0.000 | 0.00% | 3000 | 20 | 14.8 |
| 16/16/22 | raw_v4 | hard | greedy_immediate_match | 10.27% | 32.50% | 0.000 | 0.00% | 1200 | 3 | 25.3 |

## Casual vs greedy proxy audit (coe_v4)

| Config | Profile | casual 2+ | greedy 2+ | casual−greedy | casual games w/ combo | greedy games w/ combo |
|---|---|---:|---:|---:|---:|---:|

## Ordering check (coe_v4 / casual_lookahead combo2+)


## Board diagnostics (initial, sample ≤40 boards, coe_v4)

| Config | Profile | genFail | meanNN | freeShift | shapes | dirs |
|---|---|---:|---:|---:|---|---|

## Top configurations (coe_v4 casual evidence score)

| Rank | Config | Easy/Med/Hard 2+ | ordered | Easy games w/ combo | Easy bonus | earlyFull max | Hard score p50 / infl. | score |
|---:|---|---|:---:|---:|---:|---:|---:|---:|

## Notes

- No production `V4_DIFFICULTIES` mutation; owner approval required before default cutover.
- Candidate 14/15/20 prioritized in tune grid ordering but ranking is evidence-based.
- Spec 60/50/40 casual targets remain aspirational; report does not fabricate acceptance.
- Full 10k acceptance corpus remains a separate owner-gated step.
