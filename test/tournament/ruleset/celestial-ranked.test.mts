import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freezeState, type Piece, type Move } from '../../../src/engine/core001v3/index.mts';
import {
  generatePrivateCelestialRowPlan, privateCelestialPlanDigest,
  type PrivateCelestialRowPlan,
} from '../../../src/engine/dynamic-fun/celestial-row-plan.mts';
import {
  bindCelestialRankedEngine, celestialRankedStateHash, celestialRankedStateToJson, CELESTIAL_RANKED_BALANCE,
  type CelestialDifficulty,
} from '../../../src/engine/dynamic-fun/celestial-ranked.mts';

const secret = Buffer.alloc(32, 42); // test-only key
const manifestId = 'test-2026-12-12';

test('private row plans are shared, scoped, immutable and contain no key or seed', () => {
  const plan = generatePrivateCelestialRowPlan(secret, manifestId, 1, 7, 21);
  const same = generatePrivateCelestialRowPlan(secret, manifestId, 1, 7, 21);
  assert.equal(privateCelestialPlanDigest(plan), privateCelestialPlanDigest(same));
  assert.notEqual(privateCelestialPlanDigest(plan), privateCelestialPlanDigest(
    generatePrivateCelestialRowPlan(secret, manifestId, 2, 7, 21)));
  assert.notEqual(privateCelestialPlanDigest(plan), privateCelestialPlanDigest(
    generatePrivateCelestialRowPlan(Buffer.alloc(32, 43), manifestId, 1, 7, 21)));
  assert.equal(plan.rows.length, 1348);
  assert.ok(!('seed' in plan) && !('secret' in plan));
  assert.throws(() => generatePrivateCelestialRowPlan(Buffer.alloc(4), manifestId, 1, 7, 21));
  assert.throws(() => bindCelestialRankedEngine(plan, 'bad-digest', 'easy'));
  assert.throws(() => bindCelestialRankedEngine(plan, privateCelestialPlanDigest(plan), 'hard'));
});

for (const difficulty of ['easy', 'medium', 'hard'] as const satisfies readonly CelestialDifficulty[]) {
  test(`ranked ${difficulty}: identical initial state, accepted inputs, replay and public preview`, () => {
    const balance = CELESTIAL_RANKED_BALANCE[difficulty];
    const plan = generatePrivateCelestialRowPlan(secret, manifestId, 1, balance.boardSize, balance.moveLimit);
    const engine = bindCelestialRankedEngine(plan, privateCelestialPlanDigest(plan), difficulty);
    let state = engine.start(42);
    const other = engine.start(42);
    assert.equal(celestialRankedStateHash(state), celestialRankedStateHash(other));
    assert.deepEqual(engine.publicSnapshot(state), engine.publicSnapshot(other));
    assert.equal(state.board.boardSize, balance.boardSize);
    assert.equal(state.board.moveLimit, balance.moveLimit);
    assert.deepEqual(engine.publicSnapshot(state).preview, plan.rows.slice(0, 4));
    assert.ok(!('supply' in engine.publicSnapshot(state)));
    assert.ok(!('rows' in engine.publicSnapshot(state)));
    const moves: Move[] = [];
    for (let turn = 0; turn < 3 && state.board.status === 'in_progress'; turn++) {
      const before = state;
      let accepted = false;
      for (let r = 0; r < balance.boardSize && !accepted; r++) {
        for (let c = 0; c < balance.boardSize && !accepted; c++) {
          const move: Move = { offerIndex: 0, tap: { row: r, column: c } };
          const outcome = engine.apply(before, move);
          if (outcome.result.kind !== 'applied') {
            assert.equal(outcome.state, before);
            assert.equal(outcome.events.length, 0);
            continue;
          }
          assert.equal(outcome.state.cursor - before.cursor, outcome.comboCount);
          assert.equal(outcome.state.board.turnsUsed, before.board.turnsUsed + 1);
          assert.equal(outcome.state.board.score, before.board.score + outcome.result.scoreDelta);
          assert.deepEqual(engine.publicSnapshot(outcome.state).preview,
            plan.rows.slice(outcome.state.cursor, outcome.state.cursor + 4));
          moves.push(move);
          state = outcome.state;
          accepted = true;
        }
      }
      assert.ok(accepted);
    }
    const replay = engine.replay(42, moves);
    assert.equal(replay.stateHash, celestialRankedStateHash(state));
    const pinned = JSON.parse(JSON.stringify(celestialRankedStateToJson(other)));
    const restored = engine.restore(JSON.parse(JSON.stringify(celestialRankedStateToJson(state))));
    assert.equal(celestialRankedStateHash(restored), replay.stateHash);
    assert.equal(engine.replayPinned(pinned, moves).stateHash, replay.stateHash);
    assert.throws(() => engine.restore({ ...pinned, cursor: 1 }, true));
    assert.throws(() => engine.restore({ ...pinned, rowPlanDigest: '0'.repeat(64) }, true));
    assert.throws(() => engine.restore({ ...pinned, supply: { ...pinned.supply, generatedCount: 99 } }, true));
    assert.throws(() => engine.restore({ ...pinned, futureRows: [] }, true));

    assert.deepEqual(engine.publicSnapshot(replay.state), engine.publicSnapshot(state));
    const invalid = engine.apply(state, { offerIndex: 0, tap: { row: -1, column: 0 } });
    assert.equal(invalid.state, state);
    assert.equal(invalid.events.length, 0);
    assert.throws(() => engine.replay(42, [{ offerIndex: 0, tap: { row: -1, column: 0 } }]));
  });
}

test('recursive seam clears reward another row in the same turn', () => {
  const basePlan = generatePrivateCelestialRowPlan(secret, manifestId, 1, 7, 21);
  const circle: Piece = { shape: 'circle', direction: 'down' };
  const diamond: Piece = { shape: 'diamond', direction: 'down' };
  const triangle: Piece = { shape: 'triangle', direction: 'down' };
  // Fixed test-only row, first column joins two circles after the initial clear.
  const plan: PrivateCelestialRowPlan = {
    ...basePlan,
    rows: [[circle, diamond, triangle, circle, diamond, null, null], ...basePlan.rows.slice(1)],
  };
  const engine = bindCelestialRankedEngine(plan, privateCelestialPlanDigest(plan), 'easy');
  const start = engine.start(42);
  const cells: (Piece | null)[][] = Array.from({ length: 7 }, () => Array(7).fill(null));
  cells[0]![0] = circle;
  cells[1]![0] = circle;
  cells[4]![2] = diamond;
  cells[4]![3] = diamond;
  const board = freezeState({
    ...start.board, cells,
    blocked: [{ row: 2, column: 0 }, { row: 5, column: 4 }],
    offers: [{ kind: 'piece', ...diamond }, start.board.offers[1], start.board.offers[2]],
  });
  const fixture = Object.freeze({ ...start, board });
  const move: Move = { offerIndex: 0, tap: { row: 4, column: 4 } };
  const result = engine.apply(fixture, move);
  assert.equal(result.result.kind, 'applied');
  if (result.result.kind !== 'applied') throw new Error('fixture rejected');
  assert.ok(result.comboCount >= 2);
  assert.equal(result.state.cursor, result.comboCount);
  assert.equal(result.state.board.turnsUsed, 1);
  assert.ok(result.result.scoreDelta >= 900);
  assert.equal(result.events[0]?.kind, 'wave');
  assert.equal(result.events[1]?.kind, 'row');
  assert.equal(result.events[2]?.kind, 'wave');
  const rows = result.events.filter(e => e.kind === 'row');
  assert.equal(rows.length, result.comboCount);
  rows.forEach((event, index) => {
    assert.equal(event.rowIndex, index);
    assert.deepEqual(event.entered, plan.rows[index]);
    assert.deepEqual(event.preview, plan.rows.slice(index + 1, index + 5));
  });
  assert.equal(fixture.cursor, 0);
  assert.deepEqual(engine.apply(fixture, move), result);
});