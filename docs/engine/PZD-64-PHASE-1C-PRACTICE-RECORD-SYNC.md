# PZD-64 Phase 1C — Dynamic Fun Practice Record Sync Remediation

Status: implemented on `feature/PZD-64-gameplay-2` (client + backend), staging only.
Owner decision (2026-12-10): client-only suppression of Practice PB sync is **not**
approved; Dynamic Fun Practice records must synchronize under their own identity.

## Root cause

Staging Practice runs Phase 1B candidate E (`core-001.v2` +
`gen-001.practice-combo.dynamic-fun.v1`). The client queued those bests, but the
backend Practice sync allowlist only accepted `gen-001.v1`, so the **whole batch**
returned `400 MALFORMED_REQUEST`. The client treated 400 as transient (backoff
+ retry on every resume trigger), producing recurring 400s and never syncing.
Secondary client defects: the pending queue was keyed by difficulty (legacy and
Dynamic Fun entries for one difficulty overwrote each other), seeding / remote
matching / Records display were legacy-identity only.

## Identity contract (closed allowlist)

| Identity | Rules | Generator | Accepted |
| --- | --- | --- | --- |
| Legacy Practice | `core-001.v1/v2/v3` | `gen-001.v1` | always |
| Dynamic Fun Practice (E) | `core-001.v2` | `gen-001.practice-combo.dynamic-fun.v1` | staging policy only |
| Candidates B/C/D, tournament identities, anything else | — | — | never |

- Backend policy `practiceRecordIdentityPolicy(env)` is derived from server env
  (`PZD_RUNTIME_PROFILE=staging`, `NODE_ENV` not production). Production and
  unwired handlers default to legacy-only (`LEGACY_PRACTICE_RECORD_POLICY`).
- Records keep their real identity; nothing is relabelled as legacy.
- Storage: existing `player_personal_best` PK already partitions by
  `(source, difficulty, rules_version, generator_version)` — **no migration**,
  max-only upsert unchanged. Practice rows are never a Tournament source.

## Sync response contract (additive)

`POST /v1/profile/me/personal-records/practice/sync` → `200`:

```json
{ "schemaReady": true, "records": [...], "acknowledgements": [...],
  "rejections": [{ "difficulty", "rulesVersion", "generatorVersion",
                   "completionId", "localRevision",
                   "reason": "UNSUPPORTED_RECORD_IDENTITY" }] }
```

- Structurally invalid bodies (bad source, provenance fields, malformed tokens,
  scores, duplicates) still return whole-batch `400` with no partial write.
- Well-formed but unsupported identities are rejected **per record**; valid
  records in the same batch are stored.
- Old clients ignore `rejections` (unacked entry ⇒ `noProgress`, no reschedule
  storm).

## Client queue semantics (`PersonalRecordsRepository`)

- Pending keyed by full identity `difficulty|rules|generator`. Pre-remediation
  difficulty-keyed files are re-keyed on load — existing pending Dynamic Fun
  entries are preserved and synced (no bulk delete).
- Non-allowlisted identities are never queued; PracticeStore keeps the local best.
- Seeding and remote matching are per identity.
- Failure classes:
  - `0`, `5xx` (except 503), `408/409/429`: transient, bounded backoff (4 attempts).
  - `401/403`, `404`, `503`: existing hard-stop outcomes.
  - `400/413/422`: permanent. A multi-record batch is isolated (one record per
    request); the offending record moves to a durable **parked** set.
  - `rejections[]`: matched by identity + `localRevision`, parked.
- Parked entries are never deleted and never retried in a loop. They are
  re-offered only when a higher local best appears or after 24 h
  (`parkedRetryAfter`).
- All writes run under the per-scope lock and the account scope/generation fence.

## Records display

Per difficulty, the Dynamic Fun epoch is shown when it has any record (local,
pending or remote); otherwise legacy. Scores are never compared across
identities. Tournament cards follow the same rule for
`core-001.v3.dynamic-fun.v1` / `gen-001.tournament.dynamic-fun.v1` vs legacy
`core-001.v3` / `gen-001.v1`. Production has no Dynamic Fun rows ⇒ unchanged.

## Badges / XP

Unchanged (owner approval required to change badge semantics). The client
Practice badge gate `BadgeMilestones.supportedPracticeGenerators = {gen-001.v1}`
and backend badge evaluators are untouched; record sync does not grant badges.

## Observability

- Client `LogEvent`s: `syncPracticeRecords_isolate` (httpFailed, status),
  `syncPracticeRecords_rejected` (httpFailed, `errorCode=PRACTICE_RECORD_REJECTED`),
  `syncPracticeRecords_local_only_identity`.
- `PRACTICE_RECORD_REJECTED` added together to backend `SAFE_ERROR_CODES`,
  Inspector `allowed_codes` and client report allowlist (`UatApi._reportErrorCodes`).
- Request ids / redaction unchanged; no score values or identities beyond the
  existing allowlisted fields are logged.

## Gameplay freeze

No change to Dynamic Fun Director E, Color/Direction directors, Tournament
generation/manifest/139-move configuration, Celestial/Crystal Fracture
audio-haptics, special stones or bonus.

## PZD-79 final Practice identity boundary

Final Celestial Practice records are local and partitioned by the exact `core-001.v2.celestial-flow.geometric.candidate.v2` / `gen-001.practice.celestial-flow.geometric.candidate.v2` identity; do not silently send them under historical Dynamic Fun record identities or claim a server-authoritative best. The existing account-scoped Practice badge evidence allowlist accepts this exact pair alongside historical pairs and rejects mixed identities. Wombo v4 verified completion is a separate XP proof, not a Practice record. Preserve account/guest isolation and historic records. This is distinct from the older sync contract described above.
