# PZD-63 — DB minimum-cost analysis (no live writes)

**Status:** **Alternative B selected** (2026-12-06). Storage design accepted with
ADR-P63. Live apply/backfill/runtime activation remain **not authorized**.  
**Baseline:** backend `origin/version/0.0.5` @ `17d8e76c307f77d14e1efbce2b212e4a88708118`  
**Latest staging migration inventory:** `0013_provider_photo_url` (+ verify). Candidate next number: **0014**.  
**Date:** 2026-12-06

## Authoritative XP source

Only F2-B committed official six-subgame series completions are eligible:

- Table: `tournament_daily_series_completion` (PK `series_id` UUID)
- Unique `(player_id, original_utc_date)` already prevents same-day double series
- Trusted provenance seal + six verified subgame rows exist in F2-B publication
- Badge post-commit hook (`onTournamentSeriesCompleted`) is **not** sufficient alone
  for XP crash/retry recovery — XP needs its own exactly-once ledger or in-txn grant

Non-sources (binding): Practice, login, share, ads, badge awards, incomplete series,
client-reported events, token refresh.

## Alternatives compared

### A — Aggregate on read from completion history

| Aspect | Assessment |
| --- | --- |
| Storage | No new XP projection; count completions × 100 |
| Read cost | Per profile / 50-row leaderboard page → aggregate or join; risk of p95 growth and N+1 |
| Exactly-once | Relies on completion uniqueness; still need rule_version / eligibility filters |
| Backfill | Trivial (recompute) |
| Verdict | Rejected for hot public/leaderboard paths unless measured EXPLAIN proves cheap at 100k–1m players |

### B — One progression row / player + minimal award ledger (**selected**)

| Table | Role |
| --- | --- |
| `player_progression` | `player_id` PK TEXT, `xp BIGINT CHECK (xp >= 0)`, `rule_version TEXT`, `revision BIGINT`, timestamps |
| `player_progression_award` | **Global** PK `(source_type, source_id)`; immutable receipt columns (`previous_level`, `awarded_level`, `levels_gained`, `awarded_total_xp`, `awarded_revision`, `frame_tier`) + `player_id`/`rule_version` audit |
| `player_progression_live_recovery` | Durable live crash/failure queue (UUID PK `series_id`); distinct from historical backfill |

**Global source uniqueness:** the same canonical official series cannot mint XP twice even if `player_id` remaps (account link) or `rule_version` changes. Official grants require trusted F2-B publication eligibility (`authorizePublishedSeries` / post-publish trust) — completion row alone is insufficient.
A future `progression-002` rule change must not mint a second +100 for the same
`series_id`; reconciliation and backfill remain idempotent on source identity.

**Immutable receipt cost (minimum persistence for P1-02):** level/XP/revision columns as BIGINT with SafeInteger CHECKs (`<= 9007199254740991`) + `frame_tier` TEXT (~48–64 B/row vs INT4). Avoids history scan / cumulative recompute on GET /results.

**Live recovery outbox cost:** one UUID row per in-flight unfinished award (`player_progression_live_recovery`). Steady-state near-zero when drain keeps up; bounded by recent crash/failure volume, not historical completion count. Activation fence (`PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS`) prevents outbox/reconcile from becoming unpaid historical backfill.

| Aspect | Assessment |
| --- | --- |
| Writes | One ledger insert + one projection upsert per **new** eligible series; duplicates no-op |
| Reads | O(1) projection join on public/leaderboard enrichment; level/frame derived in pure math; results award wire reads immutable receipt |
| Crash recovery | Enqueue live recovery on F2-B commit + bounded runtime drain with backoff; historical backfill remains separate owner-gated helper |
| Ranking txn | Must not couple XP to competitive score publication |
| Infra | No Redis/CDN/new paid service / microservice; tick embeds in existing staging runtime |

### C — Persist level/frame columns as authority

Rejected: invites drift vs math; rule_version upgrades become painful. Persist XP only;
derive level/frame.

## Storage estimates (estimates ≠ measured)

Assumptions: 1M players with a progression row; awards ≈ completed series count.

| Item | Bytes (approx) | Note |
| --- | --- | --- |
| XP BIGINT | 8 | Raw value only |
| 1M × 8 | **7.63 MiB** | Excludes PK, alignment, indexes, WAL |
| Projection row overhead | ~100–200 B/row rough | TEXT PK + rule_version + revision + toast |
| Award row | ~80–120 B + indexes | UUID source_id + TEXT player_id |
| 1M players × 100 series | ~8–12 GiB awards rough | Dominates long-term; retention policy owner gate |

**Measured EXPLAIN ANALYZE / BUFFERS on staging:** NOT_RUN (no live analysis queries
executed in this task; no SSH).

## Exactly-once + reconciliation

1. Prefer atomic `INSERT award … ON CONFLICT DO NOTHING` + conditional XP increment
   in one transaction with advisory lock per player (same pattern as badge awards).
2. Hook after trusted F2-B commit **or** inside publication only if rollback semantics
   remain gameplay-safe — default recommendation: post-commit + reconcile, matching
   badge loyalty, **plus** durable award ledger (stronger than badge hook alone).
3. Reconcile job: scan completions missing awards in bounded batches; idempotent.
4. Historical backfill: separate owner plan/apply/verify; no competitive advantage;
   preserve scores/badges/consent/0012/0013.

## Privacy / API

- Additive nullable `level`, `frameTier` (names TBD) on public projection only when
  consent/moderation/block gates pass.
- Own XP detail never leaked on others’ profiles or hidden leaderboard rows.
- Old clients ignore unknown fields; missing data → neutral ring (no invented level).

## Gates remaining

| Gate | State |
| --- | --- |
| Economy / math | **Owner approved** 2026-12-06 |
| Storage plan / migration apply | Design accepted; live apply gated |
| Historical backfill | Plan documented; live run gated |
| Runtime award activation | Code present; flag default OFF |
| Final artwork | Pending (prototypes only) |
| Merge / deploy | Pending |

## Draft SQL location

`migrations/staging/0014_player_progression.sql` + `0014_player_progression.verify.sql`.
Live apply steps: `docs/staging/PZD-63-MIGRATION-AND-BACKFILL.md` (**NOT TO RUN** until owner gate).
