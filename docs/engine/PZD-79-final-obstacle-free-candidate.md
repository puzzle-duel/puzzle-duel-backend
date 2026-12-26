# PZD-79 — Final pattern-first, obstacle-free candidate

Owner decision (2026-12-27): new sessions in all three modes have no fixed obstacle cells. The generator samples occupied cells directly from the playable board. Board sizes, initial occupied counts, move limits, score and bonus economics, directional shifts and FIFO spawn rows are preserved. No product feature switch is introduced.

Candidate engine contracts:
- Ranked: `core-001.v3.celestial-flow.geometric.candidate.v2` offline envelope, V2 pattern scan used in generation, probes, refill, placement and seams. A blocked board is rejected and old snapshots cannot be serialized/replayed as the new contract. No live ranked manifest or registry changes.
- Wombo: `core-001.wombo.v4` / `gen-001.wombo.v4`, `chain-0-42`, 42 stones on 8x8, three offers, 18 initial moves, same Wombo score and bonus economy. Final scan is used in generation, core, seams, and pure replay. v3 remains separately reproducible.
- Dart Practice candidate: new obstacle-free supply and Celestial identities; no server-authoritative rank or XP fabricated.

Local Node 24 tests: 4 final engine tests, 6 previous ranked experiment tests, 6 geometry tests (65,536 masks and 4,000 multi-shape boards), 3 historical Wombo tests, 1 new Wombo fixture test PASS. Final Wombo synthetic fixture seed 7 completed (24 moves, 18 waves, 21 rows, +6 moves); seed 42 greedy 10-move prefix (22 waves, 26 rows, +3). Identical Dart/TS fixture SHA256 `ca93514c2c6386e56fcca2c19929e24181471a51677db50b0fb01310b0926ef4`; Dart execution remains pending.

Ranked full-generator smoke: 2 equal seeds per difficulty, random/greedy, 12 paired rows / 24 games, data integrity PASS, 0 missing, 0 unsafe/generation failures. Full 10,000 seed IDs per difficulty, both policies and old/new rules: 30 shards, 60,000 paired rows, 120,000 games, separate final workflow and artifact epoch. A same-start blocked historical board is not valid in the zero-obstacle epoch; compare identical seeds and private row plans rather than silently stripping historical obstacles. Full statistical evidence and owner acceptance remain pending.

NOT_RUN: Dart and Flutter CI, official Node26 typecheck, complete ranked simulation, live client/backend dispatch and receipt/XP integration, tutorial re-pin and physical UAT. No merge, deploy, DB reset, migration, Firebase distribution or Log Gönder/Inspector claim.
