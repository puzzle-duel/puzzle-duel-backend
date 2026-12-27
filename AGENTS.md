# AGENTS.md — Puzzle Duel Backend (binding for coding agents)

> **PZD-71 owner decision (2026-12-27):** League is the permanent competition presentation and lifecycle. No build-time, runtime or test override can disable it. New client navigation uses League standings and Summit only. Historical global leaderboard APIs/replay remain version-compatible, not alternative product screens. Keep verified-account, schema, staging/production and per-package distribution safety gates; do not conflate them with a product switch.

> **PZD-79 — final owner-approved rules, 2026-12-27.** [Current canonical contract](docs/features/PZD-79-shared-geometric-resolver.md). All new Practice, Tournament and Wombo sessions use the V2 pattern-first geometric matcher: horizontal/vertical runs ≥3, square, L, T, S/Z, U, plus and monotone staircase (rotations/reflections). Valid subpatterns may clear inside irregular groups; arbitrary connected 4+ never qualifies by size alone. Every cell is playable: zero fixed obstacles in generators and authoritative state, not a visual mask. Match by Shape; unique simultaneous clear, existing directional shift, FIFO row entry and rescan. Preserve existing board sizes, initial stone counts, scoring and moves; Wombo alone has group-size and wave-based move bonuses. Fairness and public replay parity are verified for the integrated source; staging activation, device UAT and diagnostics are separate gates. No new product flag or legacy fallback for new sessions. Historical contracts, data and evidence below are version-specific, not current defaults.

## Authority
Read `BLUEPRINT.md`, `docs/features/`, applicable `docs/adr/` and relevant contracts before changes. Backend owns ranked truth; do not modify client repo as side effect.
Accepted ADRs are binding; Proposed ones require owner decision. When unclear STOP and raise an explicit question, never add speculative endpoints or product behaviors.

## Invariants
- Keep a distinct Puzzle Duel service, database/schema, credentials, logs and deploy units from SportsDash; shared host does not mean shared trust/data boundary.
- Server-issued versioned board + private supply + immutable row plan; new PZD-79 sessions reject nonempty blocked coordinates. Historical versions retain their original blocked cells. Verify all submitted moves by deterministic replay, **never trust a client score**.
- Validate game version and challenge ID; atomic one-official-attempt rule, idempotent retries, no duplicate ranking by replay, handle races and account linking carefully.
- Principal is an internal player ID. External Apple/Google IDs are provider-scoped, verified server-side. Guest identity upgrade never blindly merges identities; never trust email alone.
- Partition leaderboards per challenge/ruleset/difficulty; define all-time ranking math explicitly before implementation.
- Use transactional limits, rate limiting, safe request size constraints, structured logging without raw credentials/tokens, minimal personal data; no fake competitors.
- No paid boosts impacting ranking. Preserve authorized staging-only Tournament activation and existing production hard-deny; Monster Tournament is not approved. Wombo Combo is the separate approved 8×8 mode.

## Mandatory staging observability reading gate — EVERY backend task
Before any endpoint, auth/session, request, diagnostics, staging/CD or logging change, read the [client canonical staging observability release gate](https://github.com/puzzle-duel/puzzle-duel-client/blob/version/0.0.2/docs/staging/STAGING-OBSERVABILITY-RELEASE-GATE.md) and backend `.github/workflows/staging-diagnostic-status.yml`, `src/diagnostics/http-correlation.mts`, `src/diagnostics/report-store.mts`, `src/staging/staging-server.mts`. Preserve the same 32-lowercase-hex `x-request-id` from the client, safe route/status/duration/error-code logging and Report ID/Request ID correlation. Keep all event/schema allowlists and privacy constraints synchronized across client, backend and Inspector. Never claim end-to-end verification from passing CI alone; identify NOT_RUN UAT. The named Gökhan/Serap test-player provisioning/enrollment was reverted; do not restore it for logging work. No gameplay or animation changes.

## Security and deployment
No secrets or live config in public repo, fixtures, actions logs or PRs. Do not change SportsDash services, network bindings, DB or secrets without approved infrastructure ADR. Safe migrations, backups/restore and health checks required before production. Do not add a product feature flag for the approved final resolver; keep existing staging epoch/authorization guards.
Require API contract tests, replay vectors matching client, concurrency/idempotency/security tests, error path tests and migrations with rollback guidance. Format/lint/test reports must state what actually ran.
Work on branch/PR only. Never merge, deploy, change infra or provision paid resources without explicit approval.

## Mandatory post-development summary (GOLDEN RULE)
After every meaningful milestone, implementation, bug fix, refactor, or review remediation, deliver a development summary to the owner **in Turkish** (keep file names and technical identifiers in English) and record the same summary on the corresponding Jira issue. The summary must cover: what changed, why, how it works, files, impact, decisions, executed tests with actual results, GitHub branch/SHA/PR/CI, Jira status/comments, remaining work, next step, and whether owner action is required. Do not treat a milestone as complete until this summary is delivered. Providing a summary does not by itself require stopping for approval unless a real approval gate was reached.

# PZD-77 — scope-aware CI (owner mandate)

- Before development, classify real changed paths and choose only relevant local tests; do not infer from Jira labels or PR title. Pure visual Flutter work belongs in the client repo and must not cause a backend PR, backend load test, native build or package dispatch.
- UI fast path is deliberately narrow: the checked-in CI scope allowlist, UI tests/assets, feature/design notes and release manifest metadata. Full Flutter analyze/test and release metadata checks remain. Rules package changes run Dart format/analyze/test on release and main PRs. Auth, diagnostics, gameplay engine, native SDK/config, API/DB, CI policy and unknown/mixed changes require full applicable checks.
- Backend docs/isolated advance Inspector changes use the fast path; the independent Inspector workflow still runs for Inspector edits. Any server runtime, migration, contract, test or unknown change uses the full backend suite. Release promotion (version branch as head), version pushes where already configured and manual full verification retain existing gates.
- Only poll relevant checks for the final SHA. Do not rerun pending jobs, repeat PASS tests or wait on unrelated nonrequired jobs; investigate a concrete failure only. Superseded PR verification can cancel, but do not cancel protected package/deploy or unrelated active work. SKIPPED/NOT_RUN is never PASS.
- Never bypass branch protection, owner UAT/Log Gönder and Inspector, or release quality gates. No Firebase upload without explicit per-package owner approval; no unapproved deploy/merge. No production or staging secrets on PRs.
