# PZD-55 — Weekly Tournament Hub & active-week catch-up

**Status:** In progress  
**Owner-approved product decisions:** 2026-11-28 (binding prompt)

## Product decisions

1. **UTC week** — Monday 00:00 UTC inclusive → next Monday 00:00 UTC exclusive. Server clock authoritative.
2. **Active-week catch-up** — Unclaimed or incomplete past days remain playable regardless of later-day completions. Chronological order is not required.
3. **Daily vs weekly cutoff** — Daily leaderboard cutoff does not block same-week past-manifest claims. Weekly close still blocks new prior-week claims.
4. **Late scoring** — Late completion counts toward weekly leaderboard, does not enter that day's daily board (`rankDaily` requires on-time), and does not grant On-Time badge.
5. **Immutable manifest identity** — Each UTC date keeps its original pinned boards for all players.
6. **Claim/resume** — One ranked attempt per player+date; resume unfinished; no duplicate publication.
7. **Home UI** — 4+3 day selector inside existing Home tournament card (no extra screen/sheet). Guest sees public week without personal progress; verified sees account-scoped state.
8. **Read-only overview** — `GET /v1/tournament/calendar` never creates claims.
9. **Soft idle vs hard cutoff (owner 2026-11-28)** — Soft 300s idle is a play-session liveness signal refreshed on accepted moves/advance and on successful same-session resume / same-device recovery / unanchored reclaim. Soft idle alone must **not** forfeit or permanently block resume of an unfinished series. The series hard cutoff (UTC day/week grace windows from T-07A / R-01) remains the only time-based play terminal. Weekly claim closure (Monday 00:00 UTC) and settlement grace (Monday 01:00 UTC) are unchanged. Tie-break fairness stays T-05A: rank by score only; trusted `received_at` governs eligibility, never display order.

## API

`GET /v1/tournament/calendar` (account-scoped Bearer; no gameplay session secret)

- Guest / unverified: `accountScoped=false`, public availability only (`canStart`/`canResume` false).
- Verified: personal day statuses, series ids when owned, scores when completed.

Diagnostic route class: `tournament_calendar`.

## Regression focus

B02/B03 catch-up claims after later completions; B29 overview does not create claims; existing F2-C late→weekly-only ranking; Log Gönder / personal-records unchanged.
