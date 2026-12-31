# PZD-71 — Adaptive League Engine

Jira: https://puzzle-duel-app.atlassian.net/browse/PZD-71  
Release base: `version/0.0.9` (`1251e4f`).  
Owner 2026-12-27: **permanent league; no environment feature switch.** The runtime ignores any historical setting. Authorized staging CD no longer rewrites that environment key.  
Migration `0018_adaptive_league_engine` is applied on staging and must not be modified or re-run.

## Activation readiness

0018 creates schema only. First policy/season bootstrap is a separate owner-gated
GitHub Actions workflow `.github/workflows/staging-league-activation.yml`.
The helper lives at `src/staging/league-activation.mts` so staging CD packages it.
Modes: `preflight` (read-only), `bootstrap` (idempotent Iron/Bronze/Silver policy
and empty current-week season), `reconcile` (current-week verified F2-B scores
only). Bootstrap inserts no players. Everyone starts Iron on first verified
series. Past weeks are not settled and receive no retroactive promotion.

Weekly settlement is wired after trusted F2-C FINAL. The staging loop uses the
PostgreSQL clock, keeps Monday 00:00 UTC close plus one-hour grace, drains the
projection outbox whenever the league schema is ready, and retries delayed OPEN weeks
after each week's own cutoff. League GET does not write or drain the outbox.

PZD-79 calendar rollover: after Monday 01:00 UTC, the current season opens
regardless of active player count or whether the preceding week can reach trusted
FINAL. Normal timely settlement still computes movements. If it cannot settle,
the lifecycle transaction creates the current season from the latest prior pinned
policy and memberships (tiers and inactivity streak unchanged); it never copies
weekly scores, deletes history, invents a FINAL, or applies untrusted movements.
Verified scores are projected for their own UTC week. A later trusted FINAL still
records historical results but cannot advertise promotions/demotions or award a
movement-derived badge for already pinned next-week membership. Empty score rows
have no provisional promotion/relegation zone. Rollover is idempotent and runs
at process startup and on the periodic tick; no manual weekly reset is needed.

League GET routes `/v1/tournament/league/standings`, `/today` and `/summit` are
account-scoped, verified-only, bounded to 20 rows, and never replay gameplay or
call F2-C global ranking. Score projection writes only after trusted F2-B proof.
Tamper fails closed. Leaderboard V2 uses only standings and summit; `/today` and
legacy daily/category leaderboard APIs remain for old clients.

Zirve (`GET /v1/tournament/league/summit`) returns the single highest populated
active tier. The client cannot pass a league/tier selector. Pagination uses an
opaque cursor bound to season, summit tier and revision. The read does not drain
the projection outbox and does not mutate membership.

See the client copy `docs/features/PZD-71-adaptive-league-engine.md` for lottery,
Hiçlik capacity, and delayed-FINAL membership freeze decisions.
