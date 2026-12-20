# Staging Advance Diagnostic Inspector (PZD-50 follow-up)

## Purpose

The 2026-12-20 UAT report contained HTTP 409 for a tournament command after
the third Easy game. The Unified Request Log Inspector correlated the report,
but the error code was not recorded. This separate read-only workflow shows
the durable advance journal outcome categories without manual Oracle SSH.
The existing Log Gönder endpoint, report/request correlation, allowlists,
client, gameplay, writer and ranking behavior are unchanged.

## Run

After review and authorized release-branch publication, use the approved
staging release branch (never main) and the original UTC **manifest** date.

```bash
gh workflow run staging-advance-inspector.yml \
  --repo puzzle-duel/puzzle-duel-backend \
  --ref version/0.0.8 \
  -f manifest_date=2026-12-14
```

Read the Actions Summary for ordinal, durable outcome, allowlisted reject
reason, await-advance flag and aggregate count. This is not per-player or
per-request correlation: no player, session, series, admission or request
identifier, precise event timestamp, score, board or raw response leaves Oracle.
Repeated HTTP attempts with the same key can replay an earlier durable
outcome without creating another journal row. Rejections before journal
admission (including some idempotency conflicts) may not be represented.
No persisted results is not evidence that gameplay is healthy.

## Security and execution

- Read-only manual workflow on an exact version release ref permitted by
  the existing protected staging environment; PR validation has no secrets.
- Same pinned SSH host identity, existing backup service config and role.
  No new credentials, privileges, database objects or files on Oracle.
- The script checks service file ownership/mode and local PostgreSQL 18,
  database name, role and read-only transaction before the query.
- Date is strictly validated and passed as a psql literal variable.
  Fixed SQL only: aggregates durable outcomes; strict output allowlist,
  row cap, connection/statement/lock/process timeouts; no raw errors.
- No restart, deploy, migration, writer recovery or mutation. Never expose
  credentials or widen environment branch authorization.
- Staging release workflow-only publication must use a separate authorized
  release PR with a `[skip ci]` merge commit to avoid triggering staging CD,
  after the PR validation checks are green. Do not merge main into the
  release branch as a side effect.

## Verification

```bash
python3 -m unittest discover -s test/diagnostics -p test_staging_advance_inspector.py -v
```

Unit/contract tests cover strict date parsing, literal SQL parameterization,
identity/read-only checks, secret-safe failure, bounded output and manual
workflow isolation. A real staging workflow run with the UTC manifest date
is a separate UAT gate. Verify both the new Summary and existing
Log Gönder → Report ID → Unified Inspector correlation on a real device;
do not claim PASS from unit tests alone.
