import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanGeometricMatchesV2 } from '../../../src/engine/shared/geometric-match.mts';
import {
  clearGeometricPieceMatchesV2, hasGeometricMatchV2, scanGeometricPieceGroupsV2,
  type Cells,
} from '../../../src/engine/shared/geometric-piece.mts';
import type { Piece, Shape, Direction } from '../../../src/engine/core001v3/types.mts';

const shapes: readonly Shape[] = ['circle', 'diamond', 'triangle'];
const directions: readonly Direction[] = ['up', 'right', 'down', 'left'];
function compare(cells: Cells): void {
  const n = cells.length;
  const expected = scanGeometricMatchesV2(cells.map(row => row.map(piece => piece?.shape ?? null)));
  const ids = expected.flatMap(group => group.indices).sort((a, b) => a - b);
  const coordinates = ids.map(i => ({ row: Math.floor(i / n), column: i % n }));
  const groups = scanGeometricPieceGroupsV2(cells);
  assert.equal(groups.groups, expected.length);
  assert.deepEqual(groups.coordinates, coordinates);
  assert.equal(hasGeometricMatchV2(cells), expected.length > 0);
  const cleared = clearGeometricPieceMatchesV2(cells);
  assert.deepEqual(cleared.cleared, coordinates);
  assert.equal(cleared.uniqueClearedCount, ids.length);
  assert.equal(cleared.foundMatch, expected.length > 0);
  const expectedCells = cells.map((row, r) => row.map((p, c) => ids.includes(r * n + c) ? null : p));
  assert.deepEqual(cleared.cells, expectedCells);
}

test('bounded V2 shape scan matches the uncached resolver after direction changes, mutations and eviction', () => {
  let state = 0x76df9813;
  const random = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % limit;
  };
  const first: Cells = Array.from({ length: 5 }, (_, r) =>
    Array.from({ length: 5 }, (_, c): Piece | null => r === 0 && c < 3 ? { shape: 'circle', direction: 'up' } : null));
  compare(first);
  for (let i = 0; i < 4400; i++) {
    const n = 5 + i % 4;
    const board = Array.from({ length: n }, () => Array.from({ length: n }, (): Piece | null =>
      random(7) < 2 ? null : { shape: shapes[random(3)]!, direction: directions[random(4)]! }));
    compare(board);
    const rotated = board.map(row => row.map(p => p ? { ...p, direction: 'left' as const } : null));
    compare(rotated);
    const external = scanGeometricPieceGroupsV2(board);
    external.cleared.clear();
    compare(board);
  }
  compare(first);
  const changed = first.map(row => [...row]);
  changed[0]![1] = { shape: 'triangle', direction: 'up' };
  compare(changed);
  compare(first);
  assert.throws(() => hasGeometricMatchV2([]), RangeError);
  assert.throws(() => hasGeometricMatchV2([[null, null]]), RangeError);
});
