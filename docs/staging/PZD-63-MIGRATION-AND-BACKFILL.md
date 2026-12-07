# PZD-63 — Staging migration and historical backfill (NOT FOR LIVE RUN)

**Status:** Plan only. **Do not execute** against `pzd_staging` or production until
explicit owner approval on Jira PZD-63.

**Staging readiness (inventory, roles, backup, branch policy, plan/apply/verify,
flag/LIVE_SINCE, measurements, UAT):** see
[`PZD-63-STAGING-MIGRATION-READINESS.md`](./PZD-63-STAGING-MIGRATION-READINESS.md).

## Scope

- DDL: `migrations/staging/0014_player_progression.sql`
- Verify: `migrations/staging/0014_player_progression.verify.sql`
  (asserts **global** PK is exactly `(source_type, source_id)`; immutable receipt
  columns; append-only award grants; live recovery table grants)
- Runtime: `PZD_PLAYER_PROGRESSION_ENABLED` (default **OFF** — schema alone does not award)
- Exactly-once: global source uniqueness + trusted F2-B eligibility in the award TX
- Live recovery: `player_progression_live_recovery` + staging runtime drain loop
- Historical backfill: `backfillOfficialSeriesXpBatch` (callable; never auto-run on deploy)

## Preconditions

1. Owner storage-plan gate recorded in `docs/DEVELOPMENT-HISTORY.md` (client repo ledger).
2. Staging backup / rollback window confirmed.
3. CI green on feature branch SHA including progression PG tests (**SKIP=0**).
4. No competitive score, badge, or consent regression from this change.

## Apply (authorized Actions only — **NOT_RUN** until approval)

1. Run verify twin on a staging clone or owner-approved maintenance window.
2. Apply `0014_player_progression.sql` via authorized pipeline (not manual SSH unless runbook says so).
3. Run `0014_player_progression.verify.sql`.
4. Confirm `pzd_app_runtime` grants:
   - projection `SELECT/INSERT/UPDATE`
   - awards `SELECT/INSERT` only (no UPDATE/DELETE)
   - live recovery `SELECT/INSERT/UPDATE/DELETE`

## Rollback guidance

1. Set `PZD_PLAYER_PROGRESSION_ENABLED=false` (or unset) — awards and API enrichment stop.
2. Drop tables only if owner approves data loss:

```sql
DROP TABLE IF EXISTS public.player_progression_live_recovery;
DROP TABLE IF EXISTS public.player_progression_award;
DROP TABLE IF EXISTS public.player_progression;
```

3. Old clients ignore missing `progression` / `progressionAward` fields.

## Historical backfill (separate gate — **NOT TO RUN LIVE**)

1. Enable flag on a maintenance window only after DDL verify PASS.
2. Call `backfillOfficialSeriesXpBatch(pool, { limit: 100, provenanceKey })` in bounded loops until `scanned=0`.
3. Monitor `granted`, `duplicates`, `failed`, `trustRejected` in operator logs.
4. Use `provenance = 'backfill'` rows in `player_progression_award` for audit.
5. Disable flag again if rolling back runtime activation.

## Live recovery (distinct from backfill)

- F2-B inserts publication-linked outbox **inside the publication TX** (savepoint-fenced).
  Flag OFF → no progression write/queue insert. Enqueue failure does not abort F2-B.
- Post-commit award is best-effort; crash after COMMIT leaves durable outbox.
- Staging runtime `startOfficialSeriesLiveRecoveryLoop` drains due rows with backoff
  and optionally activation-fenced missing-award enqueue
  (`PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS` only — never unpaid historical backfill).
- LIVE_SINCE gates **sweep enqueue only**. Already-queued outbox is preserved and
  drained across disable/re-enable even if LIVE_SINCE later advances.
- Each drain reuses trusted `authorizePublishedSeries` eligibility.
- XP failures never fail F2-B publication. Privacy-safe recovery diagnostics use
  aggregate batch counts (no raw series/player ids in staging sink).

## Reconcile (operator helper — not automatic recovery)

- `reconcileMissingOfficialSeriesAwards` — bounded LEFT JOIN from
  `tournament_daily_series_completion` to missing `official_series` awards.
- Requires `provenanceKey`; safe to re-run; idempotent with gameplay awards.

## Verification checklist

| Check | Method |
| --- | --- |
| Tables exist | verify SQL |
| Global PK `(source_type, source_id)` | verify SQL |
| Immutable receipt columns | verify SQL |
| Append-only awards for runtime | verify SQL + negative PG test |
| Flag OFF → no XP writes | unit + staging smoke |
| Trusted F2-B publish → award fail-soft | `f2b-publication.test.mts` PZD-63 suite |
| Duplicate / remap / UUID case → single +100 XP | `progression-awards-pg.test.mts` |
| Live recovery drain | PG + F2-B XP suite |
| Public profile omit progression without consent | profile tests / UAT |

## UAT

Device end-to-end with flag ON: **NOT_RUN** until owner enables staging flag.

## PZD-64 forward-compat

- Pure contract: `test/tournament/progression/progression-pzd64-compat.contract.test.mts`
- PostgreSQL / trusted publication: `test/tournament/progression/progression-pzd64-compat-pg.test.mts`
- F2-B publication-linked XP: `test/tournament/results/f2b-publication.test.mts` (`PZD-63 XP on trusted F2-B publication`)

**Integration requirements (binding):**
1. XP grants only after trusted F2-B official series publication eligibility.
2. Canonical source identity is `(official_series, series_uuid)` with global idempotency.
3. XP delta is fixed +100 under `progression-001.v1` regardless of score/combo/stones.
4. New gameplay ruleset versions must not invent parallel progression `rule_version` awards.
5. Client-reported scores, combos, or special-stone counts never mint XP.
6. Historical score epoch / leaderboard rebalance must not rewrite the progression ledger.
