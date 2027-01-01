import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  projectionDigest,
  readLeagueSummit,
  refreshSummitTier,
  summitQueryRejected,
  LeagueReadError,
} from '../../../src/tournament/league/league-store.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ADMIN_URL = process.env.PZD_TEST_DATABASE_URL ?? 'postgresql://pzd:pzd@127.0.0.1:55432/postgres';

function isolatedSql(dbName: string): string {
  return readFileSync(join(root, 'migrations/staging/0018_adaptive_league_engine.sql'), 'utf8')
    .replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${dbName}'`)
    .replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
}

async function insertScore(
  pool: pg.Pool,
  playerId: string,
  score: number,
  index: number,
): Promise<void> {
  const seriesId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
  const seal = `seal-${index}`;
  const digest = projectionDigest({
    seriesId,
    playerId,
    originalUtcDate: '2026-12-21',
    scoreAll: score,
    provenanceSeal: seal,
  });
  await pool.query(
    `INSERT INTO league_verified_score_projection (
        series_id, player_id, original_utc_date, week_start, score_all,
        score_easy, score_medium, score_hard, on_time_awarded,
        provenance_seal, projection_digest, written_at_ms
      ) VALUES ($1::uuid,$2,'2026-12-21','2026-12-21',$3,1,1,1,TRUE,$4,$5,1)`,
    [seriesId, playerId, score, seal, digest],
  );
  await pool.query(
    `INSERT INTO league_weekly_score_projection (
        season_id, player_id, group_id, total_score, series_count, projection_digest, updated_at_ms
      ) VALUES ('s1',$1,(SELECT group_id FROM league_player_membership WHERE season_id='s1' AND player_id=$1),$2,1,$3,1)`,
    [playerId, score, digest],
  );
}

test('summit rejects client tier and pagination params and stays read-only', () => {
  assert.equal(summitQueryRejected(new URL('https://example.test/v1/tournament/league/summit')), false);
  assert.equal(
    summitQueryRejected(new URL('https://example.test/v1/tournament/league/summit?tier=gold')),
    true,
  );
  assert.equal(
    summitQueryRejected(new URL('https://example.test/v1/tournament/league/summit?cursor=abc')),
    true,
  );
});

test('summit reads at most 20 players from the highest populated active tier', async (t) => {
  const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
  const dbName = 'pzd_league_summit_test';
  t.after(async () => {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
  } catch (error) {
    t.skip(`PostgreSQL unavailable: ${String(error)}`);
    return;
  }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  pool.on('error', () => undefined);
  t.after(async () => {
    await pool.end();
  });

  await pool.query(isolatedSql(dbName));
  await pool.query(
    `INSERT INTO league_policy_version (
        policy_id, rule_version, open_main_leagues, subdivision_count,
        nothingness_open, nothingness_quota, owner_approved, created_at_ms
      ) VALUES ('p1','league-001.v1', ARRAY['iron','bronze','silver'], 1, FALSE, 0, TRUE, 1)`,
  );
  await pool.query(
    `INSERT INTO league_season (
        season_id, week_start, policy_id, state, lottery_commitment, created_at_ms
      ) VALUES ('s1','2026-12-21','p1','OPEN', $1, 1)`,
    ['ab'.repeat(32)],
  );
  await pool.query(
    `INSERT INTO league_competition_group (season_id, group_id, tier_index, league_id, division, capacity)
     VALUES ('s1','g-iron',0,'iron',0,20), ('s1','g-silver',2,'silver',0,15), ('s1','g-silver-2',2,'silver',0,15)`,
  );

  const empty = await readLeagueSummit(pool, 'iron-0', null);
  assert.equal(empty.summit, null);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.engineReplayCount, 0);

  for (let i = 0; i < 3; i++) {
    await pool.query(
      `INSERT INTO league_player_membership (
          season_id, player_id, tier_index, group_id, league_id, division, inactive_streak, assigned_at_ms
        ) VALUES ('s1',$1,0,'g-iron','iron',0,0,1)`,
      [`iron-${i}`],
    );
    await insertScore(pool, `iron-${i}`, 50 - i, i);
  }
  await pool.query(
    `INSERT INTO league_player_membership (
        season_id, player_id, tier_index, group_id, league_id, division, inactive_streak, assigned_at_ms
      ) VALUES ('s1','silver-empty',2,'g-silver','silver',0,0,1)`,
  );

  const ironOnly = await readLeagueSummit(pool, 'iron-0', null);
  assert.equal((ironOnly.summit as { leagueId: string }).leagueId, 'iron');
  assert.equal((ironOnly.rows as unknown[]).length, 3);

  for (let i = 0; i < 21; i++) {
    const playerId = `silver-${i}`;
    await pool.query(
      `INSERT INTO league_player_membership (
          season_id, player_id, tier_index, group_id, league_id, division, inactive_streak, assigned_at_ms
        ) VALUES ('s1',$1,2,$2,'silver',0,0,1)`,
      [playerId,i<14?'g-silver':'g-silver-2'],
    );
    await insertScore(pool, playerId, i>=18?182:200-i, 10+i);
    if(i===0){
      await refreshSummitTier(pool,'s1',2);
      const onlyHigher=await readLeagueSummit(pool,'iron-0',null);
      assert.deepEqual((onlyHigher.rows as Array<{playerId:string}>).map(row=>row.playerId),['silver-0']);
      assert.equal(onlyHigher.nextCursor,null);
    }
  }
  await refreshSummitTier(pool, 's1', 2);

  const before = await pool.query(`SELECT COUNT(*)::int AS n FROM league_player_membership`);
  const first = await readLeagueSummit(pool, 'silver-0', null);
  assert.equal((first.summit as { leagueId: string }).leagueId, 'silver');
  assert.equal((first.rows as unknown[]).length, 20);
  assert.equal(first.nextCursor,null);
  assert.equal((first.summit as {eligibleCount:number}).eligibleCount,21);
  const rows=first.rows as Array<{playerId:string;rank:number;score:number}>;
  assert.deepEqual(rows.slice(-2).map(row=>row.rank),[19,19]);
  assert.deepEqual(rows.slice(-2).map(row=>row.playerId),['silver-18','silver-19']);
  assert.equal((first.rows as Array<{ rank: number }>)[0]!.rank, 1);
  await assert.rejects(()=>readLeagueSummit(pool,'silver-0','legacy-cursor'),
    error=>error instanceof LeagueReadError&&error.code==='MALFORMED_REQUEST');
  const after = await pool.query(`SELECT COUNT(*)::int AS n FROM league_player_membership`);
  assert.equal(Number(after.rows[0]!.n), Number(before.rows[0]!.n));

  await pool.query('SET enable_seqscan = off');
  const plan = await pool.query(
    `EXPLAIN SELECT m.player_id, w.total_score
       FROM league_player_membership m
       JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = 's1' AND m.tier_index = 2 AND w.series_count > 0
      ORDER BY w.total_score DESC, m.player_id ASC
      LIMIT 20`,
  );
  const planText = plan.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
  assert.match(planText, /league_membership_tier_idx|Index Scan|Bitmap|Nested Loop/);
  await pool.query('SET enable_seqscan = on');

  await refreshSummitTier(pool, 's1', 3);
  const latest=await readLeagueSummit(pool,'silver-20',null);
  assert.equal((latest.rows as Array<{self:boolean}>).some(row=>row.self),false);
  assert.equal(latest.nextCursor,null);

  await pool.query(
    `UPDATE league_verified_score_projection SET score_all = 999 WHERE player_id = 'silver-0'`,
  );
  await assert.rejects(
    () => readLeagueSummit(pool, 'silver-0', null),
    (error: unknown) => error instanceof LeagueReadError && error.code === 'PROJECTION_TAMPERED',
  );
});

