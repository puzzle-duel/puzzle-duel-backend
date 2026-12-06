# PZD-63 — Staging migration and historical backfill (NOT FOR LIVE RUN)

**Status:** Plan only. **Do not execute** against `pzd_staging` or production until
explicit owner approval on Jira PZD-63.

## Scope

- DDL: `migrations/staging/0014_player_progression.sql`
- Verify: `migrations/staging/0014_player_progression.verify.sql`
  (asserts PK is exactly `(source_type, source_id)`)
- Runtime: `PZD_PLAYER_PROGRESSION_ENABLED` (default **OFF** — schema alone does not award)
- Exactly-once: global source uniqueness + F2-B ownership check in the award TX
- Backfill: `backfillOfficialSeriesXpBatch` in `progression-reconcile.mts` (callable; never auto-run on deploy)

## Preconditions

1. Owner storage-plan gate recorded in `docs/DEVELOPMENT-HISTORY.md` (client repo ledger).
2. Staging backup / rollback window confirmed.
3. CI green on feature branch SHA including progression tests.
4. No competitive score, badge, or consent regression from this change.

## Apply (authorized Actions only — **NOT_RUN** until approval)

1. Run verify twin on a staging clone or owner-approved maintenance window.
2. Apply `0014_player_progression.sql` via authorized pipeline (not manual SSH unless runbook says so).
3. Run `0014_player_progression.verify.sql`.
4. Confirm `pzd_app_runtime` grants: projection `SELECT/INSERT/UPDATE`, awards `SELECT/INSERT` only.

## Rollback guidance

1. Set `PZD_PLAYER_PROGRESSION_ENABLED=false` (or unset) — awards and API enrichment stop.
2. Drop tables only if owner approves data loss:

```sql
DROP TABLE IF EXISTS public.player_progression_award;
DROP TABLE IF EXISTS public.player_progression;
```

3. Old clients ignore missing `progression` fields.

## Historical backfill (separate gate — **NOT TO RUN LIVE**)

1. Enable flag on a maintenance window only after DDL verify PASS.
2. Call `backfillOfficialSeriesXpBatch(pool, { limit: 100 })` in bounded loops until `scanned=0`.
3. Monitor `granted`, `duplicates`, `failed` in operator logs.
4. Use `provenance = 'backfill'` rows in `player_progression_award` for audit.
5. Disable flag again if rolling back runtime activation.

## Reconcile (crash recovery)

- `reconcileMissingOfficialSeriesAwards` — bounded LEFT JOIN from
  `tournament_daily_series_completion` to missing `official_series` awards.
- Safe to re-run; idempotent with gameplay awards.

## Verification checklist

| Check | Method |
| --- | --- |
| Tables exist | verify SQL |
| PK `(player_id, source_type, source_id)` | verify SQL |
| Flag OFF → no XP writes | unit + staging smoke |
| H1 completion → post-commit award fail-soft | integration / UAT |
| Duplicate series → single +100 XP | `progression-awards-pg.test.mts` |
| Public profile omit progression without consent | profile tests / UAT |

## UAT

Device end-to-end with flag ON: **NOT_RUN** until owner enables staging flag.