import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyWomboMove,
  generateWomboChallenge,
  replayWomboMoves,
  womboXpAward,
  type WomboMove,
  type WomboPlay,
} from '../../../src/engine/wombo/wombo-combo.mts';

function greedyMove(play: WomboPlay): WomboMove | null {
  let best: WomboMove | null = null;
  let bestCombo = -1;
  for (const offerIndex of [0, 1, 2] as const) {
    if (play.board.offers[offerIndex] == null) continue;
    for (let row = 0; row < play.board.boardSize; row++) {
      for (let column = 0; column < play.board.boardSize; column++) {
        const move = { offerIndex, tap: { row, column } };
        const applied = applyWomboMove(play, move);
        if (applied.ok && applied.comboCount > bestCombo) {
          best = move;
          bestCombo = applied.comboCount;
        }
      }
    }
  }
  return best;
}

function playGreedy(seed: number): { play: WomboPlay; moves: WomboMove[] } {
  const generated = generateWomboChallenge(seed);
  if (!generated.ok) throw new Error('generation failed');
  let play = generated.play;
  const moves: WomboMove[] = [];
  while (play.board.status !== 'ended') {
    const move = greedyMove(play);
    if (move == null) break;
    const applied = applyWomboMove(play, move);
    if (!applied.ok) break;
    moves.push(move);
    play = applied.play;
  }
  return { play, moves };
}

test('Wombo XP is 20 percent of tournament XP', () => {
  assert.equal(womboXpAward(), 20);
  assert.equal(womboXpAward(100), 20);
});

test('same seed generates identical 8x8 boards', () => {
  const first = generateWomboChallenge(42);
  const second = generateWomboChallenge(42);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(first.play.board.boardSize, 8);
  assert.equal(first.play.board.moveLimit, 18);
  assert.deepEqual(first.play.board, second.play.board);
  assert.equal(first.play.queue.length, 4);
  assert.equal(first.play.queue[0]!.length, 8);
});

test('seed 7 greedy replay grants extra moves once and matches score', () => {
  const played = playGreedy(7);
  assert.equal(played.play.board.status, 'ended');
  assert.ok(played.play.extraMovesGranted > 0);
  assert.equal(played.play.board.moveLimit, 18 + played.play.extraMovesGranted);
  const replay = replayWomboMoves(7, played.moves);
  assert.equal(replay.ok, true);
  if (!replay.ok) return;
  assert.equal(replay.play.board.score, played.play.board.score);
  assert.equal(replay.play.extraMovesGranted, played.play.extraMovesGranted);
});

test('seed 42 first celestial refill matches the Dart golden', () => {
  const generated = generateWomboChallenge(42);
  assert.equal(generated.ok, true);
  if (!generated.ok) return;
  const applied = applyWomboMove(generated.play, {
    offerIndex: 0,
    tap: { row: 0, column: 0 },
  });
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  assert.equal(applied.play.board.score, 0);
  assert.equal(applied.comboCount, 0);
  assert.deepEqual(applied.play.board.offers[0], {
    shape: 'circle',
    direction: 'down',
  });
});

test('seed 7 greedy celestial replay matches Dart score and extras', () => {
  const played = playGreedy(7);
  assert.equal(played.play.board.status, 'ended');
  assert.equal(played.moves.length, 24);
  assert.equal(played.play.board.score, 57600);
  assert.equal(played.play.extraMovesGranted, 6);
  assert.equal(played.play.board.moveLimit, 24);
});

test('replay rejects illegal coordinates and accepts an empty list', () => {
  const empty = replayWomboMoves(7, []);
  assert.equal(empty.ok, true);
  const illegal = replayWomboMoves(7, [
    { offerIndex: 0, tap: { row: 99, column: 99 } },
  ]);
  assert.equal(illegal.ok, false);
});
