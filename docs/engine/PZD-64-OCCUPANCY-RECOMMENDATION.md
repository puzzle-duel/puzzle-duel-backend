# PZD-64 — Occupancy & Combo Accessibility Experiment

**Status:** Isolated experiment complete (raw + COE independent 1000-seed holdouts).  
**Production defaults:** **unchanged** (`occupied` Easy/Med/Hard = **10/15/22**). No cutover, flag activation, merge, or ranked promotion.

## Scope preserved

| Parameter | Fixed values |
|---|---|
| Board sizes | 5 / 6 / 7 |
| Obstacles | 1 / 2 / 4 |
| Base moves | 25 / 22 / 20 |
| Planned specials | 5 / 4 / 3 |
| Bonus caps | 8 / 6 / 5 |
| Cascade / scoring / directional shift | Unchanged semantics |

Only ephemeral `occupied` overrides via profile clones (`withOccupied`). Sweep grid: Easy `{10,12,14,16}` × Medium `{13,14,15,16}` × Hard `{18,20,22}`.

## Method

1. **Tune** — full 48-config raw_v4 grid, n=80, shared seed corpus, casual + greedy.
2. **Shortlist** — top ordered + priority `14/15/20` + baseline `10/15/22`, raw+COE n=80.
3. **Holdout** — independent seed-offset `100000`, n=1000 raw_v4 on shortlist; COE n=1000 (candidates=4, budget=400) on top-3.
4. Ranking prefers Easy≥Med≥Hard combo2+ ordering, Easy games-with-combo, low early board-full, modest Hard score inflation. **No Hard-combo fabrication or Easy fabrication.**

## Casual vs greedy proxy audit

| Finding | Evidence |
|---|---|
| Match-only greedy is **not** a full-game accessibility proxy | First tune: greedy turns p50 ≈ 2–3 vs casual 20–25; aborts when no immediate score gain |
| After legal-placement fallback, greedy ≡ casual | Deterministic wave/score maximizers become identical; 0.00pp combo gap on shortlist |
| Valid accessibility proxy | **`casual_lookahead`** full-game metrics (combo rates, duration, bonus, mid-board) |

Do not treat match-only greedy combo density as tournament-duration accessibility.

## Board / geometry diagnostics (COE shortlist n≤40 boards)

- Shape shares ≈ 1/3 each (triangle/circle/diamond) — no obvious shape bias.
- Direction shares roughly balanced (~22–29%).
- Easy@16: mean NN ≈ **1.07**, free-shift ≈ **31%** (tighter / less free shift than baseline Easy@10: NN ≈ 1.22, free-shift ≈ 48%).
- Mid-game **avgOcc depletes** well below initial occupied (Easy start 16 → mid ≈ 9–10). **Initial occupancy alone does not sustain mid-game density.**

## Results snapshot

### Baseline production `10/15/22`

| Corpus | Easy 2+ | Med 2+ | Hard 2+ | Easy games w/ combo | Ordered |
|---|---:|---:|---:|---:|:---:|
| raw tune n=80 | 1.47% | 2.82% | 4.81% | 11.25% | no |
| COE shortlist n=80 | 4.16% | 9.00% | 7.87% | 30.00% | no |
| raw holdout n=1000 | 1.55% | 2.78% | 5.07% | 11.30% | no |

### Priority candidate `14/15/20`

| Corpus | Easy 2+ | Med 2+ | Hard 2+ | Easy games w/ combo | Ordered |
|---|---:|---:|---:|---:|:---:|
| raw tune n=80 | 3.91% | 2.82% | 4.33% | 31.25% | no |
| COE shortlist n=80 | 8.75% | 9.00% | 7.26% | 68.75% | no |
| raw holdout n=1000 | 2.99% | 2.78% | 4.38% | 23.60% | no |

Easy lift vs baseline is real; full Easy≥Med≥Hard does **not** hold under independent raw holdout (Hard remains denser).

### Top evidence configs

#### 1) **16/15/18** — recommended experiment winner

| Corpus | Easy 2+ | Med 2+ | Hard 2+ | Easy games w/ combo | Ordered | Hard score p50 |
|---|---:|---:|---:|---:|:---:|---:|
| raw tune n=80 | 5.16% | 2.82% | 2.17% | 42.50% | **yes** | 2700 |
| COE shortlist n=80 | **10.64%** | **9.00%** | **8.48%** | **83.75%** | **yes** | 2800 |
| raw holdout n=1000 | 4.50% | 2.78% | 3.53% | 36.00% | soft Easy>Hard | 2700 |
| **COE holdout n=1000** | **9.10%** | **7.25%** | **7.65%** | **71.40%** | Easy>Med; Hard≈Med | 2800 |

**Trade-offs:** Strongest Easy accessibility across corpora. n=80 full ordering did **not** fully replicate on COE holdout (Hard 7.65% slightly above Med 7.25%), but Easy remains above both Med and Hard. Hard@18 is an authorized occupancy point (density effect, not a separate Hard-suppression hack). Early board-full Easy ~1.2% COE / ~1.8% raw holdout. Spec 60/50/40 still aspirational.

#### 2) **16/13/18**

Same Easy as #1 on both holdouts; Medium@13 collapses Med (COE holdout 5.30% / 36.8% games). Worse ladder smoothness.

#### 3) **14/15/18**

Smaller Easy step. COE holdout Easy 7.60% / 59.1% games — clear lift vs baseline COE shortlist Easy 4.16% / 30%. Hard 7.65% still ≈ Easy. Lowest early-full among top-3.

Charts: `PZD-64-OCCUPANCY-CHARTS-SHORTLIST.svg`, `PZD-64-OCCUPANCY-CHARTS-HOLDOUT-RAW.svg`, `PZD-64-OCCUPANCY-CHARTS-HOLDOUT-COE.svg`.

## Recommendation

1. **Do not change production defaults** without explicit owner approval.
2. **Best experimental configuration by evidence: `16/15/18`.**
   - Strongest Easy lift and games-with-combo on tune, shortlist, and both independent holdouts.
   - COE holdout: Easy 9.10% > Med 7.25% and Easy > Hard 7.65%; full Easy≥Med≥Hard still fragile (Hard slightly above Med).
   - Occupancy retune helps Easy accessibility; it does **not** alone deliver durable three-way ladder geometry or 60/50/40.
3. **Runner-up:** `14/15/18` if owner prefers Easy 10→14 with Medium at production 15.
4. **Priority `14/15/20`:** Better than baseline Easy, but Hard@20 keeps Hard combos above Easy on raw holdout — not the evidence winner.
5. **Next levers (outside this occupancy-only authorization):** mid-game refill / spawn density, shift opportunity shaping, COE ranking weights — mid-game avgOcc collapses (~9–10) and 3+/4+/5+ remain rare on raw.

## Honest gates

| Gate | Status |
|---|---|
| Production `V4_DIFFICULTIES` mutation | **NOT done** (correct) |
| Dart/TS parity / CI / legacy / Log Gönder | Untouched by experiment harness |
| Spec 60/50/40 casual | **NOT met** (aspirational) |
| Raw holdout Easy≥Med≥Hard durable | **NOT met** for any config |
| COE holdout n=1000 Easy≥Med≥Hard | **NOT met** (Easy best; Hard≈Med) |
| Merge / deploy / flag / ranked cutover | **NOT done** |

## Artifacts

- `tools/pzd64-occupancy-sweep.mts` — isolated sweep harness
- `tools/pzd64-occupancy-charts.mts` — SVG charts
- `docs/engine/PZD-64-OCCUPANCY-TUNE-RAW-80.md`
- `docs/engine/PZD-64-OCCUPANCY-SHORTLIST-80.md` (+ `.json`)
- `docs/engine/PZD-64-OCCUPANCY-HOLDOUT-RAW-1000.md` (+ `.json`)
- `docs/engine/PZD-64-OCCUPANCY-HOLDOUT-COE-1000.md` (+ `.json`)
- Charts under `docs/engine/PZD-64-OCCUPANCY-CHARTS-*.svg`
