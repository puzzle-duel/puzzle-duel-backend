# Gameplay rule documentation index — 2026-12-26

Owner decision (2026-12-26): new Tournament, Practice and Wombo sessions must use the same geometric pattern catalog: straight horizontal/vertical runs of at least 3; scalable filled squares, L, T, S/Z, U and plus, including rotation and reflection. No arbitrary 4+ component, isolated diagonal triple or corner triple. Match by Shape; clear unique cells, then existing directional shift and rescan. Wombo alone gets group-size and extra-move bonuses (8×8); existing Celestial spawn rows remain. Ranked retains its current score/turn economy and cannot activate until paired 10,000+ seeds per difficulty, replay parity and owner fairness approval. This is the approved target, not proof of live activation; existing versioned contracts and historical evidence must remain immutable.

Canonical: https://github.com/puzzle-duel/puzzle-duel-client/blob/feature/pzd-79-shared-pattern-resolver/docs/features/PZD-79-shared-geometric-resolver.md

## Audit scope
Each file below was read from the feature branch base; current implementation guidance marked with the new decision where relevant. Historical wire contracts, frozen ADRs and evidence retain original wording and version; their old rule semantics must not be applied to the new resolver. This index is the supersession map, not a declaration that every historical file was rewritten.

| Document | Treatment |
| --- | --- |
| `AGENTS.md` | Current target notice added |
| `BLUEPRINT.md` | Current target notice added |
| `README.md` | Current target notice added |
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
| `docs/engine/PZD-64-CELESTIAL-FLOW-RANKED.md` | Current target notice added |
| `docs/engine/PZD-64-GEN-V2-SIM-REPORT.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-HOLDOUT-COE-1000.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-HOLDOUT-RAW-1000.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-RECOMMENDATION.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-SHORTLIST-80.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-OCCUPANCY-TUNE-RAW-80.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-PHASE-1C-PRACTICE-RECORD-SYNC.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-PHASE-A-BACKEND-NOTES.md` | Historical/reference; preserved |
| `docs/engine/PZD-64-SCORE-EPOCH-AND-REGISTRY.md` | Current target notice added |
| `docs/features/F01-ranked-api.md` | Current target notice added |
| `docs/features/PZD-79-shared-geometric-resolver.md` | Canonical candidate spec updated |
| `docs/product/TOURNAMENT-V1-BLUEPRINT-PROPOSAL.md` | Current target notice added |

## Cross-repo release gates
- No feature flags or silent fallback. New pinned contracts and same scan/clear/shift/supply/row behavior in all three modes.
- Full 10k per difficulty, common-start vs full-generator cohorts, exact deterministic Dart/TS replay parity, and owner acceptance before ranked activation.
- Verify all approved UI/tutorial, scoring, offline XP, diagnostics and physical UAT before release. No staging DB reset/deploy in this checkpoint.

## Additional architecture/security audit
- `docs/adr/ADR-T01-tournament-ranked-session.md` — reviewed; historical/auth/security/product contract retained.
- `docs/adr/ADR-T02-tournament-core-protocol-security.md` — reviewed; historical/auth/security/product contract retained.
- `docs/architecture/PZD-38-TOURNAMENT-CORE-PROTOCOL-SECURITY-CONTRACT.md` — reviewed; historical/auth/security/product contract retained.
- `docs/architecture/TOURNAMENT-V1-IMPLEMENTATION-READY-ARCHITECTURE.md` — reviewed; historical/auth/security/product contract retained.
- `docs/features/PZD-55-weekly-tournament-hub.md` — reviewed; historical/auth/security/product contract retained.
- `docs/tournament/PZD-40-RANKED-HTTP-FEATURE-GATE.md` — reviewed; historical/auth/security/product contract retained.
- `docs/tournament/PZD-42-UAT.md` — reviewed; historical/auth/security/product contract retained.
