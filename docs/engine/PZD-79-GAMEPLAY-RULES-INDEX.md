# Gameplay rule documentation index — 2026-12-27

> **PZD-79 — final owner-approved rules, 2026-12-27.** [Current canonical contract](../../docs/features/PZD-79-shared-geometric-resolver.md). All new Practice, Tournament and Wombo sessions use the V2 pattern-first geometric matcher: horizontal/vertical runs ≥3, square, L, T, S/Z, U, plus and monotone staircase (rotations/reflections). Valid subpatterns may clear inside irregular groups; arbitrary connected 4+ never qualifies by size alone. Every cell is playable: zero fixed obstacles in generators and authoritative state, not a visual mask. Match by Shape; unique simultaneous clear, existing directional shift, FIFO row entry and rescan. Preserve existing board sizes, initial stone counts, scoring and moves; Wombo alone has group-size and wave-based move bonuses. Fairness and public replay parity are verified for the integrated source; staging activation, device UAT and diagnostics are separate gates. No new product flag or legacy fallback for new sessions. Historical contracts, data and evidence below are version-specific, not current defaults.

Canonical: [PZD-79 final shared geometric resolver](../features/PZD-79-shared-geometric-resolver.md) (mirror in both repositories).

## Audit scope
All Markdown files at the integrated source head were inventoried in the 2026-12-27 refresh (130 client, 114 backend). Current implementation guidance has the final decision; the previous audit table below records versioned historical scope. Historical wire contracts, frozen ADRs and evidence retain original wording and version; their old rule semantics must not be applied to the new resolver. This index is the supersession map, not a declaration that every historical file was rewritten.

| Document | Treatment |
| --- | --- |
| `AGENTS.md` | Current final notice updated |
| `BLUEPRINT.md` | Current final notice updated |
| `README.md` | Current final notice updated |
| `docs/adr/ADR-003-ranked-replay.md` | Historical/reference; preserved |
| `docs/adr/ADR-E01-core-001-v3-natural-terminal.md` | Historical/reference; preserved |
| `docs/architecture/PZD-14-EVIDENCE.md` | Historical/reference; preserved |
| `docs/architecture/PZD-14-GAMEPLAY-PARITY.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/PZD-10-RECONCILIATION.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/PZD-11-CONTRACT.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/dynamic-fun-v1/SPEC.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/v1/README.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/v2/README.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/v3/CATALOGUE-AUDIT.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/v3/FIXTURE-SPEC.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/v3/README.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/v3/canonical-v3-test-vectors.md` | Historical/reference; preserved |
| `docs/contracts/gameplay/v4/README.md` | Historical/reference; preserved |
| `docs/engine/CORE-001-V3-ARCHITECTURE-REVIEW.md` | Historical/reference; preserved |
| `docs/engine/CORE-001-V3-BASELINE-AUDIT.md` | Historical/reference; preserved |
| `docs/engine/CORE-001-V3-IMPLEMENTATION-PLAN.md` | Historical/reference; preserved |
| `docs/engine/CORE-001-V3-TOURNAMENT-INTEGRATION.md` | Historical/reference; preserved |
| `docs/engine/PZD-39-STAGE-C-VERIFICATION.md` | Historical/reference; preserved |
| `docs/engine/PZD-39-STAGE-D-PARITY-VERIFICATION.md` | Historical/reference; preserved |
| `docs/engine/PZD-39-STAGE-D-V3-03-DERIVATION.md` | Historical/reference; preserved |
| `docs/engine/PZD-39-STAGE-E-ADR-DECISION-MATRIX.md` | Historical/reference; preserved |
| `docs/engine/PZD-39-STAGE-E-TOURNAMENT-INTEGRATION.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-BALANCE-CHARTS-100.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-BALANCE-REPORT-100.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-BALANCE-REPORT-COE-HARDFIX-100.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-BALANCE-REPORT-COE-ORDER-80.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-CELESTIAL-FLOW-RANKED.md` | Current final notice updated |
| `docs/engine/PZD-64-GEN-V2-SIM-REPORT.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-HOLDOUT-COE-1000.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-HOLDOUT-RAW-1000.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-RECOMMENDATION.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-SHORTLIST-80.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-TUNE-RAW-80.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-PHASE-1C-PRACTICE-RECORD-SYNC.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-PHASE-A-BACKEND-NOTES.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-SCORE-EPOCH-AND-REGISTRY.md` | Current final notice updated |
| `docs/features/F01-ranked-api.md` | Current final notice updated |
| `docs/features/PZD-79-shared-geometric-resolver.md` | Canonical final normative contract + historical appendix |
| `docs/product/TOURNAMENT-V1-BLUEPRINT-PROPOSAL.md` | Current final notice updated |

## Cross-repo release gates
- No feature flags or silent fallback. New pinned contracts and same scan/clear/shift/supply/row behavior in all three modes.
- Final comparison: 10k seeds per difficulty, both policies, 120k games, zero unsafe/missing; owner accepted existing economy; public Dart/TS receipt parity passed. Staging activation, final CI and owner UAT remain separate.
- Verify all approved UI/tutorial, scoring, offline XP, diagnostics and physical UAT before release. No staging DB reset/deploy in this checkpoint.

## Additional architecture/security audit
- `docs/adr/ADR-T01-tournament-ranked-session.md` — reviewed; historical/auth/security/product contract retained.
- `docs/adr/ADR-T02-tournament-core-protocol-security.md` — reviewed; historical/auth/security/product contract retained.
- `docs/architecture/PZD-38-TOURNAMENT-CORE-PROTOCOL-SECURITY-CONTRACT.md` — reviewed; historical/auth/security/product contract retained.
- `docs/architecture/TOURNAMENT-V1-IMPLEMENTATION-READY-ARCHITECTURE.md` — reviewed; historical/auth/security/product contract retained.
- `docs/features/PZD-55-weekly-tournament-hub.md` — reviewed; historical/auth/security/product contract retained.
- `docs/tournament/PZD-40-RANKED-HTTP-FEATURE-GATE.md` — reviewed; historical/auth/security/product contract retained.
- `docs/tournament/PZD-42-UAT.md` — reviewed; historical/auth/security/product contract retained.

## 2026-12-27 final synchronization

All versioned Markdown files were inspected (client 130 including ledger; backend 114). The following current guidance files were synchronized; frozen historical fixture contracts and original evidence were deliberately preserved. Changes to existing historical notices only clarify supersession. No runtime/score changes in this documentation refresh.

- `AGENTS.md`
- `BLUEPRINT.md`
- `README.md`
- `docs/engine/PZD-64-CELESTIAL-FLOW-RANKED.md`
- `docs/engine/PZD-64-PHASE-1C-PRACTICE-RECORD-SYNC.md`
- `docs/engine/PZD-64-SCORE-EPOCH-AND-REGISTRY.md`
- `docs/features/F01-ranked-api.md`
- `docs/features/PZD-56-BADGE-EVOLUTION-LIMITATIONS.md`
- `docs/features/PZD-79-shared-geometric-resolver.md`
- `docs/process/PZD-16-QUALITY-GATES.md`
- `docs/product/TOURNAMENT-V1-BLUEPRINT-PROPOSAL.md`
- `docs/staging/PZD-66-VERIFIED-LEADERBOARD-DESIGN.md`
- `docs/staging/PZD-77-SCOPE-AWARE-CI.md`
- `docs/staging/REUSABLE-MIGRATIONS.md`
- `docs/staging/SERVER-CONFIG.md`
- `docs/testing/QUALITY-GATES.md`
- `docs/tournament/PZD-42-UAT.md`
