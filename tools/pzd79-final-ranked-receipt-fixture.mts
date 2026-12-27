// Synthetic plans only; actual promoted engine, public wire and replay hashes.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  bindFinalCelestialRankedEngine, CELESTIAL_RANKED_BALANCE,
  celestialRankedStateToJson, celestialRankedStateHash,
  FINAL_CELESTIAL_RANKED_RULES,
} from '../src/engine/dynamic-fun/celestial-ranked.mts';
import { generatePrivateCelestialRowPlan, privateCelestialPlanDigest } from '../src/engine/dynamic-fun/celestial-row-plan.mts';
import { applyFinalGeometricProbeMove } from '../src/engine/core001v3/resolution.mts';
import { type Move } from '../src/engine/core001v3/index.mts';
import { replayRanked } from '../src/tournament/ruleset/ranked-ruleset.mts';

export function buildFinalRankedReceiptFixture() {
  const cases = [];
  for (const difficulty of ['easy', 'medium', 'hard'] as const) {
    const balance = CELESTIAL_RANKED_BALANCE[difficulty];
    const plan = generatePrivateCelestialRowPlan(
      createHash('sha256').update('pzd79-final-fixture-only').digest(),
      'pzd79-final-fixture-' + difficulty, 1, balance.boardSize, balance.moveLimit,
    );
    const engine = bindFinalCelestialRankedEngine(plan, privateCelestialPlanDigest(plan), difficulty);
    let state = engine.start(42);
    const initial = engine.publicSnapshot(state);
    const initialPrivate = celestialRankedStateToJson(state);
    const inputs: Move[] = [];
    const moves = [];
    while (state.board.status === 'in_progress') {
      let best: Move | undefined;
      let score = -1;
      for (const offerIndex of [0, 1, 2] as const) {
        for (let row = 0; row < state.board.boardSize; row++) {
          for (let column = 0; column < state.board.boardSize; column++) {
            const move = { offerIndex, tap: { row, column } };
            const probe = applyFinalGeometricProbeMove(state.board, move);
            if (probe.kind === 'applied' && probe.scoreDelta > score) {
              best = move;
              score = probe.scoreDelta;
            }
          }
        }
      }
      if (!best) throw new Error('fixture_no_move');
      const move = best;
      const before = engine.publicSnapshot(state);
      const outcome = engine.apply(engine.restore(celestialRankedStateToJson(state)), move);
      if (outcome.result.kind !== 'applied') throw new Error('fixture_move_rejected');
      state = outcome.state;
      const after = engine.publicSnapshot(state);
      inputs.push(move);
      moves.push({
        move: { offerIndex: move.offerIndex, tap: [move.tap.row, move.tap.column] },
        receipt: {
          version: 'celestial-flow.presentation.geometric.v2',
          beforeHash: before.stateHash, afterHash: after.stateHash,
          placement: { offerIndex: move.offerIndex, tap: [move.tap.row, move.tap.column],
            landing: [outcome.result.landing.row, outcome.result.landing.column] },
          comboCount: outcome.comboCount, scoreDelta: outcome.result.scoreDelta,
          events: outcome.events, snapshot: after,
        },
      });
    }
    const replay = replayRanked(FINAL_CELESTIAL_RANKED_RULES, initialPrivate, inputs, engine);
    if (!replay.ok || replay.stateHash !== celestialRankedStateHash(state)) throw new Error('fixture_replay_drift');
    cases.push({ difficulty, initial, moves });
  }
  return { version: 'pzd79.final.ranked-receipts.v2', cases };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(buildFinalRankedReceiptFixture()));
}
