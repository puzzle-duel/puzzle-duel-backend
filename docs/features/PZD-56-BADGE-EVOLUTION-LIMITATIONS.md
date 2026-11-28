# PZD-56 Badge Evolution — earnability limitations

## Rising Star — NOT EARNABLE yet

There is no finalized league-promotion event source in the production lifecycle.

- Evaluator `evaluateRisingStarPromotion` exists for future wiring only.
- Do **not** invent promotion events from temporary leaderboard positions.
- Client/backend catalogue still lists the badge (locked until awards exist).

## Champion — NOT EARNABLE yet (no league groups)

F2-C weekly FINAL settlement ranks players on weekly category boards, but there is **no weekly league group** product identity.

- Spec requires “first in weekly league group” after authoritative finalization.
- Without league groups, awarding Champion from weekly ALL rank would invent product semantics.
- Evaluator `evaluateChampionFinalized` is ready for a future `groupId` signal; not auto-wired to invent awards.

## Tournament Guru — earnable when manifests exist

Awarded only when the player has authoritative series completions for **every** UTC date in the official week that has a row in `tournament_utc_daily_manifest`.

- Required day count is derived from manifests (not hardcoded `7`).
- Evaluated after F2-B series publication / UoW commit via `onTournamentSeriesCompleted`.
- Catch-up completions count toward Guru; they never invent On-Time.

## Practice sync trust boundary

`POST /v1/profile/me/badges/practice/sync` accepts **completion evidence only**.

- Server derives Loyalty / Practice Master / Unstoppable.
- Client award keys / arbitrary evidence payloads are rejected (`MALFORMED_REQUEST`).
- Client-reported practice completions are **not cryptographically trustworthy**.
