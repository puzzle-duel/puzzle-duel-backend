/**
 * PZD-56 badge award lifecycle against a real isolated PG.
 * Requires PZD_TEST_DATABASE_URL. Never targets pzd_staging / production.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { shiftUtcDate } from '../../../src/tournament/badges/badge-milestones.mts';
import {
  recordPracticeCompletionsAndEvaluate,
  reconcileLoyaltyAndUnstoppable,
  reconcileUnstoppableOccurrences,
  evaluateTournamentGuruForOfficialWeek,
} from '../../../src/tournament/badges/badge-evaluators.mts';
import { countAllLedgerAwards } from '../../../src/tournament/badges/badge-awards.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const describePg = databaseUrl ? describe : describe.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function assertIsolatedTestDatabase(name: string): void {
  if (!name || name === 'pzd_staging' || /(?:^|_)(?:prod|production|live|staging)(?:$|_)/i.test(name)) {
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${name}`);
  }
  if (!/^pzd_[a-z0-9_]*test[a-z0-9_]*$/i.test(name) && name !== 'pzd_ci') {
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${name}`);
  }
}

async function applyBadgeMigration(client: pg.PoolClient, dbName: string): Promise<void> {
  const escaped = dbName.replace(/'/g, "''");
  const sql = readFileSync(
    join(root, 'migrations/staging/0011_player_badge_awards.sql'),
    'utf8',
  )
    .replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${escaped}'`)
    .replace(/current_database\(\)='pzd_staging'/g, `current_database()='${escaped}'`);
  const ddlOnly = sql.replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
  await client.query(ddlOnly);
}

function completion(
  id: string,
  utcDate: string,
  ms = Date.parse(`${utcDate}T12:00:00.000Z`),
) {
  return {
    completionId: id,
    completedAtMs: ms,
    utcDate,
    difficulty: 'easy',
    rulesVersion: 'core-001.v3',
    generatorVersion: 'gen-001.v1',
  };
}

describePg('PZD-56 badge awards PostgreSQL lifecycle', () => {
  it('persisted unstoppable/guru semantics under late history and partial weeks', async (t) => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    const admin = await pool.connect();
    let dbName = '';
    try {
      const db = await admin.query<{ current_database: string }>('SELECT current_database()');
      dbName = db.rows[0]!.current_database;
      assertIsolatedTestDatabase(dbName);
      await admin.query('DROP TABLE IF EXISTS public.player_practice_completion CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.player_badge_award CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.badge_prestige_threshold CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.tournament_utc_daily_manifest CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.tournament_daily_series_completion CASCADE');
      await applyBadgeMigration(admin, dbName);
      await admin.query(`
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
      await admin.query(`
        CREATE TABLE public.tournament_utc_daily_manifest (
          utc_date date PRIMARY KEY,
          digest text NOT NULL
        )`);
    } finally {
      admin.release();
    }

    t.after(async () => {
      const c = await pool.connect();
      try {
        await c.query('DROP TABLE IF EXISTS public.player_practice_completion CASCADE');
        await c.query('DROP TABLE IF EXISTS public.player_badge_award CASCADE');
        await c.query('DROP TABLE IF EXISTS public.badge_prestige_threshold CASCADE');
        await c.query('DROP TABLE IF EXISTS public.tournament_utc_daily_manifest CASCADE');
        await c.query('DROP TABLE IF EXISTS public.tournament_daily_series_completion CASCADE');
      } finally {
        c.release();
        await pool.end();
      }
    });

    const playerId = randomUUID();

    // Days 2–8 → one occurrence; then day 1 must not inflate.
    const firstBatch = Array.from({ length: 7 }, (_, i) => {
      const day = shiftUtcDate('2026-11-02', i);
      return completion(`early-${i}`, day);
    });
    await recordPracticeCompletionsAndEvaluate(pool, playerId, firstBatch);
    let counts = await countAllLedgerAwards(pool, playerId);
    assert.equal(counts.get('unstoppable'), 1);

    await recordPracticeCompletionsAndEvaluate(pool, playerId, [
      completion('late-1', '2026-11-01'),
    ]);
    counts = await countAllLedgerAwards(pool, playerId);
    assert.equal(counts.get('unstoppable'), 1);

    // Repeated + concurrent-style reconciles stay idempotent.
    await Promise.all([
      reconcileUnstoppableOccurrences(pool, playerId),
      reconcileLoyaltyAndUnstoppable(pool, playerId),
    ]);
    counts = await countAllLedgerAwards(pool, playerId);
    assert.equal(counts.get('unstoppable'), 1);

    // 7 + miss + 7 = 2; fill gap later stays 2.
    const playerB = randomUUID();
    const interrupted = [
      ...Array.from({ length: 7 }, (_, i) =>
        completion(`a-${i}`, shiftUtcDate('2026-10-01', i)),
      ),
      ...Array.from({ length: 7 }, (_, i) =>
        completion(`b-${i}`, shiftUtcDate('2026-10-09', i)),
      ),
    ];
    await recordPracticeCompletionsAndEvaluate(pool, playerB, interrupted);
    counts = await countAllLedgerAwards(pool, playerB);
    assert.equal(counts.get('unstoppable'), 2);
    await recordPracticeCompletionsAndEvaluate(pool, playerB, [
      completion('gap', '2026-10-08'),
    ]);
    counts = await countAllLedgerAwards(pool, playerB);
    assert.equal(counts.get('unstoppable'), 2);

    // Conflicting duplicate completionId rejected; no partial commit.
    await assert.rejects(
      () =>
        recordPracticeCompletionsAndEvaluate(pool, playerId, [
          completion('conflict', '2026-11-20'),
          {
            ...completion('conflict', '2026-11-21'),
            completionId: 'conflict',
          },
        ]),
      (err: Error) => err.message === 'MALFORMED_REQUEST',
    );

    // Tournament Guru: partial week must not grant.
    const guruPlayer = randomUUID();
    await pool.query(
      `INSERT INTO tournament_utc_daily_manifest (utc_date, digest) VALUES ($1::date, $2)`,
      ['2026-11-16', 'd'.repeat(64)],
    );
    await pool.query(
      `INSERT INTO tournament_daily_series_completion
         (series_id, player_id, original_utc_date, claim_started_at_ms,
          completed_at_ms, manifest_digest, publication_idempotency_key, revision)
       VALUES ($1,$2,$3::date,$4,$5,$6,$7,1)`,
      [
        randomUUID(),
        guruPlayer,
        '2026-11-16',
        Date.parse('2026-11-16T08:00:00.000Z'),
        Date.parse('2026-11-16T09:00:00.000Z'),
        'd'.repeat(64),
        randomUUID(),
      ],
    );
    let guru = await evaluateTournamentGuruForOfficialWeek(
      pool,
      guruPlayer,
      '2026-11-16',
      { nowUtcDate: '2026-11-16' },
    );
    assert.equal(guru, null);

    // Incrementally publish remaining days; still incomplete player → no award.
    for (const d of [
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
    ]) {
      await pool.query(
        `INSERT INTO tournament_utc_daily_manifest (utc_date, digest) VALUES ($1::date, $2)
         ON CONFLICT DO NOTHING`,
        [d, 'd'.repeat(64)],
      );
    }
    guru = await evaluateTournamentGuruForOfficialWeek(
      pool,
      guruPlayer,
      '2026-11-16',
      { nowUtcDate: '2026-11-22' },
    );
    assert.equal(guru, null);

    // Complete all official week days (catch-up ok).
    for (const d of [
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
    ]) {
      await pool.query(
        `INSERT INTO tournament_daily_series_completion
           (series_id, player_id, original_utc_date, claim_started_at_ms,
            completed_at_ms, manifest_digest, publication_idempotency_key, revision)
         VALUES ($1,$2,$3::date,$4,$5,$6,$7,1)`,
        [
          randomUUID(),
          guruPlayer,
          d,
          Date.parse(`${d}T08:00:00.000Z`),
          Date.parse('2026-11-23T15:00:00.000Z'),
          'd'.repeat(64),
          randomUUID(),
        ],
      );
    }
    guru = await evaluateTournamentGuruForOfficialWeek(
      pool,
      guruPlayer,
      '2026-11-16',
      { nowUtcDate: '2026-11-23' },
    );
    assert.ok(guru?.granted);
    assert.equal(guru?.evidenceKey, 'tournament_guru:week:2026-W47');

    // Idempotent repeated evaluation.
    const again = await evaluateTournamentGuruForOfficialWeek(
      pool,
      guruPlayer,
      '2026-11-18',
      { nowUtcDate: '2026-11-23' },
    );
    assert.equal(again?.granted, false);
    assert.equal(again?.duplicatePrevented, true);
  });
});
