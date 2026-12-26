import assert from 'node:assert/strict';
import test from 'node:test';
import { Pcg32 } from '../../../src/generator.mts';
import { generatePrivateCelestialRowPlan, privateCelestialPlanDigest } from '../../../src/engine/dynamic-fun/celestial-row-plan.mts';
import { reduceExperimentRows } from '../../../tools/pzd79-ranked-calibration-rows.mts';

const plan = generatePrivateCelestialRowPlan(new Uint8Array(32).fill(7), 'offline-test', 1, 7, 21);
const originalDigest = privateCelestialPlanDigest(plan);
test('zero density reduction preserves the exact original plan', () => {
  assert.equal(reduceExperimentRows(plan, 123, 0), plan);
});
test('fractional density reduction is deterministic, nested and removes only one stone from dense rows', () => {
  const half = reduceExperimentRows(plan, 123, 5000);
  const full = reduceExperimentRows(plan, 123, 10000);
  assert.deepEqual(half, reduceExperimentRows(plan, 123, 5000));
  assert.equal(privateCelestialPlanDigest(plan), originalDigest);
  assert.notEqual(privateCelestialPlanDigest(half), originalDigest);
  assert.notEqual(privateCelestialPlanDigest(half), privateCelestialPlanDigest(full));
  let changed = 0;
  let dense = 0;
  for (const [i, row] of plan.rows.entries()) {
    const occupied = row.flatMap((p, c) => p ? [c] : []);
    if (occupied.length !== plan.boardSize - 1) {
      assert.equal(half.rows[i], row);
      assert.equal(full.rows[i], row);
      continue;
    }
    dense++;
    const rng = new Pcg32();
    rng.seed32((123 ^ Math.imul(i + 1, 0x9e3779b9)) >>> 0);
    const removed = occupied[rng.randBound(occupied.length)];
    assert.deepEqual(full.rows[i], row.map((p, c) => c === removed ? null : p));
    if (half.rows[i] !== row) {
      changed++;
      assert.deepEqual(half.rows[i], full.rows[i]);
    }
  }
  assert.ok(changed > 0 && changed < dense);
  assert.equal(half.rows.length, plan.rows.length);
  assert.equal(half.moveLimit, plan.moveLimit);
});
test('invalid reduction or seed fails closed', () => {
  for (const value of [-1, 5000.5, 10001]) assert.throws(() => reduceExperimentRows(plan, 123, value), RangeError);
  assert.throws(() => reduceExperimentRows(plan, -1, 5000), RangeError);
});
