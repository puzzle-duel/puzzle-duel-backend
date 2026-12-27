# PZD-79 — Final pattern-first, obstacle-free candidate

Owner decision (2026-12-27): new sessions in all three modes have no fixed obstacle cells. The generator samples occupied cells directly from the playable board. Board sizes, initial occupied counts, move limits, score and bonus economics, directional shifts and FIFO spawn rows are preserved. No product feature switch is introduced.

Candidate engine contracts:
- Ranked: `core-001.v3.celestial-flow.geometric.candidate.v2` offline envelope, V2 pattern scan used in generation, probes, refill, placement and seams. A blocked board is rejected and old snapshots cannot be serialized/replayed as the new contract. No live ranked manifest or registry changes.
- Wombo: `core-001.wombo.v4` / `gen-001.wombo.v4`, `chain-0-42`, 42 stones on 8x8, three offers, 18 initial moves, same Wombo score and bonus economy. Final scan is used in generation, core, seams, and pure replay. v3 remains separately reproducible.
- Dart Practice candidate: new obstacle-free supply and Celestial identities; no server-authoritative rank or XP fabricated.

Local Node 24 tests: 4 final engine tests, 6 previous ranked experiment tests, 6 geometry tests (65,536 masks and 4,000 multi-shape boards), 3 historical Wombo tests, 1 new Wombo fixture test PASS. Final Wombo synthetic fixture seed 7 completed (24 moves, 18 waves, 21 rows, +6 moves); seed 42 greedy 10-move prefix (22 waves, 26 rows, +3). Identical Dart/TS fixture SHA256 `ca93514c2c6386e56fcca2c19929e24181471a51677db50b0fb01310b0926ef4`; Dart execution remains pending.

Ranked full-generator smoke: 2 equal seeds per difficulty, random/greedy, 12 paired rows / 24 games, data integrity PASS, 0 missing, 0 unsafe/generation failures. Full 10,000 seed IDs per difficulty, both policies and old/new rules: 30 shards, 60,000 paired rows, 120,000 games, separate final workflow and artifact epoch. A same-start blocked historical board is not valid in the zero-obstacle epoch; compare identical seeds and private row plans rather than silently stripping historical obstacles. Full statistical evidence and owner acceptance remain pending.

NOT_RUN: Dart and Flutter CI, official Node26 typecheck, complete ranked simulation, live client/backend dispatch and receipt/XP integration, tutorial re-pin and physical UAT. No merge, deploy, DB reset, migration, Firebase distribution or Log Gönder/Inspector claim.

## 2026-12-27 — Owner fairness approval and ranked integration
Owner approved retaining current tournament economy after 120,000-game paired simulation (zero missing/unsafe, integrity PASS; strategic mean scores +51.2%, +26.3%, +17.0% Easy/Medium/Hard). This is the fairness decision, not a release/UAT approval.
- Promote the fenced final ranked tuple to `core-001.v3.celestial-flow.geometric.v2` / `gen-001.tournament.celestial-flow.geometric.v2`; separate exact balance and presentation identities. Bind generation, public board, move proof, authoritative replay, publication/ranking and six immutable manifests per week. No new feature switch: use existing ranked epoch pin and prepare a homogeneous unpinned week; never rewrite a pinned legacy week.
- Wombo v4 exact replay and duplicate-payload fence (migration 0020, not applied); historical proofs retain exact version routing. Final Practice badge identity accepted independently of historic pair; no score/XP or move budget changes.
- Local authoritative receipt fixture has 54 applied moves across the three tournament sizes. Cross-runtime Dart receipt execution, Node26 typecheck, PG migration/concurrency, staging activation, physical Log Gönder/Inspector and UAT require separate verification. Existing full-scale load gate had a strict leaderboard oracle mismatch (956/1000); not waived. No merge, deploy, migration apply, reset or distribution.
