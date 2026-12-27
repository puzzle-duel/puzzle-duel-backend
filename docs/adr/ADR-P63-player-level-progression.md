# ADR-P63 — Player Level, XP & Prestige Profile Frames

Status: **Accepted (economy + math + storage design)** — 2026-12-06 owner approval
for `progression-001.v1` and Alternative **B** (`player_progression` +
`player_progression_award`, migration **0014** draft). Live migration apply,
historical backfill, runtime award activation (`PZD_PLAYER_PROGRESSION_ENABLED`,
default **OFF**), final artwork, merge, and deploy remain **separate owner gates**.

- **Date:** 2026-12-06
- **Jira:** [PZD-63](https://puzzle-duel-app.atlassian.net/browse/PZD-63)
- **Target release branch:** `version/0.0.5` (feature branches
  `feature/PZD-63-player-progression` on client + backend; no `version/0.0.6`)
- **Supersedes:** earlier proposed Level-100 cap, `+10` cost slope,
  Legendary-at-75, and any `isMaxLevel` / terminal progress UI.

## Context

PZD-61 shipped shared ProfileHero / public preview with a **neutral** photo ring
only. Owner approved an uncapped cosmetic player Level + automatic prestige
**profile photo frame** layer. Level must not affect score, rank, tournament
rights, or PZD-56 badge prestige.

## Decision — binding economy (`progression-001.v1`)

| Rule | Value |
| --- | --- |
| Start | Level 1 at 0 XP |
| Product max level | **None** |
| Award | +100 XP per unique, server-verified, completed official F2-B six-subgame series |
| Non-awards | Practice, login, share, ads, badge grants, partial/retry/client-reported XP |
| Weekly reset / level drop | None under normal conditions |
| Next-level cost | `C(L) = min(100 + 2*(L − 1), 200)` |
| Threshold `1 ≤ L ≤ 51` | `T(L) = 100*(L − 1) + (L − 1)*(L − 2)` |
| Threshold `L ≥ 51` | `T(L) = 7450 + 200*(L − 51)` |
| Arithmetic | Exact integers only; no FP inverse; no unbounded loop |
| Cap semantics | Implementation `SafeInteger` / overflow rejection ≠ product max level |
| UI | No `isMaxLevel`; XP keeps accumulating past 100 / 1000 |

### Exact fixtures (acceptance)

| Level | T(L) XP |
| ---: | ---: |
| 50 | 7252 |
| 51 | 7450 |
| 52 | 7650 |
| 100 | 17250 |
| 250 | 47250 |
| 500 | 97250 |
| 1000 | 197250 |
| 1001 | 197450 |

Tests must cover threshold−1 / exact / threshold+1 for these and other
boundaries (99/100/101, 249/250, 499/500, 999/1000/1001, large values).

### Profile frame presentation supersede (PZD-71, 2026-12-21)

Owner-approved PZD-71 supersedes **only** the Level→frame presentation mapping.
Level/XP economy, awards, storage, and badge prestige stay unchanged. League is permanent (owner 2026-12-27); public/own profile JSON may include an
optional `league` object. Existing `progression.frameTier` remains Level-derived
so old clients stay compatible. New clients present frames from `league.leagueId`.
Hiçlik has no league ornament. Missing schema or missing public consent may omit `league`; there is no product switch.

### Profile frame tiers (automatic; not purchasable)

| Min level | Tier wire |
| ---: | --- |
| 1 | `neutral` |
| 5 | `bronze` |
| 10 | `silver` |
| 20 | `gold` |
| 35 | `platinum` |
| 50 | `diamond` |
| 100 | `legendary` |
| 250 | `mythic` |
| 500 | `immortal` |
| 1000 | `infinity` |

After Level 1000 the **Infinity** frame is retained while Level/XP continue.
New tiers require explicit owner approval. Final frame artwork is **not**
accepted by this ADR — see prototype studio / design doc; production painters
must wait for visual UAT.

## Decision — authority & privacy

- Server is source of truth for XP / level / frame projection.
- Guest Practice remains offline; no public level/frame for guests.
- Guest→verified linking must not invent or double-count XP.
- Public / leaderboard fields are nullable and follow existing
  `publicConsentProjection`, moderation, and block gates (PZD-61).
- Own profile may show XP progress; others see only permitted level/frame.
- PZD-54 account isolation fences apply to any async progression presentation.
- PZD-56 badge medallion artwork remains untouched.

## Decision — storage direction (analysis accepted; apply gated)

Preferred minimum-cost shape (see
`docs/architecture/PZD-63-DB-MINIMUM-COST-ANALYSIS.md` in both repos):

1. One progression projection row per `player_id` (`xp BIGINT`, `rule_version`,
   `revision`) — level/frame derived in pure math, not redundantly persisted as
   authority.
2. Minimal exactly-once award ledger with **global** `PRIMARY KEY (source_type, source_id)`.
   The same canonical official series cannot mint XP twice even if `player_id` or
   `rule_version` changes (account link / identity remap / rule bump). `player_id`
   and `rule_version` are stored columns for audit/recipient, not uniqueness keys.
   Immutable receipt columns (`previous_level`, `awarded_level`, `levels_gained`,
   `awarded_total_xp`, `awarded_revision`, `frame_tier`) feed GET `/results`
   without recomputing from later cumulative XP.
3. Official-series grants require **trusted F2-B publication eligibility**
   (`authorizePublishedSeries` / post-publish trust) — completion row alone is
   insufficient. UUID canonicalization happens before source lock + ledger insert.
   Only `official_series` + fixed `+100` under `progression-001.v1` may mint XP.
   Ledger insert + projection increment remain one transaction.
4. Staging migration **0014** (`0014_player_progression.sql` + verify twin) drafted
   after inventory **0013**. Includes `player_progression_live_recovery` for durable
   post-commit crash recovery (distinct from historical backfill). **Do not apply live**
   without owner apply/verify gate.
5. Historical backfill is a separate plan/apply/verify gate. Live recovery is a
   bounded staging-runtime drain with backoff. XP failures never fail committed
   F2-B publication. Canonical award wire includes `granted`, `revision`,
   `awardedLevel`, `awardedTotalXP`, and source identity — pending/duplicate omit
   the field.

## Consequences

- Client + backend share identical pure math modules and fixtures.
- Runtime award hook, API field activation, and production frame painters ship
  only after their respective owner gates.
- Layout must remain stable for 4+ digit level labels on profile and leaderboard.
- Log Gönder / Crash Test / Inspector contracts must not regress.

## References

- Jira PZD-63 binding addendum (2026-12-06)
- `docs/design/PLAYER_LEVEL_FRAME_PROTOTYPES.md`
- `docs/design/PROFILE_PRESTIGE_PREVIEW_DESIGN_RULE.md` (Phase 1 neutral ring)
- `docs/design/BADGE_EVOLUTION_DESIGN_RULE.md` (do not conflate)
