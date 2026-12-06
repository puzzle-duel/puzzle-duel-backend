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
import {
  assertCanonicalSeriesUuid,
  canonicalizeSeriesUuid,
} from '../../../src/tournament/progression/progression-uuid.mts';

const SERIES = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function granted(
  extras: Partial<ProgressionAwardResult> = {},
): ProgressionAwardResult {
  return {
    granted: true,
    duplicatePrevented: false,
    ownershipRejected: false,
    sourceMissing: false,
    trustRejected: false,
    xpDelta: 100,
    totalXp: 100,
    previousLevel: 1,
    level: 2,
    frameTier: 'neutral',
    levelsGained: 1,
    snapshot: snapshotForXp(100),
    revision: 1,
    awardedPlayerId: 'p',
    sourceType: 'official_series',
    sourceId: SERIES,
    ...extras,
  };
}

function denied(
  extras: Partial<ProgressionAwardResult> = {},
): ProgressionAwardResult {
  return {
    granted: false,
    duplicatePrevented: false,
    ownershipRejected: false,
    sourceMissing: false,
    trustRejected: false,
    xpDelta: 0,
    totalXp: 0,
    previousLevel: 1,
    level: 1,
    frameTier: 'neutral',
    levelsGained: 0,
    snapshot: snapshotForXp(0),
    revision: 0,
    awardedPlayerId: null,
    sourceType: 'official_series',
    sourceId: SERIES,
    ...extras,
  };
}

describe('PZD-63 progression awards (pure)', () => {
  it('feature flag defaults OFF', () => {
    assert.equal(playerProgressionEnabled({}), false);
    assert.equal(playerProgressionEnabled({ PZD_PLAYER_PROGRESSION_ENABLED: 'false' }), false);
    assert.equal(playerProgressionEnabled({ PZD_PLAYER_PROGRESSION_ENABLED: 'true' }), true);
  });

  it('canonicalizes equivalent UUID spellings', () => {
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    assert.equal(canonicalizeSeriesUuid(upper), SERIES);
    assert.equal(assertCanonicalSeriesUuid(` ${upper} `), SERIES);
    assert.equal(canonicalizeSeriesUuid('not-a-uuid'), null);
  });

  it('advisory keys are stable non-zero int4 pairs', () => {
    const [a, b] = progressionAdvisoryKeys('player-1');
    const [a2, b2] = progressionAdvisoryKeys('player-1');
    assert.equal(a, a2);
    assert.equal(b, b2);
    assert.notEqual(a, 0);
    assert.notEqual(b, 0);

    const [s1, s2] = progressionSourceAdvisoryKeys('official_series', SERIES);
    const [s1b, s2b] = progressionSourceAdvisoryKeys('official_series', SERIES);
    assert.equal(s1, s1b);
    assert.equal(s2, s2b);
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

  it('progressionAwardWire emits canonical receipt only when granted', () => {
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
    assert.equal(progressionAwardWire(denied({ trustRejected: true })), undefined);

    const wire = progressionAwardWire(granted());
    assert.deepEqual(wire, {
      granted: true,
      sourceType: 'official_series',
      sourceId: SERIES,
      xpDelta: 100,
      previousLevel: 1,
      awardedLevel: 2,
      levelsGained: 1,
      awardedTotalXP: 100,
      frameTier: 'neutral',
      revision: 1,
      ruleVersion: 'progression-001.v1',
    });
  });

  it('progressionAwardWireForOfficialSeries returns undefined when flag off', async () => {
    resetProgressionSchemaProbe();
    const pool = { query: async () => ({ rows: [] }) } as never;
    const out = await progressionAwardWireForOfficialSeries(
      pool,
      'p',
      SERIES,
      { PZD_PLAYER_PROGRESSION_ENABLED: 'false' },
    );
    assert.equal(out, undefined);
  });
});
