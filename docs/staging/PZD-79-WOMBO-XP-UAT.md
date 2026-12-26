# PZD-79 — Wombo staging deployment and XP UAT

Status: preparation only, 2026-12-26. No release promotion, live ingress change, migration apply, distribution or UAT approval. Do not infer live readiness from CI.

## Reviewed source and evidence

- Client PR #119, `0c6e21105769a212094e8665ace2617f39df1d97`: shared-pattern gameplay and durable authenticated replay outbox. Use a pinned, reviewed client SHA for physical UAT. No approved feature opt-in or old gameplay fallback.
- Backend PR #123, `e6ccd87c7a3b0e6d45c2fc7816703ac8d5d24992`: shared Wombo replay and progression receipt, migration 0019. Stage E PG passed at this SHA (run 51995868620). The separate readiness branch adds deployment/Inspector contracts only.
- Ranked calibration PR #124 is independent and still pending. Do not change its branch or restart its simulation. Do not activate new ranked rules without the paired fairness gate and explicit owner approval. Inspect the final release candidate for ranked runtime isolation before any promotion; if it cannot be proven, isolate Wombo deployment from ranked changes.
- Local: 8 readiness tests PASS, bash syntax PASS, migration/verify SQL guard PASS. Not evidence of a live HTTP route or database schema.

## Deployment gates and ordered runbook

1. Review and approve the exact staging-only source candidate. Release branch pushes automatically invoke staging CD. Do not promote before required CI/branch policy and owner approval; no production deployment. Confirm existing ranked behavior and existing progression config unchanged. Separate ranked activation from Wombo.
2. Approved staging operator checks the *live* Caddy config and permits exactly `/v1/wombo/replay` in the Puzzle Duel site's existing allowlist, if missing. No wildcard, unrelated service, credential, or TLS change. Validate config before reload. The repository example does not edit the actual Caddy service. This requires separate operator/owner authorization.
3. After approved release promotion and CD, record deployed SHA, loopback health, and internal/external unauthenticated replay POST returning 401 (the deployment script rolls back the application if the probe fails). No token, player mutation, TLS bypass or database apply. Public transport is the configured HTTPS origin, not the JWT issuer. Verify from a reachable trusted staging operator/device; direct workspace health probe was inconclusive.
4. Check progression (existing 0014 schema/history/grants and enabled config) using the read-only `staging-progression-preflight.yml` workflow. Confirm the dedicated migration environment is authorized for exactly `version/0.0.10`. Once both 0019 files exist on approved release ref, request read-only plan:
   ```bash
   gh workflow run staging-db-migrations.yml --repo puzzle-duel/puzzle-duel-backend --ref version/0.0.10 -f migration=0019_wombo_completion -f mode=plan
   ```
   Review the migration identity/hash, staging-only DB and history. Plan does not execute the migration or backup. SQL SHA256: `bbfdeca78ea3521102b4864d5188d941941ab34de998b307c095a435a93f0e60`; verify twin: `306825398024cb965439d045b231683ad1dd88e69597bcc00ae3b7d709689011`.
5. **STOP before apply.** Obtain separate explicit owner approval for live staging migration 0019 and exact confirmation `APPLY pzd_staging 0019_wombo_completion` via the dedicated workflow/environment. Retain the private backup evidence, verify backup listing, transaction and verify twin; restore rehearsal remains NOT_RUN. Do not reset DB or use ad-hoc SQL. Run dedicated read-only `mode=verify` after apply and record success. Missing schema must fail closed; 401 alone does not prove XP works. Application rollback does not roll back the additive database migration; any restore requires a specific approved recovery plan.
6. Only after schema/route/progression readiness, build the pinned client via the existing local Mac iOS staging release script using Wi-Fi device installation, owner-approved features present, staging test ads and no production credentials. Run physical UAT below. No Firebase upload by this runbook.

## Physical iPhone UAT matrix

| Case | Procedure | Pass evidence |
|---|---|---|
| Online | Existing verified staging account; record profile XP; finish one Wombo game with network. | Game end +20 XP; replay-verified receipt; profile XP delta exactly +20, refresh/restart consistent. |
| Offline durable | Same verified account, disable network before distinct Wombo game; finish; check pending XP; terminate/relaunch offline. | Game playable; completion/proof persists; no assertion of BE verified XP before server receipt. |
| Reconnect | Restore Wi-Fi, foreground app or wait through retry cycle; refresh profile. | Pending proof acknowledged, exactly +20 XP for that game and no duplicate upon repeated foreground/refresh. |
| Account isolation | With pending offline proof for account A, sign out/switch to B only when possible; subsequently return to A. | No XP transfer to B; A remains bound to original proof. Guest-only game never silently credited to a verified account. |
| Diagnostics | Log Gönder after a verified/retried game; inspect matching report. | HTTP 201 + reportId, Inspector finds report and safe `wombo_replay` route with correlated request ID/status; no raw proof/token. |
| Regression | Start existing Tournament/Practice sessions from the approved staging build, inspect current rules/profile on device. | No unexpected ranked activation; Practice and Tournament remain within approved release scope. New ranked activation needs separate fairness approval. |

Do not fabricate replay events against live accounts, manually increment XP, or declare a network/Inspector test PASS using unit tests. The CI PostgreSQL test already exercises exactly-once and collision cases against a disposable database. Record actual UAT outcomes, source/deployed SHAs, receipt/profile deltas and report/Inspector evidence (no secrets). If the endpoint is unavailable, preserve the client outbox and diagnose rather than re-awarding XP.

## Current status

Migration plan/apply/verify, live Caddy update, staging deploy, local Mac client build, physical online/offline XP UAT, Log Gönder and Inspector: **NOT_RUN**. Neither calibration nor existing CI was canceled/restarted by these preparations.

## Isolated release candidate — 2026-12-26

This release candidate is based directly on `version/0.0.10` @ `c8377edb87ea86d1a8042addf4f01597e1679393`. Selected Wombo files and staging gate/test blobs only from readiness commit `39b9ee5e7dcd74b987d4b54d16adc6ce6ae8dcac`. Ranked `core001v3`, dynamic-fun, generator, tournament and badge runtime remain byte-identical to the release base; no ranked calibration workflows or experiments included. Wombo replay and the shared pattern scanner can execute independently of ranked activation. CI and live deployment still require their own evidence. The broader shared resolver PR remains under its fairness gate.
