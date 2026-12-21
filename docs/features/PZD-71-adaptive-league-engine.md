# PZD-71 — Adaptive League Engine

Jira: https://puzzle-duel-app.atlassian.net/browse/PZD-71  
Base for this feature branch: `version/0.0.8` (`5e20773`).  
Flag: `PZD_ADAPTIVE_LEAGUE_ENABLED` default OFF.  
Migration `0018_adaptive_league_engine` is additive and owner-apply gated.

League GET routes `/v1/tournament/league/standings`, `/today` and `/summit` are
account-scoped, verified-only, bounded to 20 rows, and never replay gameplay or
call F2-C global ranking. Score projection writes only after trusted F2-B proof.
Tamper fails closed.

Zirve (`GET /v1/tournament/league/summit`) returns the single highest populated
active tier. The client cannot pass a league/tier selector. Pagination uses an
opaque cursor bound to season, summit tier and revision. The read does not drain
the projection outbox and does not mutate membership.

See the client copy `docs/features/PZD-71-adaptive-league-engine.md` for lottery,
Hiçlik capacity, and delayed-FINAL membership freeze decisions.
