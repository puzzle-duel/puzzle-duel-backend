# PZD-41 migration startup contract

This repository has no production process entrypoint. The only HTTP servers are test servers. Do not add a ranked listener in order to call this guard.

`assertMigrationStartupReady` in `src/tournament/migrations/f2-migrator.mts` is the mandatory startup guard. Every future ranked writer and the settlement worker must call it on their PostgreSQL pool and abort before the first write when it throws. A process that skips the call is outside this contract.

The guard refuses startup when any of these are true:

- `server_version_num` is outside PostgreSQL 18 (`MIGRATION_SCHEMA_INCOMPATIBLE`).
- `public.pzd_schema_migration` is absent, a row is malformed, or the same id appears twice (`MIGRATION_SCHEMA_INCOMPATIBLE`).
- An applied migration id is not in this build's versioned SQL manifest (`MIGRATION_VERSION_AHEAD`).
- A manifest id is missing, or a file's `pzd-requires` predecessor is missing (`MIGRATION_DEPENDENCY_MISSING`).
- A stored checksum is not the SHA-256 of the SQL file in this build (`MIGRATION_CHECKSUM_CONFLICT`).
- A required security trigger is missing, disabled, or replica-only. `tgenabled` must be `O` or `A` (`SECURITY_TRIGGER_DISABLED`).

The required triggers are the claim identity trigger, the five F2-B immutability triggers, the three F2-C immutability triggers, both period-closure triggers, the migration-history trigger, and `trg_admission_receipt_immutable`.

`0010_f2_privileges` is nontransactional because `CREATE ROLE` cannot run inside a transaction. Its `DO` block revokes write privileges and changes ownership before the later `GRANT` statements. If the process stops after that block and before the history row, a retry runs the file again. `CREATE ROLE` ignores the duplicate-role error, the `DO` block is idempotent, and the grants are applied before the history insert. Do not record `0010` as applied until those grants have run.

Calling the guard does not authorize a production migration, a ranked route, or a production failover sign-off.

## PZD-64 0015 staging rollout

The F2 and staging ledgers have different checksum domains. Use only the approved staging migration workflow and reviewed `migrations/staging/0015_celestial_row_plan.sql` + verify twin. The wrapper checks the exact 13-row F2 predecessor history, takes the canonical migration advisory lock, executes byte-identical 0015 DDL, inserts its canonical F2 checksum, and checks trigger/ownership/privileges before the runner commits its own staging checksum in the same transaction. No startup guard bypass, repair of existing history, or runtime DDL is permitted. The verify twin checks exact 14-row F2 history. A pre-existing inconsistent schema/history is a blocker, not an invitation to insert history manually.

**Rollout blocker:** the prior binary refuses an extra F2 migration on restart; the new binary refuses the missing migration. Ordinary staging CD rollback to the old binary after applying 0015 is not safe. The candidate now implements an explicit dormant staging schema bridge (`PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED=true`, both Celestial activation variables unset). It accepts only exact canonical predecessor 13-row history plus all predecessor triggers and no partial 0015 objects, or the full strict 14-row schema. First deploy and verify this dormant bridge against the old schema; only then apply 0015 via the approved runner. Do not roll back to the pre-bridge binary after 0015, even if CD offers it. Remove the bridge flag when activation is separately approved. Bridge regression and on-host recovery remain gates; do not simply push a version branch and rely on symlink rollback. The staging workflow requires exact release branch authorization, explicit apply confirmation, private backup and verification. Backup archive validation is not a restore rehearsal. No live migration or activation is authorized by this document.

Prepare only a full future UTC Monday week after schema readiness and an explicitly approved staging operator invocation of `tools/prepare-celestial-week.mts`. Keep Celestial flags off until the entire week is prepared and release checks pass. The first eligible UTC Monday following 2026-12-12 is 2026-12-14 00:00 UTC (03:00 Türkiye); this is an eligibility date, not an activation commitment. If missed, choose the next future Monday; never backdate or rewrite current days. Physical Celestial tournament UAT requires an eligible prepared day, not a client clock override. Log Gönder / Inspector and device regression remain mandatory.

## PZD-66 0016 staging rollout (dormant schema only)

Use only the reviewed staging runner with `migrations/staging/0016_verified_evidence_certificate.sql` and its read-only verify twin. The wrapper acquires the canonical transaction lock, checks PostgreSQL 18/staging primary/owner and exact 14-row F2 history, embeds canonical 0016 bytes, records canonical SHA-256 and checks relation-specific trigger/function ownership and least privilege. The runner must commit the staging ledger in the same transaction; the verify twin checks exact 15-row F2 history. No direct SQL execution, manual ledger repair or schema downgrade.

Before any live change, verify release branch authorization, runner compatibility, private backup and an isolated ownership-preserving restore, deploy a dormant bridge build with PZD_STAGING_CERTIFICATE_SCHEMA_BRIDGE_ENABLED=true and the old 0015 bridge flag off, verify current Celestial activation remains unchanged, and pin that exact compatible build as rollback target. Never roll back to a pre-0016 bridge binary after migration; it refuses the newer history. Freeze activation until coverage, concurrency, key lifecycle and load gates pass. No live migration or activation approved by this document. On-host restore rehearsal and Log Gönder/Inspector UAT remain NOT_RUN.
