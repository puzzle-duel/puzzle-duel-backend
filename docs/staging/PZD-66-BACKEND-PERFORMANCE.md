# PZD-66 — Backend latency remediation

Date: 2026-12-12 · Base: version/0.0.7 (78dc9c31c97d5957ce3a0940fa20d818507f4898) · [Jira](https://puzzle-duel-app.atlassian.net/browse/PZD-66)

## Evidence and scope

[Inspector 49007374018](https://github.com/puzzle-duel/puzzle-duel-backend/actions/runs/49007374018): backend command 88 / 1868 ms, series 1797 ms, weekly leaderboard 3327 ms; slow client pipeline 4137 ms. 12 HTTP 200 and one device-registration 404. A few retained samples are not p95. Previous two Inspector runs 48966708670 and 48967402751 contain the same samples. No query, lock, or pool-wait breakdown exists for this report.

Source inspection: staging-server.mts configures max 3 pool connections, 3000 ms connection timeout. postgres-uow.mts and f2b-publication.mts previously retained a checked-out connection across post-commit operations acquiring from the same pool. F2-B duplicate reconciliation also used the pool before releasing its rolled-back connection. This creates a potential starvation path; its contribution to measured UAT latency is not yet established.

F2-C provisional read loads all relevant claims, checks epoch homogeneity, sequentially authorizes completed claims by durable replay/HMAC, ranks all eligible results, then paginates. F2-B owned results also uses the eligibility read path. The HTTP command performs an extra independently owned board projection after the authoritative command. The adjudication transaction takes the weekly-settlement lock before the per-series lock. These are profiling candidates, not permission to bypass replay, locks, or ownership.

## Phase A — connection lifetime

- Release the transaction client immediately after durable COMMIT on normal move application and standalone publication; no pool-slot reservation during the existing post-commit badge/XP awaits.
- On standalone publication rollback, release before duplicate reconciliation; destroy the connection if rollback fails. Ensure each connection is released exactly once. Never issue rollback on a client already returned to the pool.
- Existing result, transaction, provenance, retry, badge, and progression outbox semantics unchanged. No asynchronous award redesign; no schema, indexes, deployment config, pool-size, HTTP, diagnostics schema or client changes.
- Add two actual PostgreSQL integration cases using a max=1 pool: post-commit hook sees no checked-out client, queries committed publication successfully; verify terminal H1 and standalone publication outcomes and single completion. Existing lost-response, rollback, replay and XP tests remain.
- Read AGENTS.md, BLUEPRINT.md, docs/staging/SERVER-CONFIG.md, PZD-64 Celestial design, staging observability gate and current Inspector/logging source. Shared client development history was located at docs/DEVELOPMENT-HISTORY.md; no backend file at that path. This document records the backend milestone.

## Phase B — measure first

Add bounded monotonic timing with existing correlation/privacy constraints: pool acquisition, advisory lock wait, admission, engine/replay, publication transaction, post-commit awards, owned board projection, results eligibility, ranking claims/eligibility/rank. Never emit query text/parameters, identifiers other than existing private correlation, secrets, raw payloads or private rows. Add tests for allowlists and inspector correlation. Preserve Log Gönder and Crash Test gate. Report cold/warm, normal/final H1, single/concurrent player sample counts, p50/p95/p99, pool pressure. Measure against pre-change baseline with comparable workload.

## Phase C — read-path optimization

Only after profiling: consider batched evidence reads or bounded concurrency with pool headroom. Preserve exact replay/HMAC, owner/epoch fences, provisional snapshot and cursor semantics, immutable FINAL settlement, fail-closed behavior, no stale or unauthorized scores. Any materialized trusted projection/cache requires explicit invalidation and tamper-test design before adoption. Do not remove settlement lock or increase pool size blindly.

Provisional targets (not measured yet): normal command p95 <=50 ms, series p95 <=100 ms, weekly ranking p95 <=200 ms. Separate H1 finalization SLO after benchmark. Registration 404 tracked separately.

## Gate

Phase A code and tests authored; tests, CI and physical staging UAT NOT_RUN at initial commit. No merge, deployment, migration or staging modification. CI and real-device Log Gönder exact correlation required before acceptance. 

## Phase B — request-scoped instrumentation candidate

Fixed stage allowlist, monotonic elapsed time, bounded count and duration, AsyncLocalStorage only around staging tournament HTTP, attached to existing HTTP event. Inspector emits only numeric stage metrics indexed by HTTP row; no client report contract change. Nested timings overlap; pool_acquire measures explicit UoW checkouts only, not every implicit pool.query; publication_proof includes database and replay. No standalone SQL timing or benchmark yet. CI and live staging UAT pending.

## Phase C1 — proof-local durable manifest lookup reduction

Phase B HEAD d221501: all five CI runs PASS (49020816473, 49020800707, 49020800791, 49020800674, 49020800731); physical staging profiling NOT_RUN. Static inspection found six repeated owned-claim lookups and six manifest lookups inside each Celestial loadProof, despite the claim already being read by loadProof. Reuse that exact durable owned claim digest, load the pinned manifest from DB once per proof, and retain separate persisted private plan reads, plan integrity, both initial hashes, every move replay, score checks and HMAC. No cross-proof cache, new concurrency, SQL schema, pool tuning, or FINAL behavior change. Expected reduction: 11 SQL calls per six-game Celestial proof (18 to 7 in claim/manifest/plan resolver alone; existing outer claim query unchanged). This is static query-count analysis, not measured latency. Existing gameplay resolver still independently reads the owned claim. The actual two-player migrated PG HTTP E2E test now counts SQL calls for eight daily/weekly category reads, asserts 16 manifest / 96 plan / zero repeated claim lookups, then checks wrong-key ranking still excludes both players with fresh proof queries. New test and CI pending; no live measurement or rollout. Broader Phase C tuning only after profiling; no durable replay bypass or trusted-cache design approved.

- Phase C1 CI f421e41: both quality gates and generator parity PASS; Stage E failover PASS. PG 49022265636 and staging auth 49022265507 failed typecheck only (TS2451 duplicate `denied` at lines 241/418, TS2339 `rows` on Response). f5cc192 renames new wrong-key ranking variable to `deniedRanking`; no runtime or assertion semantics changed. New HEAD CI and query-count regression pending; no merge/deploy or live UAT.

## Phase C2 — batch private row plan reads

C1 HEAD 3a9f709 all four workflows PASS: quality 49022710793, parity 49022710710, auth 49022710770, PG 49022710762 (including HTTP E2E and failover). C2 changes only proof-local fetching: single ordered query for six rows, exact cardinality and ordinal checks, shared per-row validation of version, dimensions, capacity, manifest, payload and expected digest, initial-state restoration and owned binding checks. Each game is still fully replayed; publication seal and final scores still verified. Single-ordinal gameplay loader remains. No cross-proof cache or schema changes. Expected resolver query count 18 -> 7 -> 2 per completed Celestial series; 16 fewer than baseline (88.9% of this subset, not overall latency). PG E2E counters updated to one plan batch per proof; test-only query-result faults missing/duplicate/wrong digest must exclude both players, then clean read restores ranking. CI and live staging timings pending; no merge/deploy/migration. Full replay CPU still unoptimized.

## Phase C3 — proof-local immutable engine reuse

C2 HEAD 23cba95 all five workflows PASS, including PG 49024315720 and failover. Static CPU candidate only: batch loader previously constructed and validated six immutable engines then discarded them; proof binding separately hashed each raw plan and constructed six more engines (including another canonical digest). Reuse the six engines directly from the durable batch, retaining exact ordinal/metadata/payload/expected digest checks in loader, manifest/owned binding checks and both initial-state hashes in verifyCelestialProofEngine, every move replay, snapshot/ledger comparisons and HMAC. Each engine remains local to one proof; single-ordinal gameplay loader retains existing behavior. Static six-game batch path reduces engine construction 12 -> 6 and full plan digest computation 18 -> 6 (not whole replay CPU or latency). Added E2E valid-encoding altered payload fault; retained missing/duplicate/digest/wrong-key/recovery and query-count assertions. No cross-request cache or durable projection. Further tuning subject to staging profiling gate; CI and actual timings pending, no merge/deploy/migration/client changes.

## Phase D1 — single-plan engine reuse

C3 HEAD bf61b39 all five workflows PASS including PG 49025485706. Extend same validated immutable engine reuse to single-plan loader used by authoritative gameplay and public board projection. Same durable ownership, manifest, payload, expected digest and both initial hashes; no changes to HTTP, locks, journal, retries, projection coherence or post-commit awards. Static per loader invocation 2 -> 1 engine constructions, 3 -> 1 full plan digests, SQL count unchanged. Existing single-plan data accessor remains. PG E2E now additionally checks inline authoritativeBoard revision/hash/public state against independent GET for every committed move including H1. New CI pending. D2 query/lock/H1 changes deferred pending staging profiling (Phase B gate); no measured latency, migration, client changes, merge or deploy.

## Phase D2a — profiling before projection and H1 changes

D1 HEAD 1d97e26 all five CI workflows PASS including PG 49026305336. Inspection: owned board reads claim, ordinal (fence/bindings/snapshots), snapshot, fence, writer, DB clock, then Celestial binding/snapshot/owned plan and ledger. Projection compares cursor, last ledger watermark and snapshot hash; do not remove these checks. H1 awaits atomic publication, then badge/XP post-commit work; no lock or award changes without evidence. Added test-only request timing context to existing migrated two-player Celestial HTTP E2E. PZD66_CI_PROFILE outputs fixed categories ordinary (non-publication commands, including advance/retry), publication commands, board and results, with count/p50/p95/p99 in ms and existing stage timing summaries; stages overlap and missing stages have count zero. No identifiers, payloads, SQL or secrets logged. CI host with pool max 12 is not staging (configured max 3), not a load test; no latency threshold. New CI pending. Actual staging profiling and D2 runtime changes remain gated; no merge/deploy/migration/client changes.

## Phase D2b — compact board ledger projection candidate

D2a HEAD ffaa9c0 all five workflows PASS (PG 49026929844). Two CI profiles: ordinary command p95 87–89 ms (238 samples each), board p95 29–31 ms (242 each), H1 730–1440 ms (two per run), proof up to 683 ms, weekly lock wait up to 706 ms. CI host pool 12; staging profiling NOT_RUN. Owner requested D2b; narrow candidate based on CI evidence, wider runtime/lock changes remain gated on staging. Replace public board's full ledger transfer with one SQL statement returning count and latest watermark in a single statement snapshot, plus all-row ruleset and move/tap object structural checks. No changes to full replay, admission, ownership, snapshot/hash/cursor/last-watermark comparisons, wire or locks. SQL round-trip count unchanged; returned rows N -> 1 (including empty aggregate), no historical move payload transferred. SQL scans history; latency benefit not established. PG E2E compares compact checkpoint with original full ledger for all six games and both players, including zero-move checkpoint. Existing inline board vs GET and privacy assertions retained. New CI and comparable timing pending. No migration/client/merge/deploy.
