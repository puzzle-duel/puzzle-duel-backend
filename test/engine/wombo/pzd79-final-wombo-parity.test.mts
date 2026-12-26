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
