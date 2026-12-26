import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { scanGeometricMatches, scanGeometricMatchesV2 } from '../../../src/engine/shared/geometric-match.mts';

type Board = (string | null)[][];
const board = (rows: string[], n = 8): Board => Array.from({ length: n }, (_, r) =>
  Array.from({ length: n }, (_, c) => rows[r]?.[c] && rows[r]![c] !== '.' ? rows[r]![c]! : null));
const clear = (b: Board) => scanGeometricMatchesV2(b).flatMap(g => g.indices).sort((a,b) => a-b);
const rotate = (b: Board): Board => b.map((r,y) => r.map((_,x) => b[b.length-1-x]![y]!));
const mirror = (b: Board): Board => b.map(r => [...r].reverse());
const stones = (b: Board) => b.flat().flatMap((v,i) => v === null ? [] : [i]);
const families = [
  ['aaa'], ['a','a','a'], ['aa','aa'], ['aaa','aaa','aaa'],
  ['a','a','aa'], ['a','a','a','aaa'], ['aaa','.a'], ['aaaaa','.a','.a'],
  ['.aa','aa'], ['aa','.aa'], ['aaa','..a','..aaaa'],
  ['.a','aaa','.a'], ['..a','..a','aaaaa','..a'], ['a.a','aaa'], ['a....a','a....a','aaaaaa'],
  ['.aa','aa','a'], ['aa','.aa','..aa'], ['aa','.aa','..aa','...a'],
  ['aa','.aa','..aa','...aa','....aa','.....aa','......aa','.......a'],
];
test('all approved families, scales, rotations and reflections on 5–8 boards', () => {
  for (let n = 5; n <= 8; n++) for (const rows of families) {
    if (rows.length > n || rows.some(r => r.length > n)) continue;
    let b = board(rows,n);
    for (let t=0;t<4;t++) {
      for (const v of [b,mirror(b)]) assert.deepEqual(clear(v),stones(v));
      b=rotate(b);
    }
  }
});
test('actual UAT screenshot: two five-stone opposing staircases', () => {
  const b=board(['........','........','........','........','....ggp.','...ggpp.','...gpp..','........']);
  assert.deepEqual(scanGeometricMatches(b),[]);
  assert.deepEqual(scanGeometricMatchesV2(b).map(g=>g.indices),[[36,37,43,44,51],[38,45,46,52,53]]);
});
test('T, L, U and square with extras select genuine patterns rather than all cells', () => {
  for (const [rows,count] of [
    [['aaa','.aa'],4], [['a','aa','aa'],4], [['a.aa','aaa'],5], [['aa','aa','.a'],4],
  ] as const) {
    let b=board([...rows]);
    for(let t=0;t<4;t++){for(const v of [b,mirror(b)]) assert.equal(clear(v).length,count);b=rotate(b);}
  }
  assert.deepEqual(clear(board(['aaa','.aa'])),[0,1,2,9]);
  assert.deepEqual(clear(board(['a.aa','aaa'])),[0,2,8,9,10]);
});
test('rejected diagonal/corner/mixed identities, independent matches and straight-run retention', () => {
  for (const rows of [['a..','.a.','..a'],['aa','a.'],['ab','ba'],['..']]) assert.deepEqual(clear(board(rows)),[]);
  assert.deepEqual(scanGeometricMatchesV2(board(['aaa...','...bbb'])).map(g=>g.indices),[[0,1,2],[11,12,13]]);
  assert.deepEqual(clear(board(['a.a.','aaaa'])),[2,8,9,10,11]);
});
test('exhaustive final v2 parity digest, deterministic, unique, original hits retained, count symmetry', () => {
  const hash=createHash('sha256');
  for(let mask=0;mask<1<<16;mask++){
    const b:Board=Array.from({length:4},(_,r)=>Array.from({length:4},(_,c)=>mask&(1<<(r*4+c))?'a':null));
    const before=JSON.stringify(b);
    const gs=scanGeometricMatchesV2(b), hits=gs.flatMap(g=>g.indices);
    hash.update(JSON.stringify(gs.map(g=>g.indices))+'\n');
    assert.equal(new Set(hits).size,hits.length);
    assert(hits.every(i=>b[Math.floor(i/4)]![i%4]==='a'));
    assert(scanGeometricMatches(b).flatMap(g=>g.indices).every(i=>hits.includes(i)));
    assert.deepEqual(scanGeometricMatchesV2(b),gs);
    assert.equal(JSON.stringify(b),before);
    assert.equal(clear(rotate(b)).length,hits.length);
    assert.equal(clear(mirror(b)).length,hits.length);
  }
  assert.equal(hash.digest('hex'),'4b5e3f4b445dce0015e3d155dc19032850fe91c9dcf74894bd5ad68935c07270');
});

test('4000 seeded multi-shape boards on 5–8 sizes retain valid hits and rotation counts', () => {
  let state = 0x79;
  const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state >>> 24; };
  const palette = [null, 'a', 'b', 'c', 'a', 'b', 'c', null] as const;
  for (let n = 5; n <= 8; n++) for (let k = 0; k < 1000; k++) {
    const b: Board = Array.from({ length: n }, () => Array.from({ length: n }, () => palette[rand() % 8]!));
    const result = scanGeometricMatchesV2(b), hits = result.flatMap(g => g.indices);
    assert.equal(new Set(hits).size, hits.length);
    assert(hits.every(i => b[Math.floor(i/n)]![i%n] !== null));
    assert(scanGeometricMatches(b).flatMap(g=>g.indices).every(i => hits.includes(i)));
    assert.deepEqual(scanGeometricMatchesV2(b), result);
    assert.equal(clear(rotate(b)).length, hits.length);
  }
});
