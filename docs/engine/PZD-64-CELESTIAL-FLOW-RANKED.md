# PZD-64 — Ranked Celestial Flow Phase 1E foundation (2026-12-12)

Status: isolated pure row-plan groundwork, no ranked activation, no deployment. Canonical owner decisions and detailed analysis: [client Celestial Flow analysis](https://github.com/puzzle-duel/puzzle-duel-client/blob/feature/PZD-64-celestial-flow/docs/engine/PZD-64-CELESTIAL-FLOW.md). Owner accepted Practice iPhone UAT and requests ranked deterministic row supply plus varied Practice starts.

## Fairness and resource contract
- Generate a single immutable ordered row plan per pinned manifest subgame, not per player. Same initial board and visible four-row queue for all players; cursor advances only for accepted independent match groups, including recursively earned seam matches. No adaptive or player-specific row draws.
- Proposed new difficulty/budgets: 7x7 easy/21, 6x6 medium/18, 5x5 hard/15, E1-E3/M1-M2/H1 preserved. Existing manifests stay on their original rules. Current Practice safety bound 64 accepted row entries/turn, 128 clear waves; plan capacities 1348/1156/964 including four terminal preview rows. These are conservative bounds, not balance simulation results. Validate safety rejection policy before ranked publication.
- Server-only domain-separated row seed; pin plan and digest once. Expose only next four rows and authoritative consumed-row/clear/shift traces; no secret seed or future-plan disclosure. If local prediction requires unrevealed rows, defer to server. Old manifest IDs, state and records unchanged.
- Required later: new server-authoritative v3 recursive transition, immutable manifest binding, full-envelope hashing/cursor and replay, authoritative snapshot and journal recovery, PG/HTTP tests, client capability and trace integration, record epoch, simulation across 10k+ seeds/profile, physical UAT and Log Gönder/Inspector. No deployment from this feature branch.

## Development ledger
- a80bd16: pure TypeScript row-plan generator, existing PCG32, SHA256 domain separation, immutable bounded rows and preview.
- ae686a2: full-plan digest fixtures shared with Dart (independent Python reference) for seed 42, three board sizes; cursor and immutability tests. CI not yet verified. No live ranked code changed. Server runbook checked; no direct SSH or migration.
