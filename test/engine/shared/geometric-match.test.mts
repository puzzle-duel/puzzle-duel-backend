import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { scanGeometricMatches } from '../../../src/engine/shared/geometric-match.mts';

type Board = (string | null)[][];
const board = (rows: string[], n = 8): Board =>
  Array.from({ length: n }, (_, y) =>
    Array.from({ length: n }, (_, x) => {
      const v = rows[y]?.[x];
      return v === undefined || v === '.' ? null : v;
    }));
const stones = (b: Board) => b.flat().flatMap((v, i) => v === null ? [] : [i]);
const cleared = (b: Board) => scanGeometricMatches(b)
  .flatMap(g => g.indices).sort((a, b) => a - b);
const rotate = (b: Board): Board => b.map((r, y) =>
  r.map((_, x) => b[b.length - 1 - x]![y]!));
const reflect = (b: Board): Board => b.map(r => [...r].reverse());

const patterns = {
  horizontal: ['aaa'],
  vertical: ['a', 'a', 'a'],
  square: ['aa', 'aa'],
  expandedSquare: ['aaa', 'aaa', 'aaa'],
  L: ['a', 'a', 'aa'],
  expandedL: ['a', 'a', 'a', 'aaa'],
  T: ['aaa', '.a'],
  asymmetricT: ['aaaaa', '.a', '.a', '.a'],
  S: ['.aa', 'aa'],
  Z: ['aa', '.aa'],
  expandedZ: ['aaa', '..a', '..aaaa'],
  plus: ['.a', 'aaa', '.a'],
  expandedPlus: ['..a', '..a', 'aaaaa', '..a'],
  U: ['a.a', 'aaa'],
  expandedU: ['a....a', 'a....a', 'aaaaaa'],
};

for (const [name, rows] of Object.entries(patterns)) {
  test(name + ': all rotations/reflections', () => {
    for (let n = 5; n <= 8; n++) {
      if (rows.length > n || rows.some(r => r.length > n)) continue;
      let b = board(rows, n);
      for (let r = 0; r < 4; r++) {
        for (const variant of [b, reflect(b)]) {
          assert.deepEqual(cleared(variant), stones(variant));
          assert.equal(scanGeometricMatches(variant).length, 1);
        }
        b = rotate(b);
      }
    }
  });
}

test('diagonal, corner, mixed identity, staircase, empty', () => {
  for (const rows of [
    ['a..', '.a.', '..a'], ['aa', 'a.'], ['ab', 'ba'], ['aa..', '.aa.', '..aa'], ['..'],
  ]) assert.deepEqual(cleared(board(rows)), []);
});
test('non-family component preserves straight runs', () => {
  assert.deepEqual(cleared(board(['aaa', 'aa.'])), [0, 1, 2]);
});
test('rectangle clears through straight runs', () => {
  const b = board(['aaa', 'aaa', 'aaa', 'aaa']);
  assert.deepEqual(cleared(b), stones(b));
  assert.equal(scanGeometricMatches(b).length, 1);
});
test('independent diagonal matches', () => {
  assert.deepEqual(scanGeometricMatches(board(['aaa...', '...bbb'])).map(g => g.indices),
    [[0, 1, 2], [11, 12, 13]]);
});
test('invalid geometry rejected', () => {
  assert.throws(() => scanGeometricMatches([]), RangeError);
  assert.throws(() => scanGeometricMatches([['a', null]]), RangeError);
});
test('exhaustive 4x4 one-shape geometry symmetry, uniqueness, immutability', () => {
  const n = 4;
  const hash = createHash('sha256');
  for (let mask = 0; mask < 1 << 16; mask++) {
    const b: Board = Array.from({ length: n }, (_, y) =>
      Array.from({ length: n }, (_, x) => (mask & (1 << (y * n + x))) ? 'a' : null));
    const before = JSON.stringify(b);
    const hits = cleared(b);
    hash.update(JSON.stringify(scanGeometricMatches(b).map(g => g.indices)) + '\n');
    assert.equal(JSON.stringify(b), before);
    assert.equal(new Set(hits).size, hits.length);
    assert(hits.every(i => b[Math.floor(i / n)]![i % n] === 'a'));
    const rotated = hits.map(i => i % n * n + (n - 1 - Math.floor(i / n))).sort((a, b) => a - b);
    const reflected = hits.map(i => Math.floor(i / n) * n + n - 1 - i % n).sort((a, b) => a - b);
    assert.deepEqual(cleared(rotate(b)), rotated);
    assert.deepEqual(cleared(reflect(b)), reflected);
  }
  assert.equal(hash.digest('hex'), '41ad885a5813e7ba67130ecb5184fc2058e0317206f9c18f539cf8baacd92f37');
});
