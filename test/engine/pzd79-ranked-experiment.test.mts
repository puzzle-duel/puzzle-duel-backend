import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { bindCelestialRankedEngine, bindGeometricRankedExperiment, celestialRankedStateToJson, CELESTIAL_RANKED_BALANCE } from '../../src/engine/dynamic-fun/celestial-ranked.mts';
import { generatePrivateCelestialRowPlan, privateCelestialPlanDigest } from '../../src/engine/dynamic-fun/celestial-row-plan.mts';
import { generateMedianGeometricExperimentCore } from '../../src/engine/dynamic-fun/director.mts';
import { hasGeometricMatch } from '../../src/engine/shared/geometric-piece.mts';

for (const difficulty of ['easy', 'medium', 'hard'] as const) {
  test('ranked geometric experiment is deterministic and fenced: ' + difficulty, () => {
    const balance = CELESTIAL_RANKED_BALANCE[difficulty];
    const plan = generatePrivateCelestialRowPlan(createHash('sha256').update('test-only').digest(), 'test-' + difficulty, 1, balance.boardSize, balance.moveLimit);
    const digest = privateCelestialPlanDigest(plan);
    const legacy = bindCelestialRankedEngine(plan, digest, difficulty);
    const next = bindGeometricRankedExperiment(plan, digest, difficulty);
    const a = next.start(42), b = next.start(42), old = legacy.start(42);
    assert.deepEqual(a,b);
    assert.equal(hasGeometricMatch(a.board.cells), false);
    assert.deepEqual(Object.keys(next).sort(), ['apply','start']);
    assert.throws(() => celestialRankedStateToJson(a), /geometric_experiment_not_wire_eligible/);
    assert.doesNotThrow(() => celestialRankedStateToJson(old));
    const blocked = new Set(a.board.blocked.map(c => c.row * balance.boardSize + c.column));
    const flat = a.board.cells.flat().findIndex((p,i) => p === null && !blocked.has(i));
    assert.ok(flat >= 0);
    const move = { offerIndex: 0 as const, tap: { row: Math.floor(flat / balance.boardSize), column: flat % balance.boardSize } };
    assert.throws(() => legacy.apply(a,move), /celestial_state_binding_invalid/);
    assert.throws(() => next.apply(old,move), /celestial_state_binding_invalid/);
    const result = next.apply(a,move);
    assert.equal(result.result.kind,'applied');
    assert.deepEqual(result, next.apply(b,move));
    assert.equal(hasGeometricMatch(result.state.board.cells),false);
    assert.equal(result.state.board.turnsUsed,1);
  });
}

for (const difficulty of ['easy', 'medium', 'hard'] as const) {
  test('median calibration remains deterministic and offline: ' + difficulty, () => {
    const balance = CELESTIAL_RANKED_BALANCE[difficulty];
    const a = generateMedianGeometricExperimentCore(balance, 200);
    const b = generateMedianGeometricExperimentCore(balance, 200);
    assert.ok(a);
    assert.deepEqual(a, b);
    assert.equal(hasGeometricMatch(a.state.cells), false);
    assert.equal(a.state.cells.flat().filter(p => p !== null).length, balance.occupiedCount);
    assert.equal(a.state.moveLimit, balance.moveLimit);
    const plan = generatePrivateCelestialRowPlan(createHash('sha256').update('test-only').digest(), 'median-' + difficulty, 1, balance.boardSize, balance.moveLimit);
    const digest = privateCelestialPlanDigest(plan);
    const next = bindGeometricRankedExperiment(plan, digest, difficulty);
    const candidate = Object.freeze({ ...next.start(200), board: a.state, supply: a.supply });
    assert.throws(() => celestialRankedStateToJson(candidate), /geometric_experiment_not_wire_eligible/);
    const blocked = new Set(candidate.board.blocked.map(c => c.row * balance.boardSize + c.column));
    const flat = candidate.board.cells.flat().findIndex((p,i) => p === null && !blocked.has(i));
    assert.ok(flat >= 0);
    const move = { offerIndex: 0 as const, tap: { row: Math.floor(flat / balance.boardSize), column: flat % balance.boardSize } };
    assert.equal(next.apply(candidate, move).result.kind, 'applied');
    assert.throws(() => bindCelestialRankedEngine(plan, digest, difficulty).apply(candidate, move), /celestial_state_binding_invalid/);
  });
}
