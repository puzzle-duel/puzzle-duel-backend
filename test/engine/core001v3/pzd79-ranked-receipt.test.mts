import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildRankedReceiptFixture } from '../../../tools/pzd79-receipt-fixture.mts';

test('shared ranked receipt fixture is deterministic and public-only', () => {
  const fixture = buildRankedReceiptFixture();
  const payload = JSON.stringify(fixture);
  assert.equal(createHash('sha256').update(payload).digest('hex'),
    'f17caa3d2f37bf1e1ee56b9beb1a458b87a7aea9be5cbacbbb98767c1d1a523d');
  assert.deepEqual(fixture.cases.map(c => c.moves.length), [21, 18, 15]);
  for (const c of fixture.cases) {
    let pre = c.initial;
    for (const { receipt } of c.moves) {
      assert.equal(receipt.beforeHash, pre.stateHash);
      assert.equal(receipt.afterHash, receipt.snapshot.stateHash);
      assert.equal(receipt.snapshot.board.score, Number(pre.board.score) + receipt.scoreDelta);
      assert.equal(receipt.snapshot.cursor, pre.cursor + receipt.comboCount);
      assert.equal(receipt.snapshot.board.turnsUsed, Number(pre.board.turnsUsed) + 1);
      assert.equal(receipt.snapshot.preview.length, 4);
      assert.equal(Object.hasOwn(receipt.snapshot, 'supply'), false);
      assert.equal(Object.hasOwn(receipt.snapshot.board, 'futurePieces'), false);
      pre = receipt.snapshot;
    }
    assert.equal(pre.board.status, 'ended');
  }
});
