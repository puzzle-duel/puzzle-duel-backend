# PZD-64 — Score epoch & registry wiring (Phase F candidate)

> **PZD-79 — final owner-approved rules, 2026-12-27.** [Current canonical contract](../../docs/features/PZD-79-shared-geometric-resolver.md). All new Practice, Tournament and Wombo sessions use the V2 pattern-first geometric matcher: horizontal/vertical runs ≥3, square, L, T, S/Z, U, plus and monotone staircase (rotations/reflections). Valid subpatterns may clear inside irregular groups; arbitrary connected 4+ never qualifies by size alone. Every cell is playable: zero fixed obstacles in generators and authoritative state, not a visual mask. Match by Shape; unique simultaneous clear, existing directional shift, FIFO row entry and rescan. Preserve existing board sizes, initial stone counts, scoring and moves; Wombo alone has group-size and wave-based move bonuses. Fairness and public replay parity are verified for the integrated source; staging activation, device UAT and diagnostics are separate gates. No new product flag or legacy fallback for new sessions. Historical contracts, data and evidence below are version-specific, not current defaults.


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

## Current PZD-79 ranked contract (2026-12-27)

Ranked final rules `core-001.v3.celestial-flow.geometric.v2`, generator `gen-001.tournament.celestial-flow.geometric.v2`, balance `tournament.celestial-flow.balance.geometric.v2`, presentation `celestial-flow.presentation.geometric.v2`. E1–E3 7×7/21, M1–M2 6×6/18, H1 5×5/15, 22/15/10 initial stones, zero static obstacles. Existing score and private rows remain. Server capability negotiation refuses incompatible clients before claims; prepare a homogeneous whole UTC week and preserve pinned historic epochs. Current owner fairness and replay/HTTP E2E evidence is approved/verified; staging deployment and owner UAT are not implied.
