# PZD-56 Badge Evolution — earnability limitations

## Rising Star — earnable after FINAL league promotion

Rising Star is awarded only from an authoritative FINAL league settlement.

- `league_season.state` must be `FINAL` and `settlement_id` must be present.
- `league_season_result` and `league_movement_journal` must both record `promote` with a higher `to_tier_index`.
- Promotion-zone membership, temporary rank, stay, relegation, inactivity, and the first league assignment do not award.
- Promotion event identity is `settlement_id:player_id`. Reprocessing the same finalized promotion is idempotent.
- Weeks with no league season are not reconstructed.

## Champion — earnable after FINAL league-group first place

Champion is awarded only from an authoritative FINAL league group result.

- The participant must be active (`zone` is not `inactive`) and have finalized `competition_rank = 1`.
- Temporary leaderboard order is not used.
- Canonical league ranking shares rank 1 when the top scores tie; each tied active leader receives one Champion award for that week and group.
- Any league tier can award Champion.
- Evidence key remains `champion:week:{weekId}:group:{groupId}`.

League is permanent (owner 2026-12-27); Champion and Rising Star are earnable when the league schema is ready, but awards still require immutable finalized league evidence. A missing schema fails closed.

## Tournament Guru — earnable after official week schedule finalization

Daily manifests are published incrementally on claim. Existing manifest rows alone are **not** the full weekly requirement.

Award only when:

1. The official week calendar (Mon..Sun) schedule is finalized — every Mon..Sun manifest is present, **or** the UTC calendar day is after that week's Sunday; and
2. The player has authoritative series completions for **every** Mon..Sun date of that week.

Catch-up completions count toward Guru; they never invent On-Time.
Evaluated after F2-B series publication / UoW commit via `onTournamentSeriesCompleted`.

## Unstoppable — stable lifetime occurrence indexes

Persisted evidence uses `unstoppable:occurrence:{n}` for `n` in `1..N`, where `N` is the total number of complete non-overlapping seven-day windows across all activity runs.

Window-boundary keys (`unstoppable:window:{start}:{end}`) are legacy and must not be newly granted; display counting prefers occurrence keys so late historical dates cannot inflate awards.

## Practice sync trust boundary

`POST /v1/profile/me/badges/practice/sync` accepts **completion evidence only**.

- Server derives Loyalty / Practice Master / Unstoppable.
- Client award keys / arbitrary evidence payloads are rejected (`MALFORMED_REQUEST`).
- Client-reported practice completions are **not cryptographically trustworthy**.
- Supported practice pairs are legacy `core-001.v1|v2|v3` + `gen-001.v1`, and Celestial Practice `core-001.v2.celestial-flow.candidate.v3` + `gen-001.practice.celestial-flow.candidate.v3`.
- Crossed rules/generator pairs are rejected.

## PZD-79 final Practice identity boundary

Final Celestial Practice records are local and partitioned by the exact `core-001.v2.celestial-flow.geometric.candidate.v2` / `gen-001.practice.celestial-flow.geometric.candidate.v2` identity; do not silently send them under historical Dynamic Fun record identities or claim a server-authoritative best. The existing account-scoped Practice badge evidence allowlist accepts this exact pair alongside historical pairs and rejects mixed identities. Wombo v4 verified completion is a separate XP proof, not a Practice record. Preserve account/guest isolation and historic records. This is distinct from the older sync contract described above.
