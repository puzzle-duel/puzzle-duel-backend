import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assertProgressionLiveActivationReady,
  playerProgressionEnabled,
  progressionLiveSinceMs,
} from '../../../src/tournament/progression/progression-flag.mts';
import { summarizeLiveRecoveryBatch } from '../../../src/tournament/progression/progression-live-recovery.mts';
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

  it('LIVE_SINCE fence fails closed on absent, zero, or invalid values', () => {
    assert.equal(progressionLiveSinceMs({}), null);
    assert.equal(progressionLiveSinceMs({ PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: '' }), null);
    assert.equal(progressionLiveSinceMs({ PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: '0' }), null);
    assert.equal(progressionLiveSinceMs({ PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: '-1' }), null);
    assert.equal(progressionLiveSinceMs({ PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: '1.5' }), null);
    assert.equal(progressionLiveSinceMs({ PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: '1700000000000' }), 1_700_000_000_000);
  });

  it('activation preflight requires flag ON and positive LIVE_SINCE', () => {
    assert.equal(assertProgressionLiveActivationReady({}).ok, false);
    assert.equal(
      assertProgressionLiveActivationReady({
        PZD_PLAYER_PROGRESSION_ENABLED: 'true',
      }).ok,
      false,
    );
    assert.equal(
      assertProgressionLiveActivationReady({
        PZD_PLAYER_PROGRESSION_ENABLED: 'true',
        PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: '0',
      }).ok,
      false,
    );
    const ready = assertProgressionLiveActivationReady({
      PZD_PLAYER_PROGRESSION_ENABLED: 'true',
      PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: '1700000000000',
    });
    assert.equal(ready.ok, true);
    if (ready.ok) assert.equal(ready.liveSinceMs, 1_700_000_000_000);
  });

  it('batch diagnostic summary omits raw series identifiers', () => {
    const summary = summarizeLiveRecoveryBatch({
      scanned: 2,
      granted: 1,
      duplicates: 0,
      deferred: 0,
      cleared: 1,
      quarantined: 1,
      enqueuedFromFence: 0,
      outcomes: [
        { seriesId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', outcome: 'granted' },
        { seriesId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', outcome: 'quarantined' },
      ],
    });
    const encoded = JSON.stringify(summary);
    assert.equal(summary.code, 'progression_live_recovery_batch');
    assert.equal(summary.outcomeCounts.granted, 1);
    assert.equal(summary.outcomeCounts.quarantined, 1);
    assert.equal(encoded.includes('aaaaaaaa'), false);
    assert.equal(encoded.includes('bbbbbbbb'), false);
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
    assert.equal(pub.level, priv.level);
    assert.equal(pub.frameTier, priv.frameTier);
    assert.equal(priv.totalXP, xp);
    assert.equal(priv.revision, 2);
    assert.ok(priv.revision >= 1);
  });

  it('successful no-row projects Level 1 / 0 XP / revision 0 without inventing awards', () => {
    const initial = privateProgressionProjection(null);
    assert.equal(initial.level, 1);
    assert.equal(initial.totalXP, 0);
    assert.equal(initial.xpIntoLevel, 0);
    assert.equal(initial.xpRequiredForNextLevel, 100);
    assert.equal(initial.frameTier, 'neutral');
    assert.equal(initial.revision, 0);
    assert.equal(initial.ruleVersion, 'progression-001.v1');
    const pub = publicProgressionProjection(0);
    assert.equal(pub.level, 1);
    assert.equal(pub.frameTier, 'neutral');
  });

  it('initial fixture matches private/public no-row projection (client parity)', async () => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = await readFile(
      join(here, 'fixtures/progression_initial_no_row.v1.json'),
      'utf8',
    );
    const fixture = JSON.parse(raw) as {
      privateProgression: ReturnType<typeof privateProgressionProjection>;
      publicProgression: ReturnType<typeof publicProgressionProjection>;
    };
    assert.deepEqual(privateProgressionProjection(null), fixture.privateProgression);
    assert.deepEqual(publicProgressionProjection(0), fixture.publicProgression);
  });

  it('flag default OFF is distinct from no-row projection path', () => {
    assert.equal(playerProgressionEnabled({}), false);
    assert.equal(
      playerProgressionEnabled({ PZD_PLAYER_PROGRESSION_ENABLED: 'true' }),
      true,
    );
    assert.equal(privateProgressionProjection(null).revision, 0);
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
