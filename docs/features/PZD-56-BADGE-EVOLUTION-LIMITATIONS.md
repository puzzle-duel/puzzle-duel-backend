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
- Supported practice `rulesVersion` / `generatorVersion` match personal-records allowlists.
