# PZD-64 gen-001.v2 simulation report

Generated: 2026-12-08T16:30:41.209Z
Seeds/profile: **10000**
Corpus tag hash: `d1c25a61fd53d10438ea631cfd5068983c77d79abbe064fe1a2448fd93bec796`

## Method

- Play corpus uses `generateChallengeV2Raw` (S0-gated, special budgets 5/4/3).
- Bots: `greedy_immediate_match` (immediate scoring maximize waves/score) and `random_legal` (deterministic PCG32).
- COE probe sample: 50 seeds/profile with maxCandidates=4, nodeBudget=120 (honest partial probe; not full 16×10000×30000 CPU envelope).
- Ranked activation / flag / migration: **not** performed.

## Profile `easy`

### Bot `greedy_immediate_match`

- generation failures: 0
- games: 10000
- score p50/p90/p99/max: 3000 / 3500 / 3900 / 5200
- combo 2+ rate (of scoring moves): 1.21%
- avg bonusGranted: 0.001
- avg turns: 25.00
- end rate: 100.00%
- special utilization (cleared activations / presented): 54.39%
- series latency p50/p95/p99 ms: 21.57 / 25.14 / 28.11

### Bot `random_legal`

- generation failures: 0
- games: 10000
- score p50/p90/p99/max: 1800 / 2800 / 3800 / 6100
- combo 2+ rate (of scoring moves): 7.11%
- avg bonusGranted: 0.011
- avg turns: 23.57
- end rate: 100.00%
- special utilization (cleared activations / presented): 25.84%
- series latency p50/p95/p99 ms: 9.21 / 13.10 / 15.25

### COE probe (n=50)

- ok: 50, fail: 0
- first-move 2+ opportunity rate: 18.00%

## Profile `medium`

### Bot `greedy_immediate_match`

- generation failures: 0
- games: 10000
- score p50/p90/p99/max: 3000 / 3500 / 4000 / 5100
- combo 2+ rate (of scoring moves): 2.71%
- avg bonusGranted: 0.007
- avg turns: 22.01
- end rate: 100.00%
- special utilization (cleared activations / presented): 51.00%
- series latency p50/p95/p99 ms: 32.64 / 38.38 / 44.44

### Bot `random_legal`

- generation failures: 0
- games: 10000
- score p50/p90/p99/max: 1500 / 2400 / 3500 / 6000
- combo 2+ rate (of scoring moves): 12.34%
- avg bonusGranted: 0.028
- avg turns: 21.99
- end rate: 100.00%
- special utilization (cleared activations / presented): 21.50%
- series latency p50/p95/p99 ms: 16.11 / 21.87 / 25.65

### COE probe (n=50)

- ok: 50, fail: 0
- first-move 2+ opportunity rate: 44.00%

## Profile `hard`

### Bot `greedy_immediate_match`

- generation failures: 0
- games: 10000
- score p50/p90/p99/max: 3200 / 3800 / 4500 / 5900
- combo 2+ rate (of scoring moves): 4.92%
- avg bonusGranted: 0.036
- avg turns: 20.04
- end rate: 100.00%
- special utilization (cleared activations / presented): 47.59%
- series latency p50/p95/p99 ms: 45.98 / 54.14 / 63.72

### Bot `random_legal`

- generation failures: 0
- games: 10000
- score p50/p90/p99/max: 1300 / 2300 / 3600 / 7000
- combo 2+ rate (of scoring moves): 17.42%
- avg bonusGranted: 0.056
- avg turns: 20.06
- end rate: 100.00%
- special utilization (cleared activations / presented): 16.55%
- series latency p50/p95/p99 ms: 23.80 / 32.15 / 36.83

### COE probe (n=50)

- ok: 50, fail: 0
- first-move 2+ opportunity rate: 58.00%

## Notes

- ENG-04=300 and ENG-05=800 remain score oracles, not parity case counts.
- Owner gates O1–O7 unchanged / not treated as approved.
- Phase G presentation/visual/physical UAT remain incomplete.
