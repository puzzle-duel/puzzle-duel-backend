# PZD-77 — Scope-aware CI

Owner requested the optimization on 2026-12-23. See https://puzzle-duel-app.atlassian.net/browse/PZD-77.

# PZD-77 — scope-aware CI (owner mandate)

- Before development, classify real changed paths and choose only relevant local tests; do not infer from Jira labels or PR title. Pure visual Flutter work belongs in the client repo and must not cause a backend PR, backend load test, native build or package dispatch.
- UI fast path is deliberately narrow: the checked-in CI scope allowlist, UI tests/assets, feature/design notes and release manifest metadata. Full Flutter analyze/test and release metadata checks remain. Rules package changes run Dart format/analyze/test on release and main PRs. Auth, diagnostics, gameplay engine, native SDK/config, API/DB, CI policy and unknown/mixed changes require full applicable checks.
- Backend docs/isolated advance Inspector changes use the fast path; the independent Inspector workflow still runs for Inspector edits. Any server runtime, migration, contract, test or unknown change uses the full backend suite. Release promotion (version branch as head), version pushes where already configured and manual full verification retain existing gates.
- Only poll relevant checks for the final SHA. Do not rerun pending jobs, repeat PASS tests or wait on unrelated nonrequired jobs; investigate a concrete failure only. Superseded PR verification can cancel, but do not cancel protected package/deploy or unrelated active work. SKIPPED/NOT_RUN is never PASS.
- Never bypass branch protection, owner UAT/Log Gönder and Inspector, or release quality gates. No Firebase upload without explicit per-package owner approval; no unapproved deploy/merge. No production or staging secrets on PRs.

## Implementation
The reusable CI scope workflow checks the actual three-dot diff between the event base and head commits with no rename elision. Unknown/missing paths, diff errors, changed scope policy, sensitive changes and release promotions fail closed to FULL. No label/input can force fast scope. The caller's original verification checks retain their names and heavy jobs are skipped only after a successful scope classification of the small allowlist. Scope test failures trigger full verification and remain visible as failed checks. The dedicated iOS protected distribution job still has no dependency on scope, so approved first-attempt package distribution keeps exactly one macOS runner. Per-PR concurrency separates native verification from distribution; new commits cancel superseded PR checks only.

Known limitation: a file can contain both presentation and logic. Only reviewed paths are allowlisted; unrecognized or mixed files intentionally run full verification. This is not source-semantic analysis. Changes to workflow/dependencies/native config cannot be fast-scoped. Version pushes retain the original native verification and deploy routing; no automatic package is created. Time savings depend on runner availability and are not measured yet.

## Verification
Local dependency-free Python scope tests and workflow syntax checks are required on this PR. GitHub workflow routing and full existing CI must be observed on the final SHA; UAT/Log Gönder/Inspector not run for this CI-only change. No runtime or release manifest edits. No merge, deploy or distribution without owner authorization.

## PZD-79 final resolver CI coverage

Final-engine changes retain full applicable CI. Historical and final replay vectors run separately; mandatory backend Stage E includes final V2 geometry, ranked public wire and Wombo v4 proof/badge regression independent of the experimental fairness branch. Client Dart rules includes final public receipt and Wombo v4 fixtures; Flutter checks Practice/tutorial/Wombo flows. Documentation-only paths keep existing scope behavior; never bypass branch protection or drop load/PG/device acceptance. New fairness simulation remains separately scoped to affected engine evidence.
