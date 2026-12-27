import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { buildFinalRankedReceiptFixture } from '../../tools/pzd79-final-ranked-receipt-fixture.mts';
import {
  FINAL_CELESTIAL_RANKED_RULES, FINAL_CELESTIAL_RANKED_GENERATOR,
  CELESTIAL_RANKED_RULES, CELESTIAL_RANKED_GENERATOR,
} from '../../src/engine/dynamic-fun/celestial-ranked.mts';
import { createCelestialManifestCandidate } from '../../src/tournament/uat/celestial-manifest-store.mts';
import { parseRankedInitial, rulesOfManifestState } from '../../src/tournament/ruleset/ranked-ruleset.mts';

test('final ranked receipts are complete, obstacle-free and public-only', () => {
  const fixture = buildFinalRankedReceiptFixture();
  assert.deepEqual(fixture.cases.map(c => c.moves.length), [21, 18, 15]);
  for (const c of fixture.cases) {
    let pre = c.initial;
    for (const { receipt } of c.moves) {
      assert.equal(pre.contract, FINAL_CELESTIAL_RANKED_RULES);
      assert.equal(pre.generatorVersion, FINAL_CELESTIAL_RANKED_GENERATOR);
      assert.equal(receipt.beforeHash, pre.stateHash);
      assert.equal(receipt.afterHash, receipt.snapshot.stateHash);
      assert.deepEqual(receipt.snapshot.board.blocked, []);
      assert.equal(receipt.snapshot.board.score, Number(pre.board.score) + receipt.scoreDelta);
      assert.equal(receipt.snapshot.cursor, pre.cursor + receipt.comboCount);
      assert.equal(receipt.snapshot.preview.length, 4);
      assert.equal(Object.hasOwn(receipt.snapshot, 'supply'), false);
      assert.equal(Object.hasOwn(receipt.snapshot.board, 'futurePieces'), false);
      pre = receipt.snapshot;
    }
    assert.equal(pre.board.status, 'ended');
  }
});

test('new six-board manifest selects final epoch without aliasing historical bytes', () => {
  const secret = createHash('sha256').update('pzd79-manifest-test').digest();
  const old = createCelestialManifestCandidate('2027-01-04', secret);
  const next = createCelestialManifestCandidate('2027-01-04', secret, FINAL_CELESTIAL_RANKED_RULES);
  assert.notEqual(old.manifest.digest, next.manifest.digest);
  assert.deepEqual(next.manifest.subgames.map(g => parseRankedInitial(FINAL_CELESTIAL_RANKED_RULES, g.initialState).board.moveLimit), [21,21,21,18,18,15]);
  for (const [i, game] of next.manifest.subgames.entries()) {
    assert.equal(rulesOfManifestState(game.initialState), FINAL_CELESTIAL_RANKED_RULES);
    assert.equal(game.generatorVersion, FINAL_CELESTIAL_RANKED_GENERATOR);
    assert.deepEqual(parseRankedInitial(FINAL_CELESTIAL_RANKED_RULES, game.initialState).board.blocked, []);
    assert.throws(() => parseRankedInitial(CELESTIAL_RANKED_RULES, game.initialState));
    const previous = old.manifest.subgames[i]!;
    assert.equal(previous.generatorVersion, CELESTIAL_RANKED_GENERATOR);
    assert.throws(() => parseRankedInitial(FINAL_CELESTIAL_RANKED_RULES, previous.initialState));
  }
});
