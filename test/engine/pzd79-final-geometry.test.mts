import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { bindCelestialRankedEngine, bindFinalGeometricRankedExperiment, celestialRankedStateToJson, CELESTIAL_RANKED_BALANCE, FINAL_GEOMETRIC_RANKED_EXPERIMENT } from '../../src/engine/dynamic-fun/celestial-ranked.mts';
import { generatePrivateCelestialRowPlan, privateCelestialPlanDigest } from '../../src/engine/dynamic-fun/celestial-row-plan.mts';
import { hasGeometricMatchV2 } from '../../src/engine/shared/geometric-piece.mts';
import { startFinalWomboCelestial, startSharedWomboCelestial, WOMBO_FINAL_PROFILE, WOMBO_PROFILES, WOMBO_FINAL_RULESET_ID, applySharedWomboCelestialMove } from '../../src/engine/wombo/wombo-engine.mts';

for (const difficulty of ['easy', 'medium', 'hard'] as const) {
  test('final ranked: no obstacles, fixed economy, deterministic, fenced: ' + difficulty, () => {
    const balance = CELESTIAL_RANKED_BALANCE[difficulty];
    const plan = generatePrivateCelestialRowPlan(createHash('sha256').update('pzd79-final-test-only').digest(), 'final-' + difficulty, 1, balance.boardSize, balance.moveLimit);
    const digest = privateCelestialPlanDigest(plan);
    const historical = bindCelestialRankedEngine(plan, digest, difficulty);
    const engine = bindFinalGeometricRankedExperiment(plan, digest, difficulty);
    const initial = engine.start(42);
    const old = historical.start(42);
    assert.deepEqual(initial, engine.start(42));
    assert.equal(initial.experiment, FINAL_GEOMETRIC_RANKED_EXPERIMENT);
    assert.deepEqual(initial.board.blocked, []);
    assert.equal(initial.board.boardSize, balance.boardSize);
    assert.equal(initial.board.moveLimit, balance.moveLimit);
    assert.equal(initial.board.cells.flat().filter(Boolean).length, balance.occupiedCount);
    assert.equal(old.board.blocked.length, balance.obstacleCount);
    assert.equal(hasGeometricMatchV2(initial.board.cells), false);
    assert.throws(() => celestialRankedStateToJson(initial), /geometric_experiment_not_wire_eligible/);
    const flat = initial.board.cells.flat().findIndex(p => p === null);
    const move = { offerIndex: 0 as const, tap: { row: Math.floor(flat / balance.boardSize), column: flat % balance.boardSize } };
    assert.throws(() => historical.apply(initial, move), /celestial_state_binding_invalid/);
    assert.throws(() => engine.apply(old, move), /celestial_state_binding_invalid/);
    assert.throws(() => engine.apply({ ...initial, board: { ...initial.board, blocked: [{ row: move.tap.row, column: move.tap.column }] } }, move), /celestial_state_binding_invalid/);
    const result = engine.apply(initial, move);
    assert.equal(result.result.kind, 'applied');
    assert.deepEqual(result, engine.apply(engine.start(42), move));
    assert.deepEqual(result.state.board.blocked, []);
    assert.equal(result.state.board.turnsUsed, 1);
    assert.equal(hasGeometricMatchV2(result.state.board.cells), false);
  });
}

test('final Wombo: zero obstacles in start and row/shift waves, v3 preserved', () => {
  const oldProfile = WOMBO_PROFILES.find(p => p.id === 'chain-4-42')!;
  const old = startSharedWomboCelestial(42, oldProfile);
  const initial = startFinalWomboCelestial(42);
  assert.deepEqual(initial, startFinalWomboCelestial(42));
  assert.equal(initial.board.rulesetId, WOMBO_FINAL_RULESET_ID);
  assert.equal(initial.board.profileId, WOMBO_FINAL_PROFILE.id);
  assert.equal(old.board.blocked.length, 4);
  assert.deepEqual(initial.board.blocked, []);
  assert.equal(initial.board.cells.flat().filter(Boolean).length, 42);
  assert.equal(initial.board.moveLimit, old.board.moveLimit);
  assert.equal(initial.queue.length, old.queue.length);
  let state = initial;
  let rows = 0;
  for (let turn = 0; turn < 10 && state.board.status === 'in_progress'; turn++) {
    let best: ReturnType<typeof applySharedWomboCelestialMove> | null = null;
    for (let row = 0; row < 8; row++) for (let column = 0; column < 8; column++) {
      if (state.board.cells[row]![column] !== null) continue;
      const out = applySharedWomboCelestialMove(state, { offerIndex: 0, tap: { row, column } });
      assert.equal(out.ok, true);
      if (out.ok && (!best?.ok || out.move.scoreDelta > best.move.scoreDelta)) best = out;
    }
    assert.ok(best?.ok);
    assert.deepEqual(best.state.board.blocked, []);
    assert.equal(hasGeometricMatchV2(best.state.board.cells), false);
    for (const event of best.rows) {
      assert.deepEqual(event.exitedBlocked, []);
      assert.deepEqual(event.after.board.blocked, []);
    }
    rows += best.rows.length;
    state = best.state;
  }
  assert.ok(rows > 0, 'test must exercise FIFO transport');
});
