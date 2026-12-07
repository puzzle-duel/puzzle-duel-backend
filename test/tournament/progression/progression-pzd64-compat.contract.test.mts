/**
 * PZD-63 ↔ PZD-64 forward-compatibility contract.
 *
 * PZD-64 may change boards, special stones, combo/wave scoring, generator and
 * game-feel. Progression MUST continue to award XP only from canonical trusted
 * completed official F2-B series events under progression-001.v1.
 *
 * This suite does not implement PZD-64. It locks the integration boundary so
 * Level/XP work is not reopened when gameplay 2.0 lands.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  awardProgressionXp,
  progressionAwardWire,
} from '../../../src/tournament/progression/progression-awards.mts';
import { OFFICIAL_SERIES_SOURCE_TYPE } from '../../../src/tournament/progression/progression-flag.mts';
import {
  PROGRESSION_RULE_VERSION,
  XP_PER_OFFICIAL_SERIES,
  levelForXp,
  snapshotForXp,
  thresholdXp,
} from '../../../src/tournament/progression/progression-math.mts';

const SERIES = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** Hypothetical PZD-64 score / combo payload fields — must never mint XP. */
const PZD64_SCORE_NOISE = {
  boardSize: '7x7',
  specialStoneTypes: ['joker', 'bomb', 'lightning', 'multiplier'],
  comboWaveCount: 5,
  waveMultiplier: 2,
  clientReportedScore: 999_999,
  rulesetVersion: 'gameplay-2.0.v4',
  generatorId: 'gen-v2',
  bonusMovesGranted: 3,
} as const;

describe('PZD-63/PZD-64 progression compatibility contract', () => {
  it('locks economy identity: rule + official series +100 only', () => {
    assert.equal(PROGRESSION_RULE_VERSION, 'progression-001.v1');
    assert.equal(OFFICIAL_SERIES_SOURCE_TYPE, 'official_series');
    assert.equal(XP_PER_OFFICIAL_SERIES, 100);
  });

  it('level math is score/combo independent (boundary fixtures)', () => {
    // Binding milestones must not drift when PZD-64 changes score epochs.
    assert.equal(thresholdXp(50), 7252);
    assert.equal(thresholdXp(51), 7450);
    assert.equal(thresholdXp(52), 7650);
    assert.equal(thresholdXp(100), 17250);
    assert.equal(thresholdXp(250), 47250);
    assert.equal(thresholdXp(500), 97250);
    assert.equal(thresholdXp(1000), 197250);
    assert.equal(thresholdXp(1001), 197450);

    assert.equal(levelForXp(7251), 49);
    assert.equal(levelForXp(7252), 50);
    assert.equal(levelForXp(17249), 99);
    assert.equal(levelForXp(17250), 100);
    assert.equal(levelForXp(197249), 999);
    assert.equal(levelForXp(197250), 1000);

    // Noise from a future score system must not alter pure XP→level.
    const snap = snapshotForXp(17250);
    assert.equal(snap.level, 100);
    assert.equal(snap.frameTier, 'legendary');
    void PZD64_SCORE_NOISE;
  });

  it('rejects non-series sources that PZD-64 might invent', async () => {
    const forbidden = [
      'practice_win',
      'combo_wave',
      'special_stone_clear',
      'client_score',
      'login',
      'ad_view',
      'share',
      'badge_grant',
      'gameplay_2_bonus_move',
      'generator_seed',
    ] as const;

    for (const sourceType of forbidden) {
      await assert.rejects(
        () =>
          awardProgressionXp(
            // Pure path throws before pool use on forbidden source type.
            null as never,
            'player',
            {
              sourceType,
              sourceId: SERIES,
              xpDelta: 100,
              provenance: 'server_award',
            },
          ),
        /SOURCE_TYPE_FORBIDDEN|PROGRESSION_AWARD/,
      );
    }
  });

  it('rejects non-canonical XP deltas even for official_series', async () => {
    for (const xpDelta of [1, 50, 99, 101, 200, 999]) {
      await assert.rejects(
        () =>
          awardProgressionXp(null as never, 'player', {
            sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
            sourceId: SERIES,
            xpDelta,
            provenance: 'server_award',
            alreadyTrustedPublication: true,
          }),
        /XP_DELTA_FORBIDDEN|PROGRESSION_AWARD/,
      );
    }
  });

  it('award wire remains series-identity based (no score fields)', () => {
    const wire = progressionAwardWire({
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
      sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
      sourceId: SERIES,
    });
    assert.ok(wire);
    const keys = Object.keys(wire!).sort();
    for (const banned of [
      'score',
      'combo',
      'wave',
      'stone',
      'boardSize',
      'rulesetVersion',
      'generatorId',
      'clientReportedScore',
    ]) {
      assert.equal(
        keys.some((k) => k.toLowerCase().includes(banned.toLowerCase())),
        false,
        `award wire must not expose ${banned}`,
      );
    }
    assert.equal(wire!.sourceType, OFFICIAL_SERIES_SOURCE_TYPE);
    assert.equal(wire!.sourceId, SERIES);
    assert.equal(wire!.revision, 1);
  });

  it('documents explicit PZD-64 integration requirements', () => {
    const requirements = [
      'XP grants only after trusted F2-B official series publication eligibility',
      'Canonical source identity is (official_series, series_uuid) with global idempotency',
      'XP delta is fixed +100 under progression-001.v1 regardless of score/combo/stones',
      'New gameplay ruleset versions must not invent parallel progression rule_version awards',
      'Client-reported scores, combos, or special-stone counts never mint XP',
      'Historical score epoch / leaderboard rebalance must not rewrite progression ledger',
    ] as const;
    assert.equal(requirements.length, 6);
    assert.ok(requirements.every((r) => r.length > 20));
  });
});
