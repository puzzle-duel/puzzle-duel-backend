import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  celestialRankedRowCapacity,
  celestialRankedRowPlanDigest,
  celestialRankedPreviewAt,
  generateCelestialFlowRow,
  generateCelestialRankedRowPlan,
} from '../../../src/engine/dynamic-fun/celestial-row-plan.mts';

// Independent Python reference vectors, shared with the Dart mobile test.
// Full plans (not just visible rows), seed 42, canonical JSON SHA-256.
const vectors = [
  [5, 15, 964, 'e09124859cec17b1ea3bc848e81033728554a8ea5e4c704ebfb52e57a82cda2d'],
  [6, 18, 1156, '74a9d55bdf04d9447f71592ab56abf2d1ab38d3203c60ae649ce21e8f08bb909'],
  [7, 21, 1348, 'af64cca4eea890b7b2409b1fd8c709535829d78684f8e21d025c7b9af42086c0'],
] as const;
for (const [size, moves, count, digest] of vectors) {
  test(`Celestial ranked full plan parity ${size}x${size}`, () => {
    const plan = generateCelestialRankedRowPlan(42, size, moves);
    assert.equal(celestialRankedRowCapacity(moves), count);
    assert.equal(plan.rows.length, count);
    assert.equal(celestialRankedRowPlanDigest(plan), digest);
    assert.deepEqual(celestialRankedPreviewAt(plan, 0), plan.rows.slice(0, 4));
    assert.deepEqual(celestialRankedPreviewAt(plan, 64), plan.rows.slice(64, 68));
    assert.deepEqual(celestialRankedPreviewAt(plan, count - 4), plan.rows.slice(-4));
    assert.throws(() => celestialRankedPreviewAt(plan, count - 3), RangeError);
    assert.throws(() => celestialRankedPreviewAt(plan, -1), RangeError);
    assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.rows));
    for (const [index, row] of plan.rows.entries()) {
      assert.deepEqual(row, generateCelestialFlowRow(42, index, size));
      assert.ok(Object.isFrozen(row));
      const occupied = row.filter(piece => piece !== null).length;
      assert.ok(occupied >= size - 2 && occupied <= size - 1);
      for (let c = 2; c < size; c++) {
        const shape = row[c]?.shape;
        assert.ok(!shape || row[c - 1]?.shape !== shape || row[c - 2]?.shape !== shape);
      }
    }
  });
}

test('independent player cursors use the same immutable row sequence', () => {
  const plan = generateCelestialRankedRowPlan(987654321, 7, 21);
  const a = celestialRankedPreviewAt(plan, 2);
  const b = celestialRankedPreviewAt(plan, 4);
  assert.deepEqual(a.slice(2), b.slice(0, 2));
  assert.deepEqual(celestialRankedPreviewAt(plan, 0), plan.rows.slice(0, 4));
  assert.notEqual(
    celestialRankedRowPlanDigest(plan),
    celestialRankedRowPlanDigest(generateCelestialRankedRowPlan(987654322, 7, 21)),
  );
});
