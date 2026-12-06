import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { playerProgressionEnabled } from '../../../src/tournament/progression/progression-flag.mts';
import {
  privateProgressionProjection,
  progressionAdvisoryKeys,
  progressionAwardWire,
  progressionAwardWireForOfficialSeries,
  progressionSourceAdvisoryKeys,
  publicProgressionProjection,
  resetProgressionSchemaProbe,
  type ProgressionAwardResult,
} from '../../../src/tournament/progression/progression-awards.mts';
import {
  snapshotForXp,
  XP_PER_OFFICIAL_SERIES,
} from '../../../src/tournament/progression/progression-math.mts';

function denied(
  extras: Partial<ProgressionAwardResult> = {},
): ProgressionAwardResult {
  return {
    granted: false,
    duplicatePrevented: false,
    ownershipRejected: false,
    sourceMissing: false,
    xpDelta: 0,
    totalXp: 0,
    previousLevel: 1,
    level: 1,
    frameTier: 'neutral',
    levelsGained: 0,
    snapshot: snapshotForXp(0),
    revision: 0,
    awardedPlayerId: null,
    ...extras,
  };
}

describe('PZD-63 progression awards (pure)', () => {
  it('feature flag defaults OFF', () => {
    assert.equal(playerProgressionEnabled({}), false);
    assert.equal(playerProgressionEnabled({ PZD_PLAYER_PROGRESSION_ENABLED: 'false' }), false);
    assert.equal(playerProgressionEnabled({ PZD_PLAYER_PROGRESSION_ENABLED: 'true' }), true);
  });

  it('advisory keys are stable non-zero int4 pairs', () => {
    const [a, b] = progressionAdvisoryKeys('player-1');
    const [a2, b2] = progressionAdvisoryKeys('player-1');
    assert.equal(a, a2);
    assert.equal(b, b2);
    assert.notEqual(a, 0);
    assert.notEqual(b, 0);
    assert.ok(a >= -0x8000_0000 && a <= 0x7fff_ffff);
    assert.ok(b >= -0x8000_0000 && b <= 0x7fff_ffff);

    const [s1, s2] = progressionSourceAdvisoryKeys('official_series', 'series-1');
    const [s1b, s2b] = progressionSourceAdvisoryKeys('official_series', 'series-1');
    assert.equal(s1, s1b);
    assert.equal(s2, s2b);
    assert.notDeepEqual([s1, s2], progressionSourceAdvisoryKeys('official_series', 'series-2'));
  });

  it('public and private projections agree on level and frame', () => {
    const xp = XP_PER_OFFICIAL_SERIES * 3;
    const pub = publicProgressionProjection(xp);
    const priv = privateProgressionProjection({
      playerId: 'p',
      xp,
      ruleVersion: 'progression-001.v1',
      revision: 2,
    });
    assert.ok(priv);
    assert.equal(pub.level, priv!.level);
    assert.equal(pub.frameTier, priv!.frameTier);
    assert.equal(priv!.totalXP, xp);
    assert.equal(priv!.revision, 2);
  });

  it('progressionAwardWire omits flag-off, duplicate, ownership reject, and ungranted', () => {
    assert.equal(progressionAwardWire(null), undefined);
    assert.equal(
      progressionAwardWire(denied({ duplicatePrevented: true, awardedPlayerId: 'other' })),
      undefined,
    );
    assert.equal(
      progressionAwardWire(denied({ ownershipRejected: true, awardedPlayerId: 'owner' })),
      undefined,
    );
    assert.equal(progressionAwardWire(denied({ sourceMissing: true })), undefined);
    const wire = progressionAwardWire({
      granted: true,
      duplicatePrevented: false,
      ownershipRejected: false,
      sourceMissing: false,
      xpDelta: 100,
      totalXp: 100,
      previousLevel: 1,
      level: 2,
      frameTier: 'neutral',
      levelsGained: 1,
      snapshot: snapshotForXp(100),
      revision: 1,
      awardedPlayerId: 'p',
    });
    assert.deepEqual(wire, {
      xpDelta: 100,
      levelsGained: 1,
      level: 2,
      frameTier: 'neutral',
      totalXP: 100,
    });
  });

  it('progressionAwardWireForOfficialSeries returns undefined when flag off', async () => {
    resetProgressionSchemaProbe();
    const pool = { query: async () => ({ rows: [] }) } as never;
    const out = await progressionAwardWireForOfficialSeries(
      pool,
      'p',
      'series',
      { PZD_PLAYER_PROGRESSION_ENABLED: 'false' },
    );
    assert.equal(out, undefined);
  });
});