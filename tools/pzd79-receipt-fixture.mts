// Test-only public receipts from the real geometric candidate. No live registry,
// persistence or private supply is exposed. All row-plan keys are synthetic.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  bindGeometricRankedExperiment, CELESTIAL_RANKED_BALANCE,
  CELESTIAL_RANKED_BALANCE_VERSION, GEOMETRIC_RANKED_EXPERIMENT,
  type CelestialRankedState,
} from '../src/engine/dynamic-fun/celestial-ranked.mts';
import {
  generatePrivateCelestialRowPlan, privateCelestialPlanDigest,
  privateCelestialPreviewAt, type PrivateCelestialRowPlan,
} from '../src/engine/dynamic-fun/celestial-row-plan.mts';
import {
  canonicalJsonV3, sha256HexOfUtf8, stateToJson, type Move,
} from '../src/engine/core001v3/index.mts';
import { applyGeometricProbeMove } from '../src/engine/core001v3/resolution.mts';

const key = createHash('sha256').update('pzd79-receipt-fixture-synthetic').digest();
const generator = 'gen-001.tournament.celestial-flow.geometric.candidate.v1';
const presentation = 'celestial-flow.presentation.geometric.candidate.v1';

function snapshot(state: CelestialRankedState, plan: PrivateCelestialRowPlan) {
  if (state.experiment !== GEOMETRIC_RANKED_EXPERIMENT ||
      state.planDigest !== privateCelestialPlanDigest(plan)) {
    throw new Error('candidate_fixture_binding');
  }
  const { futurePieces: _future, ...board } = stateToJson(state.board);
  // Domain-separated TEST checkpoint; never usable as a live manifest hash.
  const stateHash = sha256HexOfUtf8(canonicalJsonV3({
    domain: 'pzd79.synthetic.receipt.v1', candidate: state.experiment,
    board: stateToJson(state.board), cursor: state.cursor,
    planDigest: state.planDigest, supply: state.supply,
  }));
  return {
    contract: GEOMETRIC_RANKED_EXPERIMENT, generatorVersion: generator,
    balanceVersion: CELESTIAL_RANKED_BALANCE_VERSION,
    rowPlanDigest: state.planDigest, cursor: state.cursor,
    preview: privateCelestialPreviewAt(plan, state.cursor), board, stateHash,
  };
}

function choose(state: CelestialRankedState): Move {
  let best: Move | undefined;
  let points = -1;
  const board = state.board;
  for (const offerIndex of [0, 1, 2] as const) {
    for (let row = 0; row < board.boardSize; row++) {
      for (let column = 0; column < board.boardSize; column++) {
        const move = { offerIndex, tap: { row, column } };
        const probe = applyGeometricProbeMove(board, move);
        if (probe.kind === 'applied' && probe.scoreDelta > points) {
          best = move;
          points = probe.scoreDelta;
        }
      }
    }
  }
  if (!best) throw new Error('fixture_no_legal_move');
  return best;
}

export function buildRankedReceiptFixture() {
  const cases = [];
  for (const difficulty of ['easy', 'medium', 'hard'] as const) {
    const balance = CELESTIAL_RANKED_BALANCE[difficulty];
    const plan = generatePrivateCelestialRowPlan(
      key, 'pzd79-fixture-' + difficulty, 1, balance.boardSize, balance.moveLimit,
    );
    const engine = bindGeometricRankedExperiment(plan, privateCelestialPlanDigest(plan), difficulty);
    let state = engine.start(42);
    const initial = snapshot(state, plan);
    const moves = [];
    while (state.board.status === 'in_progress') {
      const move = choose(state);
      const before = snapshot(state, plan);
      const outcome = engine.apply(state, move);
      if (outcome.result.kind !== 'applied') throw new Error('fixture_move_not_applied');
      const after = snapshot(outcome.state, plan);
      moves.push({
        move: { offerIndex: move.offerIndex, tap: [move.tap.row, move.tap.column] },
        receipt: {
          version: presentation, beforeHash: before.stateHash, afterHash: after.stateHash,
          placement: { offerIndex: move.offerIndex, tap: [move.tap.row, move.tap.column],
            landing: [outcome.result.landing.row, outcome.result.landing.column] },
          comboCount: outcome.comboCount, scoreDelta: outcome.result.scoreDelta,
          events: outcome.events, snapshot: after,
        },
      });
      state = outcome.state;
    }
    cases.push({ difficulty, initial, moves });
  }
  return { version: 'pzd79.synthetic.ranked-receipts.v1', cases };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(buildRankedReceiptFixture()));
}
