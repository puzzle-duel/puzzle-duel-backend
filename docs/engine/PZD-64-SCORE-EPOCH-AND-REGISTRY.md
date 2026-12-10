# PZD-64 — Score epoch & registry wiring (Phase F candidate)

**Status:** Design + code hooks only. **No** migration apply, flag ON, or ranked publish.

## Score epoch (OWNER GATE O1)

| Epoch | Rules | Leaderboard / PB policy (candidate) |
| --- | --- | --- |
| `legacy` | `core-001.v1\|v2\|v3` | Existing verified records unchanged |
| `gameplay2` | `core-001.v4` | Separate PB/ranking channel OR rulesVersion-qualified records |

Do **not** sum mixed-epoch raw scores in one weekly window. Prefer tagging with `rulesVersion` already stored on bindings/completions. Explicit owner freeze required before cutover.

XP (`progression-001.v1` +100 / official_series) is **not** score-derived — score inflation does not auto-mint XP. Still measure engagement impact.

## Capability / registry (candidate)

Before a client may start a v4 ranked claim:

1. Server advertises supported rules: `core-001.v3` (live) and optionally `core-001.v4` behind flag.
2. Manifest subgames pin `generatorVersion=gen-001.v2` + `rulesVersion=core-001.v4` + `balanceConfigHash`.
3. Old clients receiving v4 manifest fail closed with localized unsupported version — **before** entitlement consume.
4. In-flight v3 series finish on v3. Rollback = stop publishing new v4 manifests; keep v4 replay alive.

## Code touchpoints (not activated)

- `src/tournament/claims/atomic-claim-bootstrap.mts` — today hardcodes `'core-001.v3'`; future: read from pinned subgame.
- `src/tournament/uat/utc-daily-manifest.mts` — today `gen-001.v1` + 3E/2M/1H; v4 generator path separate.
- Badge allowlists must add v4 only with sync contract update.

## Migration

Prefer reuse of existing manifest/ledger columns. Additive migration only after schema audit + owner apply plan. Staging next id after `0014_player_progression`.
