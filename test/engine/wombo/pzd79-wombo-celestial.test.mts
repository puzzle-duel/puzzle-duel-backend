import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildSharedWomboFixture, sharedWomboStateDigest } from '../../../tools/pzd79-wombo-celestial-fixture.mts';
import { applyWomboPlayMove, applySharedWomboCelestialMove, profileById, replaySharedWomboCelestial, scanSharedWomboGroups, startSharedWomboCelestial, type WomboState } from '../../../src/engine/wombo/wombo-engine.mts';
import type { Move, Piece } from '../../../src/engine/core001v3/types.mts';

const fixture = JSON.parse(readFileSync(new URL('./pzd79-wombo-celestial.json', import.meta.url), 'utf8')) as ReturnType<typeof buildSharedWomboFixture>;
const profile = profileById('chain-4-42')!;

test('shared Wombo fixture regenerates deterministically: base, row and seam waves, bonus and terminal state', () => {
  assert.deepEqual(buildSharedWomboFixture(), fixture);
  const terminal = fixture.cases[0]!;
  assert.equal(terminal.status, 'ended');
  assert.ok(fixture.cases.flatMap(c => c.moves).some(m => m.bonus > 0));
  assert.ok(fixture.cases.flatMap(c => c.moves).some(m => m.rows > 0));
  assert.ok(fixture.cases.flatMap(c => c.moves).some(m => m.waves === 0));
  const moves = terminal.moves.map(m => ({
    offerIndex: m.move.offerIndex, tap: { row: m.move.tap[0]!, column: m.move.tap[1]! },
  } as Move));
  const replay = replaySharedWomboCelestial(terminal.seed, moves, profile);
  assert.ok(replay.ok);
  assert.equal(replay.state.board.status, 'ended');
  assert.equal(replay.state.board.score, terminal.finalScore);
  assert.equal(replay.state.board.bonusMovesGranted, terminal.totalBonus);
  assert.equal(sharedWomboStateDigest(replay.state), terminal.moves.at(-1)!.stateDigest);
  const extra = replaySharedWomboCelestial(terminal.seed, [...moves, moves[0]!], profile);
  assert.equal(extra.ok, false);
});

test('candidate identity fenced from old Wombo and invalid move atomic', () => {
  const s = startSharedWomboCelestial(42, profile);
  const move: Move = { offerIndex: 0, tap: { row: -1, column: 0 } };
  assert.equal(applyWomboPlayMove(s.board, move).ok, false);
  const before = sharedWomboStateDigest(s);
  const rejected = applySharedWomboCelestialMove(s, move);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.state, s);
  assert.equal(sharedWomboStateDigest(s), before);
  const mixed = { ...s, board: { ...s.board, generatorId: 'gen-001.wombo.v1' } as WomboState };
  assert.equal(applySharedWomboCelestialMove(mixed, move).ok, false);
});

test('geometry, not arbitrary connectivity, selects Wombo groups', () => {
  const piece: Piece = { shape: 'circle', direction: 'up' };
  const board: (Piece | null)[][] = Array.from({ length: 8 }, () => Array(8).fill(null));
  for (const [r, c] of [[0,0], [0,1], [0,2], [4,4], [5,5], [6,6]]) board[r!]![c!] = piece;
  const scan = scanSharedWomboGroups(board);
  assert.deepEqual(scan.groups.map(g => g.groupSize), [3]);
});
