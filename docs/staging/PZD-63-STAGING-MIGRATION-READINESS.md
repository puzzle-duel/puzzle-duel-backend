# PZD-63 — Staging migration 0014 readiness plan (version/0.0.5)

**Status:** Planning GO for schema-only staging preparation.  
**Not authorized:** migration apply, historical backfill, `PZD_PLAYER_PROGRESSION_ENABLED=true`, LIVE_SINCE activation, merge to `version/0.0.5`, or deploy — **owner approval required for each gate**.  
**Target release line:** `version/0.0.5`  
**Feature PRs (do not open new PRs):** backend #96, client #83  
**Canonical ledger:** client `docs/DEVELOPMENT-HISTORY.md`  
**Related:** `docs/staging/PZD-63-MIGRATION-AND-BACKFILL.md`, `docs/staging/REUSABLE-MIGRATIONS.md`, `docs/architecture/PZD-63-DB-MINIMUM-COST-ANALYSIS.md`, client `docs/staging/STAGING-OBSERVABILITY-RELEASE-GATE.md`

---

## 1. Migration inventory

| ID | File pair | Role |
| --- | --- | --- |
| 0001–0013 | `migrations/staging/NNNN_*.sql` + `.verify.sql` | Prior staging migrations (immutable once applied) |
| **0014** | `0014_player_progression.sql` + `0014_player_progression.verify.sql` | PZD-63 Alternative B: `player_progression`, `player_progression_award` (global PK + immutable receipt), `player_progression_live_recovery` |

**Candidate next ID:** `0014_player_progression` (additive; F2-B/score/badge/consent tables untouched).

**Live staging applied set:** confirm at plan time via the migration runner ledger / authorized plan output on the exact `version/0.0.5` tip that contains 0014. Do not assume feature-branch presence equals applied. If 0013 (or earlier) is missing on `pzd_staging`, apply those first under their own owner gates — never rewrite prior SQL.

---

## 2. Database roles and grants

| Role | Purpose | 0014 expectation |
| --- | --- | --- |
| `pzd_migration_owner` | NOLOGIN DDL owner (SET ROLE from migrator login) | Creates tables/indexes/comments |
| Migrator login | Non-superuser; SET ROLE owner | Runs plan/apply via Action only |
| Backup login | Full consistent `pg_dump -Fc` | Pre-apply archive; not app runtime |
| `pzd_app_runtime` | App DML | Projection: `SELECT, INSERT, UPDATE`; awards: `SELECT, INSERT` only (no UPDATE/DELETE); live recovery: `SELECT, INSERT, UPDATE, DELETE` |

Verify SQL asserts grant shape and **rejects** award UPDATE/DELETE for runtime. Negative grant covered in PG suite.

---

## 3. Backup and restore safety

Per `REUSABLE-MIGRATIONS.md` / `staging-db-migrations.yml`:

1. **plan** (non-mutating) on exact `version/M.m.p` ref containing 0014.
2. **apply** creates full custom-format backup under `/home/pzd-staging/pzd-staging/backups/db/` (mode 0600, adjacent checksum) **before** DDL; never upload archive to GitHub artifacts.
3. DDL + checksum ledger commit in **one** transaction; failure aborts TX.
4. Post-commit verify failure is reported; runner does **not** destructive auto-rollback.
5. Operator restore rehearsal on an isolated disposable PG instance remains **recommended before first production-like activation**; Action validates archive listability, not full restore PASS.

Rollback if needed after apply (owner-approved only):

1. Keep flag OFF (default) — no awards/API enrichment.
2. Drop tables only with explicit data-loss approval (order: live_recovery → award → progression).

---

## 4. Migration runner branch policy

- Workflow: `.github/workflows/staging-db-migrations.yml`
- Environment: **`pzd-staging-migrations`** (not `pzd-staging` CD)
- Ref gate: exact `refs/heads/version/MAJOR.MINOR.PATCH` only (`version/0.0.5` for this feature)
- Refused: `main`, tags, feature branches, wildcards
- Apply confirmation must be exactly: `APPLY pzd_staging 0014_player_progression`
- Required environment reviewers / no self-approval where configured

**Implication:** 0014 SQL must land on `version/0.0.5` via owner-approved merge of backend #96 **before** plan/apply. Feature branch alone cannot run the Action.

---

## 5. Plan / apply / verify sequence (ordered)

| Step | Action | Mutates DB? | Owner gate |
| --- | --- | --- | --- |
| A | Merge backend #96 (+ client #83 if release-coupled) into `version/0.0.5` | No DB | Explicit merge approval |
| B | `workflow_dispatch` **plan** `0014_player_progression` on `version/0.0.5` | No | Reviewers |
| C | Confirm plan PASS (checksum, PG18, `pzd_staging`, roles, backup config) | No | Operator |
| D | Separate **apply** with exact confirmation string | **Yes** | Explicit apply approval |
| E | Verify SQL PASS (global PK, receipt columns, grants, recovery table) | Read | Record evidence |
| F | Optional recovery-preflight / health checks | No | Operator |
| G | **Do not** set progression flags yet | — | Separate activation gate |

Never combine apply with flag ON or backfill in the same approval.

---

## 6. Feature flag and LIVE_SINCE activation plan

| Variable | Default | Role |
| --- | --- | --- |
| `PZD_PLAYER_PROGRESSION_ENABLED` | unset/false | Gates awards, API enrichment, outbox insert, drain grants |
| `PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS` | unset | Positive SafeInteger fence for **missing-award sweep only** |

**Preflight helper:** `assertProgressionLiveActivationReady(env)` — requires flag ON **and** positive LIVE_SINCE. Use before runtime activation; not required for DDL.

**Recommended activation order (after 0014 verify PASS):**

1. Deploy/restart code that includes PZD-63 with flags still OFF.
2. Set `PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS=<activation_epoch_ms>` (re-enable instant).
3. Set `PZD_PLAYER_PROGRESSION_ENABLED=true`.
4. Restart staging service; confirm privacy-safe `progression_live_recovery_batch` diagnostics.
5. Smoke: one trusted F2-B completion → +100 XP exactly-once; flag OFF path unchanged for guests.

**Disable / re-enable:**

- OFF: no writes/sweep/drain grants; existing outbox rows **remain**.
- Re-ON with new LIVE_SINCE: OFF-window completions are **not** swept; **already-queued** outbox still drains (pending XP preserved).
- Historical backfill (`backfillOfficialSeriesXpBatch`) remains a **separate** owner-gated entrypoint — never auto on deploy.

---

## 7. DB storage and query performance measurements

Estimates (Alternative B) live in `docs/architecture/PZD-63-DB-MINIMUM-COST-ANALYSIS.md` (receipt BIGINT + live recovery outbox included).

**Still NOT_RUN / required before broad activation:**

| Measurement | Method | Gate |
| --- | --- | --- |
| EXPLAIN (ANALYZE, BUFFERS) award insert + projection upsert | Staging after 0014, synthetic series | Operator |
| EXPLAIN public/leaderboard progression join (50-row page) | Staging | Operator |
| Live recovery due-index scan under quarantine backlog | Staging | Operator |
| Table/index size samples | `pg_total_relation_size` on three tables | Operator |
| p95 award path under concurrent F2-B | Load/script — privacy-safe | Optional |

Do not claim measured PASS from CI unit/PG functional tests alone.

---

## 8. Physical UAT and Log Gönder / Inspector

Binding: client `docs/staging/STAGING-OBSERVABILITY-RELEASE-GATE.md`. **Absolute no-regression** for Log Gönder.

| Scenario | Expectation | Status until run |
| --- | --- | --- |
| Flag OFF build | Neutral PZD-61 frames; no XP banner; guest/practice offline OK | NOT_RUN |
| Flag ON + fence | Official series → +100 once; banner once; profile/leaderboard frame | NOT_RUN |
| Kill/relaunch / A→B→A | No duplicate banner for same `sourceType\|sourceId` | NOT_RUN |
| Log Gönder | HTTP **201** + nonempty `reportId`; Inspector Request ID correlation | NOT_RUN |
| Crash Test (staging) | Visible; honest Firebase state | NOT_RUN |
| Auth lifecycle | Guest, verified, logout, switch — no cross-account XP/banner leak | NOT_RUN |

Green CI ≠ UAT PASS.

---

## 9. Explicit non-goals (this plan)

- No economy / frame / API contract redesign
- No architecture change beyond Alternative B already in 0014
- No SSH apply, no production migration, no unpaid historical auto-backfill
- No merge/deploy/flag ON without separate owner approval

---

## 10. Approval checklist (copy to Jira when requesting gates)

- [ ] Backend #96 + client #83 CI green on exact HEADs
- [ ] Owner merge approval → `version/0.0.5`
- [ ] Owner plan approval → `0014_player_progression`
- [ ] Owner apply approval → confirmation string
- [ ] Verify SQL PASS recorded
- [ ] Measured EXPLAIN / size samples recorded (or accepted deferral)
- [ ] Owner flag + LIVE_SINCE activation approval (separate)
- [ ] Physical UAT + Log Gönder/Inspector PASS
- [ ] Historical backfill decision (run / defer / never) recorded
