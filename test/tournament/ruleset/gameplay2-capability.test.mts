import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CORE001_V4,
  assertRankedRulesAllowed,
  gameplay2Enabled,
  scoreEpochForRulesVersion,
  supportedRankedRulesVersions,
} from '../../../src/tournament/ruleset/gameplay2-capability.mts';

test('flag default OFF — only v3 ranked', () => {
  assert.equal(gameplay2Enabled({}), false);
  assert.deepEqual(supportedRankedRulesVersions({}), ['core-001.v3']);
  assert.throws(() => assertRankedRulesAllowed(CORE001_V4, {}), /UNSUPPORTED/);
  assert.doesNotThrow(() => assertRankedRulesAllowed('core-001.v3', {}));
});

test('flag ON advertises v4 but does not publish manifests by itself', () => {
  const env = { PZD_GAMEPLAY2_ENABLED: 'true' };
  assert.equal(gameplay2Enabled(env), true);
  assert.deepEqual(supportedRankedRulesVersions(env), ['core-001.v3', CORE001_V4]);
  assert.equal(scoreEpochForRulesVersion(CORE001_V4), 'gameplay2');
  assert.equal(scoreEpochForRulesVersion('core-001.v3'), 'legacy');
});
