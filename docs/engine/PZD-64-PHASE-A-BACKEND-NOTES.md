# PZD-64 Phase A — Backend notes (companion)

Canonical full audit lives in the client repo:  
`puzzle-duel-client/docs/engine/PZD-64-PHASE-A-AUDIT.md`.

**Backend branch:** `feature/PZD-64-gameplay-2` (from `origin/version/0.0.6` @ `051bae8c9fba7347b99cce52d7b452fb195aff32`).

## Confirmed ranked wiring (unchanged / active)

- Generator: `src/generator.mts` → `gen-001.v1` / `core-001.v2` profiles 15/12/10 (occupied 6/10/16).
- Ranked pin: UTC daily `src/tournament/uat/utc-daily-manifest.mts` composition **3E/2M/1H** (base moves **79**), converted to `core-001.v3`.
- Claim insert hardcodes `rules_version='core-001.v3'` in `atomic-claim-bootstrap.mts`.
- F2-B publication rejects non-v3 replay (`f2b-publication.mts`).
- UAT content version `pzd-42-v4` is **not** gameplay `core-001.v4`.
- XP: `XP_PER_OFFICIAL_SERIES = 100` (not score-derived) — `progression-math.mts`.
- Staging migrations through `0014_player_progression`; stage_f2 through `0012_utc_daily_manifest`.
- Badge practice allowlists: `core-001.v1|v2|v3` + `gen-001.v1` only.

## Interrupted-audit gaps closed in this companion

| Gap from failed backend audit agent | Resolution |
| --- | --- |
| Active manifest composition not recorded | Documented 3E/2M/1H (not 2/2/2) |
| Claim rules pin evidence | `atomic-claim-bootstrap.mts` hardcodes v3 |
| Migration inventory | staging 0014 / stage_f2 0012 |
| Score/XP coupling | XP fixed +100; scoreEpoch still OWNER GATE |
| Collision check for v4 ids | Free; see Phase C |
| Baseline commands | Recorded below with fixture env requirements |

## Baseline evidence (Phase A + consolidation)

- Node 26 `npm run test:generator` + `PZD_GENERATOR_FIXTURES` → **17 PASS**
- `npm run test:core001v3` + same fixtures → **75 PASS** (without env: 74/1 path miss — not a logic fail)
- `npm run test:stage-d-checksums` → **33 verified / 0 fail**
- Staging healthz `https://84-13-66-211.sslip.io/healthz` → **HTTP 200**

## Phase C — core-001.v4 TypeScript engine (present, not ranked)

Independent modular resolver at `src/engine/core001v4/` (does **not** import/mutate `core001v3`). Public exports: `parseState`, `applyMove` (alias of `applyMoveV4`), `replay`, plus V4-prefixed APIs.

- `package.json` scripts: `test:core001v4`, `test:gameplay2-capability`
- Consolidation check: single module tree (no leftover monolith `engine.mts`); ENG-04/05 covered in both unit + parity test files (duplicate coverage intentional)
- ENG-04 score **300** / ENG-05 score **800** (8 clears)
- Suite: **18 PASS / 0 FAIL** (Node 26)
- `tsc --noEmit` PASS

## Phase F hooks (flag OFF)

- `src/tournament/ruleset/gameplay2-capability.mts` — `PZD_GAMEPLAY2_ENABLED` default false
- `docs/engine/PZD-64-SCORE-EPOCH-AND-REGISTRY.md` — owner gate O1

## Explicit non-actions

No migration apply, no `PZD_GAMEPLAY2_ENABLED=true`, no ranked manifest publish, no main merge/deploy.

## Fixture path note (CI)

- ENG-04/ENG-05 review fixtures are mirrored under `docs/contracts/gameplay/v4/fixtures/` (byte-identical to client).
- Legacy generator/v3 regression still needs `PZD_GENERATOR_FIXTURES=<client>/docs/contracts/generator/gen-001.v1/fixtures` when run from this worktree; without it historical_regression reports 74/1 path miss (not a v4 logic failure).

## Remaining findings (not blockers for PR)

1. Dart `gen-001.v2` exists; **TS generator v2 not ported** yet (engine-only parity for specials).
2. Full Stage-D Dart↔TS binary parity runner for v4 corpus not yet wired (fixture-level ENG-04/05 + unit suite used instead).
3. Owner gates O1–O7 still open (scoreEpoch, yellow silhouette, series composition, 10k balance, energy bar, flag/cutover, audio).
