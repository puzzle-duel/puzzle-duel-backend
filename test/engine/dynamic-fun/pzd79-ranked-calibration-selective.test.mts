import assert from 'node:assert/strict';
import test from 'node:test';
import { generateSelectiveGeometricExperimentCore } from '../../../src/engine/dynamic-fun/director.mts';
import { CELESTIAL_RANKED_BALANCE } from '../../../src/engine/dynamic-fun/celestial-ranked.mts';
import { applyGeometricProbeMove } from '../../../src/engine/core001v3/resolution.mts';
import { hasGeometricMatch } from '../../../src/engine/shared/geometric-piece.mts';
import { generatePrivateCelestialRowPlan, privateCelestialPlanDigest } from '../../../src/engine/dynamic-fun/celestial-row-plan.mts';
import { diversifyExperimentRows } from '../../../tools/pzd79-ranked-calibration-rows.mts';

test('selective generator is deterministic, retains exact board economy and reports an actual best visible move', () => {
  const balance = { ...CELESTIAL_RANKED_BALANCE.easy, occupiedCount: 20 };
  const a = generateSelectiveGeometricExperimentCore(balance, 1600);
  assert.ok(a);
  assert.deepEqual(a, generateSelectiveGeometricExperimentCore(balance, 1600));
  assert.equal(a.state.boardSize, 7);
  assert.equal(a.state.moveLimit, 21);
  assert.equal(a.state.blocked.length, 4);
  assert.equal(a.state.cells.flat().filter(p => p !== null).length, 20);
  assert.equal(a.state.offers.filter(o => o.kind === 'piece').length, 3);
  assert.equal(hasGeometricMatch(a.state.cells), false);
  let best = 0;
  for (const slot of [0, 1, 2] as const) for (let row = 0; row < 7; row++) for (let column = 0; column < 7; column++) {
    const out = applyGeometricProbeMove(a.state, { offerIndex: slot, tap: { row, column } });
    if (out.kind === 'applied') best = Math.max(best, out.scoreDelta);
  }
  assert.equal(a.score, best);
  assert.equal(generateSelectiveGeometricExperimentCore(balance, -1), null);
  assert.equal(generateSelectiveGeometricExperimentCore({ ...balance, occupiedCount: 49 }, 1600), null);
});

test('row diversity preserves occupancy, piece inventory, plan capacity and reduces adjacent equal shapes without runs', () => {
  const plan = generatePrivateCelestialRowPlan(new Uint8Array(32).fill(7), 'offline-v3', 1, 7, 21);
  const digest = privateCelestialPlanDigest(plan);
  const output = diversifyExperimentRows(plan);
  assert.deepEqual(output, diversifyExperimentRows(plan));
  assert.equal(privateCelestialPlanDigest(plan), digest);
  assert.equal(output.rows.length, plan.rows.length);
  assert.equal(output.moveLimit, plan.moveLimit);
  let improved = 0;
  function adjacency(row: typeof plan.rows[number]) {
    return row.reduce((n, p, i) => n + Number(i > 0 && p !== null && p.shape === row[i - 1]?.shape), 0);
  }
  for (const [i, row] of plan.rows.entries()) {
    const next = output.rows[i]!;
    assert.deepEqual(next.map(p => p !== null), row.map(p => p !== null));
    assert.deepEqual(next.filter(Boolean).map(p => JSON.stringify(p)).sort(), row.filter(Boolean).map(p => JSON.stringify(p)).sort());
    assert.ok(adjacency(next) <= adjacency(row));
    assert.equal(next.some((p, j) => j > 1 && p !== null && p.shape === next[j - 1]?.shape && p.shape === next[j - 2]?.shape), false);
    if (adjacency(next) < adjacency(row)) improved++;
  }
  assert.ok(improved > 0);
});
