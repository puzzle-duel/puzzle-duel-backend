# PZD-79 — PostgreSQL-backed asynchronous Tournament verification

Status: **owner-selected architecture; foundation candidate, NOT runtime-ready**.
Target: version/0.0.10 staging only. This draft changes no live routes, rule identity,
economy, migration registry, role grants, deployment, or feature settings.
The owner selected client-first + durable PostgreSQL queue + dedicated Node
worker + one canonical replay + verified evidence certificate (no Redis/RabbitMQ).

## Why and what is already in place

The current publication path in `src/tournament/results/f2b-publication.mts`
calls `loadProof` on publication and authorization; the canonical ingress/UoW
also adjudicates moves. This stacks expensive engine operations onto HTTP and
settlement. The existing PZD-66 certificate implementation
(`verified-evidence-certificate.mts`, `certificate-key-policy.mts`,
0016/0017) is a prototype; its test-only activation is not production authority.
Reuse/harden it; do not issue a new parallel token or trust a client signature.
Do not mistake the existing committed-board fast path for this architecture.

## Authority and client flow (next integration phase)

1. Reserve the same existing immutable, account-scoped official claim and
   E1/E2/E3/M1/M2/H1 challenge manifests; server pins rules, generator and
   supply identity. The client may render local predicted results immediately.
2. Admit compact commands using existing auth, writer generation, session,
   idempotency, ordered sequence, trusted durable receipt, size/shape limits,
   server time window and deadline/weekly barriers. Do not run the engine in
   this admission path. Do not accept a client score, terminal claim or local
   timestamp as authoritative. Persist the accepted command and receipt
   before responding. Repeated same key/bytes gives same outcome; conflicting
   bytes fail closed. Disconnect, account switch and restart must replay no
   unacknowledged command twice. Fence stale writers and never expose private
   evidence through telemetry.
3. **Private supply constraint:** never send the unrevealed future row plan,
   seed or secrets wholesale to the app. Preserve the existing commitment
   and bounded reveal; a reveal requires a durably consumed sequence slot
   and must be impossible to fork, rewind, retry for different rows or use
   to peek ahead. Client may animate a prediction before the acknowledgement
   but must wait for a genuinely unknown next row, if required. If the secure
   reveal cannot be achieved without local canonical replay, keep that
   indispensable online gate until designed and proven; no security downgrade.
   Full offline ranked play is not authorized by this architecture.
4. Six subgames and Advance are sequential including natural completion and
   existing recovery. A locally declared terminal board is only provisional;
   preserve original time rules and one attempt, including valid trustworthy
   pre-cutoff final receipt eligible when worker is delayed. Do not extend
   time based on client or verifier timestamps. No speculative alternate
   attempts or ranking side effects. Protect admission capacity with bounded
   transcripts, per-account rate/quota and global backlog limits; never
   silently drop accepted pre-deadline evidence.
5. Trusted final ingress seals the immutable receipt/transcript identity
   (server canonical encoding, digest pins final admission + all ordered
   evidence + owner + manifest/rules/generator). In the same transaction
   enqueue one series job. This is the proposed boundary of the foundation.
   A receipt acknowledges durable admission, not validation or publication.
   Duplicate identical identity is idempotent; changed evidence on retry
   is a conflict, not a new chance. Never enqueue from a raw client digest.
6. Separate process claims one job using PG row lock / SKIP LOCKED, lease,
   bounded retries and fencing. Perform full canonical replay of all six boards
   once under exact pinned rules, including every move/Advance, all row reveals,
   legal/terminal state, score and receipt/deadline integrity. Compute summary
   outside settlement/admission long locks. Final transaction reacquires
   existing weekly and series fences in canonical order, checks immutable
   evidence and fresh lease, and atomically publishes F2-B and a trusted
   existing-format certificate. Reusing the certificate is permissible only
   after all durable evidence binding, rotation and tamper tests pass.
   Proof is generated from server replay, not from the client's certificate.
   A worker lost before commit may have to replay again: exactly-once
   externally visible effects, not an impossible exactly-once CPU guarantee.
7. Durable published result and projections are queried without engine replay;
   certificate integrity/binding and authorization remain mandatory.
   Missing/corrupt/unsupported certificate must fail closed or enqueue bounded
   repair work, never run arbitrary full replay on every request. Historical
   data must be backfilled/reconciled only via a separate authorized plan.
   Private pending status is read-only, cheap and account-bound; do not flood
   the service with polling (foreground, bounded backoff with jitter, refresh
   on foreground or navigation). No socket required. Wire parity and client
   contracts must be reviewed together, not unilaterally changed.

## Official effects: preserve existing semantics and ledgers

| Effect | While pending | After trusted verification | Dedup / authoritative source |
| --- | --- | --- | --- |
| Gameplay, local result animation | Predicted board/score, explicitly provisional | Canonical board scores | Existing ordered immutable admission and six proofs |
| Personal record (PZD-53) | No confirmed new tournament record | Max individual completed board score per difficulty+rules/generator, not summed series; equality does not replace metadata | Existing F2-B verified_subgame_score and max-only player_personal_best transaction |
| Level and XP (PZD-63) | No grant and no permanent level advancement | Existing +100 XP per verified completed official series; level/frame math unchanged | Existing global UNIQUE (source_type, source_id), source_id canonical series UUID; immutable award receipt and existing durable outbox |
| Badges (PZD-56) | No official grant or prestige bump | Existing on-time badge and verified milestone/reconciliation, original date semantics | Existing publication rows and player_badge_award uniqueness by player/badge/evidence |
| Daily/weekly league | No official score, rank, promotion or count | F2-B atomic all-six totals; existing league projection/outbox and settlement | Existing series publication identity and league projection seals |
| Home/calendar/manifest | Show local pending verification so the player can navigate away; do not show a confirmed completion or duplicate play entitlement | Read authoritative completed status, refreshed immediately from result/state API after confirmation | Same immutable daily claim/UTC date, account boundary |
| Practice/Wombo | Existing offline & sync behavior, reward economy and provenance unchanged | Existing authorized flows untouched; no new cross-mode grants | Existing independent ledgers |

Publication, record projection, on-time and the durable projection/outbox
intents MUST commit atomically. XP and other derived asynchronous awards may
commit later via existing idempotent outbox/reconciliation; do not falsely
claim they commit in the same transaction today (XP currently fail-soft after
commit). Persist a recovery trigger before publication commit. A certificate
must not make a missing required durable intent look completed. Return confirmed
score and actual award receipt separately; show pending XP if grant not yet
committed. Do not compute XP from client score or grant it on GET. Retries,
concurrent workers, device switches and historical backfill must not grant
another award. Rejected or quarantined jobs never publish, grant records/XP/badges,
or leak into lig totals. Quarantine is an operational fault, not an accusation
of cheating, and needs bounded audited recovery. User-facing pending, confirmed,
invalid and verification-delayed states should be distinguishable, with no
permanent spinner.

League settlement may not mark the week FINAL while a durably admitted
pre-cutoff job is pending/running/quarantined until adjudicated according to
existing accepted-write barrier/compensation rules. Avoid holding settlement
locks while engine replay runs. A final result for a prior week requires
existing trusted cutoff evidence; no retroactive silent mutation of FINAL.
Home may allow returning and starting another legitimately eligible day
without waiting for XP/league projection, subject to existing one-active-claim
policy. Any change to that claim policy is an explicit separate decision.

## Foundation included in this draft

- Unregistered SQL proposal: one job per series, immutable identity inputs
  in the queue API, certificate FK, pending/running/published/rejected/
  quarantined states, ready/expired indexes, bounded attempts.
- Queue operations: trusted-transaction enqueue, idempotent duplicate,
  conflict rejection, SKIP LOCKED claim, lease renewal and fencing,
  backoff/retry, expiry recovery and quarantine. Stale completion throws;
  callers must roll back the entire canonical publication transaction.
  Final publication must not be implemented as a standalone queue status update.
- Dedicated worker loop abstraction: one job at a time; cooperative
  CPU pacing (default target 25% of one core), idle polling and bounded
  structured telemetry. OS CPU quota/cgroup, long job timeout/heartbeat,
  actual server replay adapter, error classification and supervised entrypoint
  are still integration requirements; cooperative pacing is not a hard cap.
- Unit tests and disposable PG queue contract test with fixture-only
  referenced tables. This is NOT a full PostgreSQL HTTP gameplay test.
- No migration registration, grants, runtime wiring, client package or changes
  to existing score/award/publication paths in this draft.

## Integration/release acceptance (must prove, no bypass)

- Canonical replay parity for all six boards, old/new rules, tamper/fork,
  stale writer, fabricated local score, illegal terminal/Advance, supply
  disclosure and cutoff/final-receipt replay; HTTP schema + client parity.
- PG concurrency and crash before receipt/queue commit; crash before/after
  proof/publish/award; expired worker lease; duplicate enqueue; altered evidence;
  partial/rejected/quarantined; key rotation and immutable certificate verification.
- Verify one official 100 XP award, no duplicate from GET/retry/crash, correct
  level and profile revision; record max-only/equal, individual difficulty,
  badges/on-time, league recovery and settlement barrier. Include next-day/home,
  account switching and rejected/pending/confirmed UI. Existing Practice and
  Wombo XP/records/badges unaffected.
- Real Oracle staging baseline and active UAT after approved migration and
  deployment; keep observability gate, 32-hex correlation and privacy.
  Capture CPU for HTTP vs worker, replay count, queue depth/age/oldest,
  verifier p95/p99, retries/quarantine, claim/lease/settlement lock wait, PG
  utilization, move/advance/result/home/personal-record/profile/league latency.
  No private plans, full transcripts, tokens, player IDs or exception text in telemetry.
- Load model in completed series/sec, not only concurrent users. With average
  verified series CPU cost C milliseconds, one-core worker fraction f has
  ideal service capacity 1000*f/C series/sec before DB/overheads; queue
  smooths bursts but cannot remove work or guarantee 100k player capacity.
  Benchmark measured C, verify overload/backpressure and check resource isolation,
  scale/extended load, protected CI. Separate hard quota/replay timeout and
  migration/role design must be reviewed before activation. No Redis/RabbitMQ
  until measurements warrant it.

The design intentionally changes the server adjudication timing described in
ADR-T02 TD-09/10 only after review of client/backend contract and security
invariants. Existing runtime remains unchanged until the remaining gates pass.

## Increment 2 — deferred committed-evidence bridge (test-only, NOT runtime activation)

A narrow migration step now connects the queue to the actual F2-B canonical
`loadProof` and existing private certificate issuer. It intentionally assumes
**all six boards were already server-adjudicated and H1 was durably applied**.
It is not the final client-first move protocol. The final receipt is not copied
from an untrusted request: the PG evidence query binds owner, writer, final
admission, both trusted cutoff timestamps, fence, six bindings/snapshots, ledger,
journal, immutable manifest and private plans. It hashes the canonical PG18
representation server-side and returns only the bounded identity.
No future supply leaks. Lease identity is checked in the read-only replay
snapshot and again in the final publication transaction after canonical locks.
Any digest/owner/generation/lease mismatch aborts; no arbitrary score accepted.
The proof object stays internal to the publisher; no exposed signing API.
One canonical six-board proof runs outside the weekly/series publication locks;
the final transaction consumes the private prepared proof without calling
`loadProof` again. The existing F2-B writer and private rotatable certificate
issuer are reused; the job, verified rows, claim/fence status, existing personal
best projection, required XP and league outbox records, and durable
`badge_projection_pending` intent commit together. Missing XP/league outbox
is an operational failure rather than silent reward loss. The worker adapter
calls this gated method using the queue, not an arbitrary client result.

A new isolated PostgreSQL 18 HTTP scenario explicitly disables the publisher
only for the final H1 in a test fixture, asserts the HTTP action has no
publication proof and creates no confirmed result or rewards, enqueues from the
committed receipt under canonical locks, tests changed evidence and commit
rollback, checks exactly one proof on successful worker calls, certificate
read authorization and existing XP recovery (100 XP exactly once), record
projection/league intent and badge recovery marker. It does not prove atomic
H1 enqueue in the live UoW: fixture enqueue is a separate transaction.
The normal production/staging HTTP handler is untouched. The badge marker does
not yet have a drain adapter. Existing XP, league, GET /results, weekly settlement
authorization still use their strict existing replay paths; they must be moved
to validated certificate reads, with historical coverage and repair, before
claiming one end-to-end replay or activating the worker. The exact digest
currently scans and hashes referenced evidence; PostgreSQL CPU and lock duration
must be measured under scale, including this cost, not assumed free. The worker
uses the existing canonical RR/row-lock pattern: real PG concurrent mutations,
settlement barriers and failure recovery must pass before runtime activation.
No migration apply, role provisioning, runtime claim transition, hard CPU quota,
client package or deployment is part of this increment.

## Increment 3 — certificate-authorized projections and recovery (candidate only)

The new shared certificate codec retains the existing v3 rotation/HMAC
payload and verifies the current evidence digest in a single server-owned
PostgreSQL snapshot containing the signed result, completion identity and time,
provenance seal, and six individual score rows. A missing, changed, malformed
or revoked certificate is denied; no fallback to the synchronous engine.
The candidate is injected explicitly in isolated tests into owned result reads,
XP/recovery, league projection, provisional ranking and weekly FINAL
authorization. The weekly candidate checks every completed claim, rejects
incomplete certificate/projection coverage, and blocks settlement while a
verification job is unsettled (including quarantined). Existing FINAL
authorization and historical/epoch coverage still require dedicated real-PG
settlement tests. Current runtime callers remain on the legacy paths.

Badge recovery takes one published pending marker using SKIP LOCKED and checks
the same signed snapshot. It reuses existing badge rules and evidence-key
idempotency, atomically commits awards plus marker clear, and on failure rolls
back all awards to a savepoint while persisting bounded backoff (three attempts).
Exhausted jobs remain visible for audited repair. No scheduler or migration
registration/role changes are included. Badge history reconciliation remains
an existing DB cost; certificate/manifest digest reads also still consume
PostgreSQL CPU. This design removes repeated engine replay, not all CPU work.

Increment 2 Stage E run 53124203617 reported two published/certified series,
atomic rollback/stale evidence denial, 100 XP per series and durable league and
badge intents. The overall suite failed at the supplementary board assertion
for deferred terminal H1 (publication intentionally pending). Increment 3
asserts the immutable terminal receipt and owned board explicitly, keeps the
existing assertion for other moves, and adds no-result-before-verification,
no-replay post-publication result/XP/league/ranking/badge and revoked/owner
denial checks. Exact-SHA real PostgreSQL evidence is required before marking
any integration gate PASS. The codec and queue unit tests are local only.

Remaining activation gates include client-first bounded submission/reveal and
atomic H1 queue handoff, true FINAL/late/legacy coverage and repair, worker
process startup/shutdown, hard OS CPU limit and measured replay CPU budget,
queue age/backpressure, deployment migration governance, client outbox/resume
and pending UI, and actual scale plus active UAT measurements. No main/staging
behavior or economy has been switched on.

## Increment 4 — atomic H1 ingress, private pending status, separate-process CI

Owner decision (2027-01-01): keep shared future rows private to preserve
competitive fairness; provide immediate local placement presentation and wait
only where the server must resolve/reveal unknown rows. Existing public
placement preview is retained. The canonical server per-move incremental
resolver remains required at this boundary: do not claim that it was removed
or that the entire turn can finish offline. No engine/rules/economy changes.

The explicit isolated candidate now inserts the verification job **inside**
the final H1 UoW after the applied receipt and before COMMIT. A fault rolls
back receipt, score/snapshot/fence and queue insert together. Identical retry
returns the same immutable receipt and exactly one job. Six ended snapshots
under AWAIT_ADVANCE are valid only when an owned, bound durable job exists;
otherwise the historical integrity rejection remains. No next move/Advance.
Owned board and calendar can distinguish pending from verified completion;
pending result GET returns HTTP 202 + seriesId + verificationState, without
score, XP or confirmed completion. Delayed/rejected return 409. The calendar
never grants resume or a second attempt for such a series. Existing routes
and RUNTIME_PROFILE fences are unchanged until a compatible paired release.

The real PostgreSQL candidate uses the current final geometric ranked epoch.
Its worker runs in a separate process against the test database. CI launches
the worker in a read-only Docker container with --cpus 0.25 and independently
requires effective cgroup v2 cpu.max <=0.25 before starting it. The worker
retains cooperative pacing and finite lease/retry as defense in depth. This
is a cap on the worker process, not a claim that the HTTP process or external
PostgreSQL uses only 25% CPU. A deployed service, narrowly scoped roles and
registered migration are still distinct release gates.

Stage E explicitly runs verification units and the disposable real PG queue
contract; missing/skipped tests fail. Extended/scale required job names are
preserved while the workload now runs the actual candidate HTTP -> durable
queue -> isolated worker -> signed result -> XP/league/badge projections and
sustained certificate-only daily/weekly reads. Levels remain derived from
the existing XP ledger. 25/100 and 500/1000 independent HTTP players use no
cloned seal or fabricated completion. Each new series must replay once on the
worker, zero publication proofs on reads, with exact awards and ranking;
worker CPU/elapsed and HTTP CPU/elapsed are reported separately. Historical
synchronous regression remains in Stage E. These are real CI workload
measurements, not staging host capacity or 100,000-user guarantees. CI
execution and full results must be observed; no PASS from source alone.

Run 53127421787 reached the real isolated worker with the measured cgroup
quota of 0.25 cores; both load jobs failed before the first separate-worker
publication. The Docker arguments omitted the parent fixture's required
PZD_PLAYER_PROGRESSION_ENABLED setting. The deferred publisher deliberately
rejects publication without the atomic XP intent. The remediation propagates
that setting and fails fast if it is missing, with bounded test-only failure
categories. Fresh exact-head CI must confirm the diagnosis; no load PASS or
throughput is inferred from the failed run.
