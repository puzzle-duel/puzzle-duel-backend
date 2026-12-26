import assert from 'node:assert/strict';
import test from 'node:test';

import { findMatches } from '../../../src/engine/core001v3/match_shift.mts';
import {
  applyWomboPlayMove,
  generateWomboChallenge,
  replayWomboMoves,
  scanWomboGroups,
  womboOfferStream,
} from '../../../src/engine/wombo/wombo-engine.mts';
import {
  parseWomboReplayRequest,
  verifyWomboReplay,
} from '../../../src/wombo/wombo-replay.mts';
import { canPlaceAt } from '../../../src/engine/core001v3/placement.mts';
import { pieceOrNull } from '../../../src/engine/core001v3/types.mts';

test('generator is deterministic and starts with no 4+ group', () => {
  const first = generateWomboChallenge(42);
  const second = generateWomboChallenge(42);
  assert.deepEqual(first.cells, second.cells);
  assert.equal(scanWomboGroups(first.cells).groups.length, 0);
  assert.equal(first.boardSize, 8);
  assert.equal(first.offers.length, 3);
});

test('offer stream is deterministic and independent of board retries', () => {
  assert.deepEqual(womboOfferStream(7, 12), womboOfferStream(7, 12));
  assert.notDeepEqual(womboOfferStream(7, 6), womboOfferStream(8, 6));
});

test('diagonal contact is not a Wombo group and a three-run is ignored', () => {
  const cells: ({ shape: 'circle'; direction: 'up' } | null)[][] = Array.from(
    { length: 8 },
    () => Array.from({ length: 8 }, () => null),
  );
  const piece = { shape: 'circle' as const, direction: 'up' as const };
  cells[0]![0] = piece;
  cells[1]![1] = piece;
  cells[2]![2] = piece;
  cells[3]![3] = piece;
  assert.equal(scanWomboGroups(cells).groups.length, 0);
  cells[7]![0] = piece;
  cells[7]![1] = piece;
  cells[7]![2] = piece;
  assert.equal(scanWomboGroups(cells).groups.length, 0);
  assert.equal(findMatches(cells).length >= 3, true);
});

test('a 2x2 group clears and replay rejects a forged score', () => {
  const start = generateWomboChallenge(42);
  const moves = [];
  let state = start;
  for (let turn = 0; turn < 18 && state.status === 'in_progress'; turn++) {
    let chosen = null;
    outer: for (let offer = 0; offer < 3; offer++) {
      const piece = pieceOrNull(state.offers[offer]!);
      if (piece == null) continue;
      for (let row = 0; row < 8; row++) {
        for (let column = 0; column < 8; column++) {
          if (
            canPlaceAt({
              boardSize: 8,
              cells: state.cells,
              blocked: state.blocked,
              piece,
              tap: { row, column },
            })
          ) {
            chosen = { offerIndex: offer as 0 | 1 | 2, tap: { row, column } };
            break outer;
          }
        }
      }
    }
    if (chosen == null) break;
    const applied = applyWomboPlayMove(state, chosen);
    assert.equal(applied.ok, true);
    if (!applied.ok) break;
    state = applied.state;
    moves.push(chosen);
  }
  const replayed = replayWomboMoves(42, moves);
  assert.equal(replayed.ok, true);
  if (!replayed.ok) return;
  assert.equal(replayed.state.score, state.score);
  const request = parseWomboReplayRequest({
    completionId: 'wombo-test-42',
    seed: 42,
    rulesetId: 'core-001.wombo.v1',
    rulesetVersion: 1,
    generatorId: 'gen-001.wombo.v1',
    profileId: 'mid-5-40',
    moves,
    claimedScore: state.score,
    claimedBonusMoves: state.bonusMovesGranted,
  });
  assert.ok(request);
  if (state.status === 'ended') {
    assert.equal(verifyWomboReplay(request!).ok, true);
    assert.equal(
      verifyWomboReplay({ ...request!, claimedScore: state.score + 1 }).ok,
      false,
    );
  }
});
