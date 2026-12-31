# PZD-49 — Isolated staging CD (Forest Dash shared host)

> **CURRENT CONFIGURATION (2026-11-22):** Read [docs/staging/SERVER-CONFIG.md](../../docs/staging/SERVER-CONFIG.md) first. This older PZD-49 plan retains historical, superseded gates/status. **Oracle IP is 84.13.66.211**, backend CD is deployed on `version/**` pushes; the public HTTPS staging endpoint remains **unverified/broken**. Do not rely on the old “not deployed” text or `APPROVED_FOR_CD` instructions below.

## Status
Pipeline code prepared on PZD-49 branch. **Not deployed or end-to-end validated.** The existing Forest Dash service is not a deployment target. Production will use a separate server and remains subject to PZD-45.

## GitHub Actions
`.github/workflows/staging-cd.yml` verifies Node 26 typecheck, Stage F1 auth tests, Stage F2 tests and shell syntax on PR. On main push, deploy is additionally gated by repository variable `PZD_STAGING_CD_ENABLED=true`, the protected `pzd-staging` GitHub environment and successful verification. Keep the variable **unset/false** until initial host setup and owner approval.

The `pzd-staging` environment must be created with restricted deployment branches, required reviewers and these dedicated secrets:
- `PZD_STAGING_HOST` — Oracle VM host (not a URL).
- `PZD_STAGING_USER` — dedicated unprivileged Puzzle Duel deploy account.
- `PZD_STAGING_SSH_PRIVATE_KEY` — dedicated SSH private key, **not** the Forest Dash production deploy key.
- `PZD_STAGING_SSH_KNOWN_HOSTS` — verified pinned SSH host key.

Never copy Forest Dash secret values to source, PR text, or logs. Repository secrets are not shared automatically.

## Host provisioning prerequisites — explicit owner approval required
1. Inspect VM memory/disk/CPU, PostgreSQL 18 support, firewall, DNS/TLS and existing Forest Dash/Caddy/service resources **read-only**.
2. Provision isolated `pzd-staging` Linux user, HOME-owned `~/pzd-staging/releases` and `~/pzd-staging/APPROVED_FOR_CD` approval sentinel. Use separate DB `pzd_staging`, roles, backup/restore and secrets. Do not use `pzd_ingress`, Forest Dash DB or production DB.
3. Install Node 26, npm, curl, systemd user-service with lingering as approved. Create a dedicated `pzd-staging.service` that runs the **approved non-production** server from `~/pzd-staging/current`. Keep it loopback-only on 127.0.0.1:8787 with a safe `GET /healthz` returning 2xx without auth; validate health route does not bypass ranked feature gates.
4. Explicitly approve migrations and initial DB provisioning separately; **deployment script never runs migrations**. Before a staging deploy, CD verifies every required migration against the applied checksum ledger and the current read-only verification twin in the dedicated migration environment. PZD-79 requires 0019 then 0020; use the manual migration workflow for plan/apply/verify, with the existing private backup and recovery plan.
5. Test a manual staging rollout, confirm Forest Dash service unaffected, test rollback and log correlation, then set GitHub environment/reviewers and enable variable `PZD_STAGING_CD_ENABLED=true`.

## Deploy semantics
After source quality and required migration verification both pass, the workflow archives source at the triggering SHA, confirms it is still the release branch tip, copies it by pinned-host SSH, and invokes `ops/staging/deploy-remote.sh` as dedicated account. The remote script rejects unprovisioned hosts and absent approval sentinel, extracts into a new SHA-named release, installs production dependencies, switches the `current` symlink, restarts **only** the `pzd-staging.service` user unit, and probes `http://127.0.0.1:8787/healthz`. On restart/health failure it restores the previous release symlink and restarts that service (or stops on first install). **No database rollback.** No privileged sudo commands or Caddy/Forest Dash modifications are performed.

## Outstanding hard gates
The current backend UAT entrypoint is explicitly test-only and not proven suitable for remote staging. A secure staging runtime, verified health endpoint, environment secrets, isolated DB provisioning, VM access and live smoke test are **NOT_RUN**. Do not enable CD variable or create approval sentinel before these are reviewed. No production ranked HTTP, production migration, production provisioning or production deploy is authorized.

## Migration readiness before deployment

`required-for-deploy.txt` under `ops/staging/migrations/` is an ordered list of migrations required by the current candidate. The CD job invokes the canonical migration runner in verify mode only (live history checksum and schema PASS). A missing migration or a failed/skipped verification stops deployment. After manually applying and verifying through the separate protected migration workflow, start a new staging CD dispatch with exact input `confirmation=DEPLOY VERIFIED PZD STAGING` on the release branch; reruns are not deployment attempts. No migration, runtime secret, or database credentials are passed to the application deployment job. Do not deploy a stacked precursor PR before the combined guarded candidate.

## Geometric V2 staging bootstrap (PZD-79)

After the protected fresh migration checksum/schema verification, the dedicated staging backup role creates a private full custom-format snapshot on Oracle, lists the archive, and checks its checksum. No data leaves Oracle; no migration is applied by CD. The runtime account then initializes the **current UTC week** only if it is completely empty (no pinned days, claims or settlement), or verifies all seven existing final manifests and 42 plans without mutation. A partial, legacy, or inconsistent week stops deployment; the system never silently overwrites it. The next week is prepared through the existing forward-only publication path. Both use the canonical engine and settlement/publication locks. No calendar date is hardcoded.

Only after successful preparation does CD atomically configure the existing staging epoch pin for Geometric V2 and restart the same isolated service. Existing valid final cutover dates are retained. On failure the previous private configuration and release pointer are restored before restarting; published immutable plans are not deleted. The existing systemd timer keeps twice-daily next-week preparation active (literal schema-bridge false is allowed; true or unknown denied). Host-level timer installation remains a separate privileged operator provisioning step; CD does not expand sudo permissions. Production and Forest Dash are out of scope. No DB reset is performed by this path.
