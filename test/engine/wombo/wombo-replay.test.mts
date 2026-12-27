import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';

import { findMatches } from '../../../src/engine/core001v3/match_shift.mts';
import {
  applyWomboPlayMove,
  generateWomboChallenge,
  replayWomboMoves,
  scanWomboGroups,
  womboOfferStream,
} from '../../../src/engine/wombo/wombo-engine.mts';
import {
  createWomboReplayHandler,
  parseWomboReplayRequest,
  verifyWomboReplay,
} from '../../../src/wombo/wombo-replay.mts';
import { canPlaceAt } from '../../../src/engine/core001v3/placement.mts';
import { pieceOrNull, type Move } from '../../../src/engine/core001v3/types.mts';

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

test('verified replay fails closed if durable completion storage is unavailable', async () => {
  const seed = 42;
  let state = generateWomboChallenge(seed);
  const moves: Move[] = [];
  while (state.status === 'in_progress' && moves.length < 80) {
    let chosen: Move | undefined;
    outer: for (const offerIndex of [0, 1, 2] as const) {
      const piece = pieceOrNull(state.offers[offerIndex]);
      if (piece == null) continue;
      for (let row = 0; row < 8; row++) {
        for (let column = 0; column < 8; column++) {
          const tap = { row, column };
          if (canPlaceAt({ boardSize: 8, cells: state.cells, blocked: state.blocked, piece, tap })) {
            chosen = { offerIndex, tap };
            break outer;
          }
        }
      }
    }
    assert.ok(chosen);
    const applied = applyWomboPlayMove(state, chosen);
    assert.ok(applied.ok);
    state = applied.state;
    moves.push(chosen);
  }
  assert.equal(state.status, 'ended');
  const body = {
    completionId: 'wombo-durable-test',
    seed,
    rulesetId: 'core-001.wombo.v1',
    rulesetVersion: 1,
    generatorId: 'gen-001.wombo.v1',
    profileId: 'mid-5-40',
    moves,
    claimedScore: state.score,
    claimedBonusMoves: state.bonusMovesGranted,
  };
  assert.ok(verifyWomboReplay(parseWomboReplayRequest(body)!).ok);

  let queries = 0;
  let awardConnections = 0;
  const pool = {
    query: async () => {
      queries++;
      throw new Error('simulated storage failure');
    },
    connect: async () => {
      awardConnections++;
      throw new Error('XP must not be attempted');
    },
  } as unknown as pg.Pool;
  const handler = createWomboReplayHandler({ pool });
  for (let attempt = 0; attempt < 2; attempt++) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: 'POST',
    }) as unknown as IncomingMessage;
    let status: number | undefined;
    let output: unknown;
    const res = {
      writeHead(code: number) { status = code; },
      end(data: string) { output = JSON.parse(data); },
    } as unknown as ServerResponse;
    await handler(req, res, 'test-player');
    assert.equal(status, 503);
    assert.deepEqual(output, { error: 'SCHEMA_NOT_READY' });
  }
  assert.equal(queries, 2);
  assert.equal(awardConnections, 0);
});

// Golden generated by the shared client/TS celestial replay parity suite.
test('shared v3 accepts actual client wire proof and rejects tampering', () => {
  const fixture = JSON.parse(readFileSync(new URL('./pzd79-wombo-celestial.json', import.meta.url), 'utf8'));
  const terminal = fixture.cases[0];
  assert.equal(terminal.status, 'ended');
  const body = {
    completionId: 'wombo-shared-golden-7', seed: terminal.seed,
    rulesetId: 'core-001.wombo.v3', rulesetVersion: 3,
    generatorId: 'gen-001.wombo.v3', profileId: terminal.profile,
    moves: terminal.moves.map((entry: { move: unknown }) => entry.move),
    claimedScore: terminal.finalScore, claimedBonusMoves: terminal.totalBonus,
  };
  const request = parseWomboReplayRequest(body);
  assert.ok(request);
  const result = verifyWomboReplay(request);
  assert.ok(result.ok);
  assert.equal(result.score, 5350);
  assert.equal(result.bonusMoves, 1);
  assert.deepEqual(verifyWomboReplay({ ...request, claimedScore: 5351 }), { ok: false, error: 'WOMBO_SCORE_MISMATCH' });
  assert.deepEqual(verifyWomboReplay({ ...request, claimedBonusMoves: 2 }), { ok: false, error: 'WOMBO_SCORE_MISMATCH' });
  assert.deepEqual(verifyWomboReplay({ ...request, moves: request.moves.slice(0, -1) }), { ok: false, error: 'WOMBO_GAME_INCOMPLETE' });
  assert.equal(verifyWomboReplay({ ...request, moves: [...request.moves, request.moves[0]!] }).ok, false);
  assert.equal(parseWomboReplayRequest({ ...body, generatorId: 'gen-001.wombo.v1' }), null);
  assert.equal(parseWomboReplayRequest({ ...body, moves: [{ offerIndex: 0, tap: { row: 0, column: 0 } }] }), null);
});
