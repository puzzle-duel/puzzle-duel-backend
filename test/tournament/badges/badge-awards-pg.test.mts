/**
 * PZD-56 badge award lifecycle + practice sync against a real isolated PG.
 * Requires PZD_TEST_DATABASE_URL. Never targets pzd_staging / production.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  nonOverlappingSevenDayWindows,
  shiftUtcDate,
} from '../../../src/tournament/badges/badge-milestones.mts';
import {
  recordPracticeCompletionsAndEvaluate,
  reconcileLoyaltyAndUnstoppable,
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
  it('derives loyalty/practice_master/unstoppable; rejects arbitrary award keys via completions-only API', async (t) => {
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
      // Activity load always joins tournament completions — provide empty table.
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

    // Completions-only API: non-array / award-key shaped payloads cannot grant.
    await assert.rejects(
      () =>
        recordPracticeCompletionsAndEvaluate(
          pool,
          playerId,
          {
            evidence: [{ badgeId: 'champion', evidenceKey: 'forged' }],
          } as unknown,
        ),
      (err: Error) => err.message === 'MALFORMED_REQUEST',
    );

    // Batch of 7 consecutive days → 7 loyalty + 1 unstoppable; 10th game → practice master.
    const batch = Array.from({ length: 10 }, (_, i) => {
      const day = shiftUtcDate('2026-11-01', Math.min(i, 6));
      return completion(`c-${i}`, day);
    });
    const first = await recordPracticeCompletionsAndEvaluate(pool, playerId, batch);
    assert.ok(first.insertedCompletions >= 7);
    assert.ok(first.awardsGranted >= 8); // 7 loyalty + unstoppable + practice_master

    const counts = await countAllLedgerAwards(pool, playerId);
    assert.equal(counts.get('loyalty'), 7);
    assert.equal(counts.get('unstoppable'), 1);
    assert.equal(counts.get('practice_master'), 1);
    assert.equal(counts.get('champion') ?? 0, 0);

    // Idempotent reconciliation — no duplicate awards.
    const again = await reconcileLoyaltyAndUnstoppable(pool, playerId);
    assert.equal(again.every((a) => a.duplicatePrevented || !a.granted), true);
    const counts2 = await countAllLedgerAwards(pool, playerId);
    assert.equal(counts2.get('loyalty'), 7);
    assert.equal(counts2.get('unstoppable'), 1);

    // 7 + miss + 7 → second unstoppable window.
    const secondWeek = Array.from({ length: 7 }, (_, i) => {
      const day = shiftUtcDate('2026-11-09', i);
      return completion(`w2-${i}`, day);
    });
    await recordPracticeCompletionsAndEvaluate(pool, playerId, secondWeek);
    const counts3 = await countAllLedgerAwards(pool, playerId);
    assert.equal(counts3.get('unstoppable'), 2);
    assert.equal(
      nonOverlappingSevenDayWindows([
        ...Array.from({ length: 7 }, (_, i) => shiftUtcDate('2026-11-01', i)),
        ...Array.from({ length: 7 }, (_, i) => shiftUtcDate('2026-11-09', i)),
      ]).length,
      2,
    );

    // Duplicate completion id → no extra practice master from same insert.
    const dup = await recordPracticeCompletionsAndEvaluate(pool, playerId, [
      completion('c-0', '2026-11-01'),
    ]);
    assert.equal(dup.insertedCompletions, 0);

    // Mismatched utcDate vs completedAtMs rejected.
    await assert.rejects(
      () =>
        recordPracticeCompletionsAndEvaluate(pool, playerId, [
          {
            completionId: 'bad-date',
            completedAtMs: Date.parse('2026-11-20T12:00:00.000Z'),
            utcDate: '2026-11-19',
            difficulty: 'easy',
            rulesVersion: 'core-001.v3',
            generatorVersion: 'gen-001.v1',
          },
        ]),
      (err: Error) => err.message === 'MALFORMED_REQUEST',
    );

    // Tournament Guru: manifests define required days (not hardcoded 7).
    // Official week has only 3 manifest days.
    for (const d of ['2026-11-16', '2026-11-17', '2026-11-18']) {
      await pool.query(
        `INSERT INTO tournament_utc_daily_manifest (utc_date, digest) VALUES ($1::date, $2)
         ON CONFLICT DO NOTHING`,
        [d, 'd'.repeat(64)],
      );
    }
    // Incomplete → no guru.
    let guru = await evaluateTournamentGuruForOfficialWeek(
      pool,
      playerId,
      '2026-11-16',
    );
    assert.equal(guru, null);

    for (const d of ['2026-11-16', '2026-11-17', '2026-11-18']) {
      await pool.query(
        `INSERT INTO tournament_daily_series_completion
           (series_id, player_id, original_utc_date, claim_started_at_ms,
            completed_at_ms, manifest_digest, publication_idempotency_key, revision)
         VALUES ($1,$2,$3::date,$4,$5,$6,$7,1)`,
        [
          randomUUID(),
          playerId,
          d,
          Date.parse(`${d}T08:00:00.000Z`),
          // Completed "today" — activity day must NOT invent original_utc_date.
          Date.parse('2026-11-28T15:00:00.000Z'),
          'd'.repeat(64),
          randomUUID(),
        ],
      );
    }
    guru = await evaluateTournamentGuruForOfficialWeek(pool, playerId, '2026-11-16');
    assert.ok(guru?.granted);
    assert.equal(guru?.evidenceKey, 'tournament_guru:week:2026-W47');

    // Activity reconciliation uses completed_at UTC day (2026-11-28), not original dates.
    await reconcileLoyaltyAndUnstoppable(pool, playerId);
    const afterTournament = await countAllLedgerAwards(pool, playerId);
    assert.ok((afterTournament.get('loyalty') ?? 0) >= 8); // includes 2026-11-28
    assert.equal(afterTournament.get('tournament_guru'), 1);
  });
});
