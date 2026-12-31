import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildFinalWomboFixture, sharedWomboStateDigest } from '../../../tools/pzd79-final-wombo-fixture.mts';
import { replayFinalWomboCelestial, WOMBO_FINAL_RULESET_ID } from '../../../src/engine/wombo/wombo-engine.mts';
import type { Move } from '../../../src/engine/core001v3/types.mts';

const fixture = JSON.parse(readFileSync(new URL('./pzd79-final-wombo-celestial.json', import.meta.url), 'utf8')) as ReturnType<typeof buildFinalWomboFixture>;

test('final Wombo generates and replays pinned fixture, with bonus and row waves', () => {
  assert.deepEqual(buildFinalWomboFixture(), fixture);
  assert.ok(fixture.cases.flatMap(c => c.moves).some(m => m.bonus > 0));
  assert.ok(fixture.cases.flatMap(c => c.moves).some(m => m.rows > 0));
  for (const c of fixture.cases) {
    const moves = c.moves.map(m => ({
      offerIndex: m.move.offerIndex, tap: { row: m.move.tap[0]!, column: m.move.tap[1]! },
    } as Move));
    const replay = replayFinalWomboCelestial(c.seed, moves);
    assert.ok(replay.ok);
    assert.equal(replay.state.board.rulesetId, WOMBO_FINAL_RULESET_ID);
    assert.deepEqual(replay.state.board.blocked, []);
    assert.equal(sharedWomboStateDigest(replay.state), c.moves.at(-1)!.stateDigest);
    if (c.status === 'ended') assert.equal(replayFinalWomboCelestial(c.seed, [...moves, moves[0]!]).ok, false);
  }
});

test('final Wombo HTTP proof must use exact v4 identity and terminal result', async () => {
  const { parseWomboReplayRequest, verifyWomboReplay } = await import('../../../src/wombo/wombo-replay.mts');
  const c = fixture.cases[0]!;
  const body = {
    completionId: 'pzd79-final-replay-7', seed: c.seed, profileId: c.profile,
    rulesetId: WOMBO_FINAL_RULESET_ID, rulesetVersion: 4, generatorId: 'gen-001.wombo.v4',
    moves: c.moves.map(m => m.move), claimedScore: c.finalScore, claimedBonusMoves: c.totalBonus,
  };
  const request = parseWomboReplayRequest(body);
  assert.ok(request);
  assert.ok(verifyWomboReplay(request).ok);
  assert.equal(parseWomboReplayRequest({ ...body, profileId: 'chain-4-42' }), null);
  assert.equal(parseWomboReplayRequest({ ...body, generatorId: 'gen-001.wombo.v3' }), null);
  assert.equal(verifyWomboReplay({ ...request, claimedScore: request.claimedScore + 1 }).ok, false);
  assert.equal(verifyWomboReplay({ ...request, moves: request.moves.slice(0, -1) }).ok, false);
});

// Same real seed and taps as the 8-wave Flutter presentation regression.
test('v5 extends wave awards while preserving v4 board and score', async () => {
  const { bonusMovesForWaves, startFinalWomboCelestial, applySharedWomboCelestialMove, WOMBO_EXTENDED_RULESET_ID } = await import('../../../src/engine/wombo/wombo-engine.mts');
  for (let waves = 0; waves <= 13; waves++) {
    const expected = Math.max(0, waves - 3);
    assert.equal(bonusMovesForWaves(waves, true), expected);
    assert.equal(bonusMovesForWaves(waves), Math.min(3, expected));
  }
  let old = startFinalWomboCelestial(7);
  let next = startFinalWomboCelestial(7, true);
  assert.equal(next.board.rulesetId, WOMBO_EXTENDED_RULESET_ID);
  assert.deepEqual(next.board.cells, old.board.cells);
  for (const column of [6, 4]) {
    const move: Move = { offerIndex: 0, tap: { row: 3, column } };
    const a = applySharedWomboCelestialMove(old, move);
    const b = applySharedWomboCelestialMove(next, move);
    assert.ok(a.ok && b.ok);
    assert.deepEqual(b.move.waves, a.move.waves);
    assert.equal(b.state.board.score, a.state.board.score);
    if (column === 4) {
      assert.equal(b.move.waveCount, 8);
      assert.equal(a.move.bonusMovesAwarded, 3);
      assert.equal(b.move.bonusMovesAwarded, 5);
    }
    old = a.state; next = b.state;
  }
  const { parseWomboReplayRequest, verifyWomboReplay } = await import('../../../src/wombo/wombo-replay.mts');
  const proof = { completionId: 'wombo-v5-prefix', seed: 7, profileId: next.board.profileId,
    rulesetId: WOMBO_EXTENDED_RULESET_ID, rulesetVersion: 5, generatorId: next.board.generatorId,
    moves: [{ offerIndex: 0, tap: [3, 6] }, { offerIndex: 0, tap: [3, 4] }],
    claimedScore: next.board.score, claimedBonusMoves: next.board.bonusMovesGranted };
  const parsed = parseWomboReplayRequest(proof);
  assert.ok(parsed);
  assert.deepEqual(verifyWomboReplay(parsed), { ok: false, error: 'WOMBO_GAME_INCOMPLETE' });
  assert.equal(parseWomboReplayRequest({ ...proof, rulesetVersion: 4 }), null);
});

test('v5 terminal replay keeps older v4 proof valid and rejects inflated bonus', async () => {
  const { parseWomboReplayRequest, verifyWomboReplay } = await import('../../../src/wombo/wombo-replay.mts');
  const base = fixture.cases[0]!;
  const body = { completionId: 'wombo-v5-terminal', seed: base.seed, profileId: base.profile,
    rulesetId: 'core-001.wombo.v5', rulesetVersion: 5, generatorId: 'gen-001.wombo.v4',
    moves: [...base.moves.map(m => m.move), { offerIndex: 0, tap: [0, 3] }, { offerIndex: 0, tap: [1, 7] }],
    claimedScore: 30580, claimedBonusMoves: 8 };
  const request = parseWomboReplayRequest(body);
  assert.ok(request);
  const result = verifyWomboReplay(request);
  assert.ok(result.ok);
  assert.equal(result.state.turnsUsed, 26);
  assert.equal(result.state.moveLimit, 26);
  assert.deepEqual(verifyWomboReplay({ ...request, claimedBonusMoves: 9 }), { ok: false, error: 'WOMBO_SCORE_MISMATCH' });
});
