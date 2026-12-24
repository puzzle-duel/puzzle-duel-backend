/**
 * PZD-78 Champion / Rising Star awards from FINAL league rows only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { awardFinalizedLeagueBadges } from '../../../src/tournament/badges/league-badge-awards.mts';
import { countBadgeAwards } from '../../../src/tournament/badges/badge-awards.mts';
import {
  CELESTIAL_PRACTICE_GENERATOR,
  CELESTIAL_PRACTICE_RULES,
  validatePracticeCompletionInput,
} from '../../../src/tournament/badges/badge-milestones.mts';
import { recordPracticeCompletionsAndEvaluate } from '../../../src/tournament/badges/badge-evaluators.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const describePg = databaseUrl ? describe : describe.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function isolatedSql(file: string, dbName: string): string {
  return readFileSync(join(root, file), 'utf8')
    .replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${dbName}'`)
    .replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
}

describe('PZD-78 practice pair allowlist', () => {
  it('accepts legacy and celestial pairs and rejects crossed pairs', () => {
    const now = Date.parse('2026-12-20T12:00:00.000Z');
    const base = {
      completionId: 'c1',
      completedAtMs: now,
      utcDate: '2026-12-20',
      difficulty: 'easy',
    };
    assert.equal(
      validatePracticeCompletionInput(
        { ...base, rulesVersion: 'core-001.v3', generatorVersion: 'gen-001.v1' },
        { nowMs: now },
      ).generatorVersion,
      'gen-001.v1',
    );
    assert.equal(
      validatePracticeCompletionInput(
        {
          ...base,
          rulesVersion: CELESTIAL_PRACTICE_RULES,
          generatorVersion: CELESTIAL_PRACTICE_GENERATOR,
        },
        { nowMs: now },
      ).rulesVersion,
      CELESTIAL_PRACTICE_RULES,
    );
    assert.throws(
      () =>
        validatePracticeCompletionInput(
          {
            ...base,
            rulesVersion: CELESTIAL_PRACTICE_RULES,
            generatorVersion: 'gen-001.v1',
          },
          { nowMs: now },
        ),
      /MALFORMED_REQUEST/,
    );
    assert.throws(
      () =>
        validatePracticeCompletionInput(
          {
            ...base,
            rulesVersion: 'core-001.v3',
            generatorVersion: CELESTIAL_PRACTICE_GENERATOR,
          },
          { nowMs: now },
        ),
      /MALFORMED_REQUEST/,
    );
  });
});

describePg('PZD-78 finalized league badge awards', () => {
  it('awards champion and rising star once from FINAL results', async (t) => {
    const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const dbName = 'pzd_league_badge_test';
    t.after(async () => {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end();
    });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(databaseUrl!);
    url.pathname = `/${dbName}`;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    pool.on('error', () => undefined);
    t.after(async () => {
      await pool.end();
    });

    await pool.query(isolatedSql('migrations/staging/0011_player_badge_awards.sql', dbName));
    await pool.query(isolatedSql('migrations/staging/0018_adaptive_league_engine.sql', dbName));
    await pool.query(`
      CREATE TABLE public.tournament_daily_series_completion (
        series_id uuid PRIMARY KEY,
        player_id text NOT NULL,
        original_utc_date date NOT NULL,
        claim_started_at_ms bigint NOT NULL,
        completed_at_ms bigint NOT NULL,
        manifest_digest text NOT NULL,
        publication_idempotency_key text NOT NULL,
        revision int NOT NULL
      )`);
    await pool.query(
      `INSERT INTO league_policy_version (
          policy_id, rule_version, open_main_leagues, subdivision_count,
          nothingness_open, nothingness_quota, owner_approved, created_at_ms
        ) VALUES ('p1','league-001.v1', ARRAY['iron','bronze'], 1, FALSE, 0, TRUE, 1)`,
    );
    await pool.query(
      `INSERT INTO league_season (
          season_id, week_start, policy_id, state, lottery_commitment, settlement_id, created_at_ms
        ) VALUES
          ('open-week','2026-12-07','p1','OPEN', $1, NULL, 1),
          ('final-week','2026-12-14','p1','FINAL', $1, '22222222-2222-4222-8222-222222222222', 1)`,
      ['ab'.repeat(32)],
    );

    async function insertResult(input: {
      seasonId: string;
      playerId: string;
      groupId: string;
      rank: number;
      zone: string;
      fromTier: number;
      toTier: number;
      kind: string;
    }) {
      await pool.query(
        `INSERT INTO league_season_result (
            season_id, player_id, group_id, weekly_score, competition_rank, zone,
            from_tier_index, to_tier_index, movement_kind
          ) VALUES ($1,$2,$3,10,$4,$5,$6,$7,$8)`,
        [
          input.seasonId,
          input.playerId,
          input.groupId,
          input.rank,
          input.zone,
          input.fromTier,
          input.toTier,
          input.kind,
        ],
      );
      await pool.query(
        `INSERT INTO league_movement_journal (
            season_id, player_id, from_tier_index, to_tier_index, movement_kind, recorded_at_ms
          ) VALUES ($1,$2,$3,$4,$5,1)`,
        [input.seasonId, input.playerId, input.fromTier, input.toTier, input.kind],
      );
    }

    await insertResult({
      seasonId: 'final-week',
      playerId: 'champ',
      groupId: 'g-iron',
      rank: 1,
      zone: 'promote',
      fromTier: 0,
      toTier: 1,
      kind: 'promote',
    });
    await insertResult({
      seasonId: 'final-week',
      playerId: 'stay',
      groupId: 'g-iron',
      rank: 2,
      zone: 'stay',
      fromTier: 0,
      toTier: 0,
      kind: 'stay',
    });
    await insertResult({
      seasonId: 'final-week',
      playerId: 'down',
      groupId: 'g-bronze',
      rank: 4,
      zone: 'relegate',
      fromTier: 1,
      toTier: 0,
      kind: 'relegate',
    });
    await insertResult({
      seasonId: 'final-week',
      playerId: 'idle',
      groupId: 'g-iron',
      rank: 1,
      zone: 'inactive',
      fromTier: 0,
      toTier: 0,
      kind: 'stay',
    });

    const first = await awardFinalizedLeagueBadges(pool);
    assert.equal(first.championGranted, 1);
    assert.equal(first.risingStarGranted, 1);
    assert.equal(await countBadgeAwards(pool, 'champ', 'champion'), 1);
    assert.equal(await countBadgeAwards(pool, 'champ', 'rising_star'), 1);
    assert.equal(await countBadgeAwards(pool, 'stay', 'champion'), 0);
    assert.equal(await countBadgeAwards(pool, 'stay', 'rising_star'), 0);
    assert.equal(await countBadgeAwards(pool, 'down', 'rising_star'), 0);
    assert.equal(await countBadgeAwards(pool, 'idle', 'champion'), 0);

    const again = await awardFinalizedLeagueBadges(pool);
    assert.equal(again.championGranted, 0);
    assert.equal(again.risingStarGranted, 0);
    assert.equal(await countBadgeAwards(pool, 'champ', 'champion'), 1);
    assert.equal(await countBadgeAwards(pool, 'champ', 'rising_star'), 1);

    await insertResult({
      seasonId: 'final-week',
      playerId: 'retry',
      groupId: 'g-retry',
      rank: 1,
      zone: 'stay',
      fromTier: 1,
      toTier: 1,
      kind: 'stay',
    });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await awardFinalizedLeagueBadges(client, { playerId: 'retry' });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    assert.equal(await countBadgeAwards(pool, 'retry', 'champion'), 0);
    const retried = await awardFinalizedLeagueBadges(pool, { playerId: 'retry' });
    assert.equal(retried.championGranted, 1);
    assert.equal(await countBadgeAwards(pool, 'retry', 'champion'), 1);

    const openOnly = await awardFinalizedLeagueBadges(pool, { seasonId: 'open-week' });
    assert.equal(openOnly.championGranted, 0);
    assert.equal(openOnly.risingStarGranted, 0);

    const now = Date.now();
    const completions = Array.from({ length: 10 }, (_, i) => ({
      completionId: `celestial-${i}`,
      completedAtMs: now - i * 1000,
      utcDate: new Date(now - i * 1000).toISOString().slice(0, 10),
      difficulty: 'easy',
      rulesVersion: CELESTIAL_PRACTICE_RULES,
      generatorVersion: CELESTIAL_PRACTICE_GENERATOR,
    }));
    const celestial = await recordPracticeCompletionsAndEvaluate(
      pool,
      'practice-player',
      completions,
    );
    assert.equal(celestial.practiceMasterEarnedCount, 1);
    const replay = await recordPracticeCompletionsAndEvaluate(
      pool,
      'practice-player',
      completions,
    );
    assert.equal(replay.practiceMasterEarnedCount, 1);
    assert.equal(replay.insertedCompletions, 0);
  });
});
