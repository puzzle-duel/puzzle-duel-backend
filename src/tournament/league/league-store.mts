/**
 * PZD-71 league persistence, verified score projection, group reads, settlement.
 *
 * League GET never calls F2-C global ranking and never replays gameplay.
 * League is permanent. Unverifiable projections fail closed; the legacy
 * leaderboard JSON remains version-compatible.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { utcWeekMondayMs } from '../claims/hard-cutoff.mts';
import { authorizePublishedSeries } from '../results/f2b-publication.mts';
import { CertifiedResultAuthorityCandidate } from '../results/verified-evidence-certificate.mts';
import {
  assignBalancedGroups,
  settleLeagueSeason,
  type LeaguePlayerSnapshot,
} from './adaptive-league-engine.mts';
import { awardFinalizedLeagueBadges } from '../badges/league-badge-awards.mts';
import {
  LEAGUE_RULE_VERSION,
  buildPinnedPolicy,
  type LeagueId,
  type MainLeagueId,
  type PinnedLeaguePolicy,
} from './league-policy.mts';

export type Queryable = {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
};

export const LEAGUE_GROUP_ROW_LIMIT = 20;

export class LeagueReadError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function weekStartUtc(dateUtc: string): string {
  const ms = Date.parse(`${dateUtc}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) throw new LeagueReadError('INVALID_UTC_DATE');
  return new Date(utcWeekMondayMs(ms)).toISOString().slice(0, 10);
}

export function projectionDigest(input: {
  seriesId: string;
  playerId: string;
  originalUtcDate: string;
  scoreAll: number;
  provenanceSeal: string;
}): string {
  return createHash('sha256')
    .update(
      `${input.seriesId}|${input.playerId}|${input.originalUtcDate}|${input.scoreAll}|${input.provenanceSeal}`,
    )
    .digest('hex');
}

export async function leagueSchemaReady(db: Queryable): Promise<boolean> {
  const result = await db.query(`SELECT to_regclass('public.league_season') AS rel`);
  return result.rows[0]?.rel != null;
}

export async function enqueueLeagueProjectionInTx(
  client: Queryable,
  seriesId: string,
  playerId: string,
  nowMs: number,
): Promise<void> {
  if (!(await leagueSchemaReady(client))) return;
  await client.query('SAVEPOINT pzd71_league_projection');
  try {
    await client.query(
      `INSERT INTO league_score_projection_outbox (series_id, player_id, enqueued_at_ms)
       VALUES ($1::uuid, $2, $3)
       ON CONFLICT (series_id) DO NOTHING`,
      [seriesId, playerId, nowMs],
    );
    await client.query('RELEASE SAVEPOINT pzd71_league_projection');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT pzd71_league_projection');
  }
}

function isPool(db: Queryable): db is pg.Pool {
  return typeof (db as pg.Pool).connect === 'function' && typeof (db as pg.Pool).totalCount === 'number';
}

export async function writeVerifiedLeagueProjection(
  db: Queryable,
  seriesId: string,
  provenanceKey: string = process.env.PZD_F2B_PROVENANCE_KEY ?? '',
  testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate,
): Promise<'written' | 'duplicate' | 'rejected' | 'deferred'> {
  if(testOnlyCertificateAuthorityCandidate &&
    !(testOnlyCertificateAuthorityCandidate instanceof CertifiedResultAuthorityCandidate))throw new Error('CERTIFICATE_TEST_ONLY_REQUIRED');
  if (!isPool(db)) return writeVerifiedLeagueProjectionInTx(db, seriesId, provenanceKey,testOnlyCertificateAuthorityCandidate);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const outcome = await writeVerifiedLeagueProjectionInTx(client, seriesId, provenanceKey,testOnlyCertificateAuthorityCandidate);
    await client.query('COMMIT');
    return outcome;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // The transaction may already be aborted.
    }
    throw error;
  } finally {
    client.release();
  }
}

async function writeVerifiedLeagueProjectionInTx(
  db: Queryable,
  seriesId: string,
  provenanceKey: string,
  testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate,
): Promise<'written' | 'duplicate' | 'rejected' | 'deferred'> {
  const certified=testOnlyCertificateAuthorityCandidate
    ? await testOnlyCertificateAuthorityCandidate.readOne(db as pg.Pool,seriesId):null;
  if(testOnlyCertificateAuthorityCandidate&&!certified)return 'rejected';
  const authorized=testOnlyCertificateAuthorityCandidate
    ? certified!.result : await authorizePublishedSeries(db as pg.Pool,seriesId,provenanceKey);
  if (!authorized.authorized) return 'rejected';
  const playerId=authorized.playerId;
  const originalUtcDate=authorized.originalUtcDate;
  const weekStart=weekStartUtc(originalUtcDate);
  const scoreAll=authorized.all;
  let seal:string;
  if(certified){
    // Certificate binds the provenance seal and all six individual scores
    // in the same SQL snapshot. No full engine replay or second score read.
    seal=certified.provenanceSeal;
  }else{
    const proof = await db.query(
      `SELECT c.series_id::text AS series_id,
              c.player_id,
              c.original_utc_date::text AS original_utc_date,
              cat.score AS score_all,
              easy.score AS score_easy,
              medium.score AS score_medium,
              hard.score AS score_hard,
              COALESCE(b.awarded, FALSE) AS on_time_awarded,
              p.provenance_seal
         FROM tournament_daily_claim c
         JOIN tournament_daily_series_completion done ON done.series_id = c.series_id
         JOIN tournament_f2b_trusted_provenance p ON p.series_id = c.series_id
         JOIN tournament_daily_result_category cat
           ON cat.series_id = c.series_id AND cat.category = 'ALL'
         JOIN tournament_daily_result_category easy
           ON easy.series_id = c.series_id AND easy.category = 'EASY'
         JOIN tournament_daily_result_category medium
           ON medium.series_id = c.series_id AND medium.category = 'MEDIUM'
         JOIN tournament_daily_result_category hard
           ON hard.series_id = c.series_id AND hard.category = 'HARD'
         LEFT JOIN tournament_on_time_badge b ON b.series_id = c.series_id
        WHERE c.series_id = $1::uuid
          AND c.status = 'COMPLETED'`,
      [seriesId],
    );
    if (proof.rows.length !== 1) return 'rejected';
    const row = proof.rows[0]!;
    seal = String(row.provenance_seal);
    if (
      String(row.player_id) !== playerId ||
      String(row.original_utc_date).slice(0, 10) !== originalUtcDate ||
      Number(row.score_all) !== scoreAll ||
      Number(row.score_easy) !== authorized.easy ||
      Number(row.score_medium) !== authorized.medium ||
      Number(row.score_hard) !== authorized.hard ||
      (row.on_time_awarded === true) !== authorized.onTimeAwarded
    ) {
      return 'rejected';
    }
  }
  const digest = projectionDigest({
    seriesId,
    playerId,
    originalUtcDate,
    scoreAll,
    provenanceSeal: seal,
  });
  const season = await db.query(
    `SELECT season_id, state FROM league_season WHERE week_start = $1::date FOR UPDATE`,
    [weekStart],
  );
  if (season.rows.length === 1 && String(season.rows[0]!.state) === 'FINAL') {
    return 'rejected';
  }
  const existing = await db.query(
    `SELECT projection_digest, score_all, player_id
       FROM league_verified_score_projection WHERE series_id = $1::uuid`,
    [seriesId],
  );
  const nowMs = Date.now();
  let outcome: 'written' | 'duplicate' = 'written';
  if (existing.rows.length === 1) {
    const prev = existing.rows[0]!;
    if (
      String(prev.projection_digest) !== digest ||
      Number(prev.score_all) !== scoreAll ||
      String(prev.player_id) !== playerId
    ) {
      throw new LeagueReadError('PROJECTION_TAMPERED');
    }
    outcome = 'duplicate';
  } else {
    await db.query(
      `INSERT INTO league_verified_score_projection (
          series_id, player_id, original_utc_date, week_start, score_all,
          score_easy, score_medium, score_hard, on_time_awarded,
          provenance_seal, projection_digest, written_at_ms
        ) VALUES ($1::uuid,$2,$3::date,$4::date,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (series_id) DO NOTHING`,
      [
        seriesId,
        playerId,
        originalUtcDate,
        weekStart,
        scoreAll,
        authorized.easy,
        authorized.medium,
        authorized.hard,
        authorized.onTimeAwarded,
        seal,
        digest,
        nowMs,
      ],
    );
    const raced = await db.query(
      `SELECT projection_digest, score_all, player_id
         FROM league_verified_score_projection WHERE series_id = $1::uuid`,
      [seriesId],
    );
    if (raced.rows.length !== 1) return 'rejected';
    const stored = raced.rows[0]!;
    if (
      String(stored.projection_digest) !== digest ||
      Number(stored.score_all) !== scoreAll ||
      String(stored.player_id) !== playerId
    ) {
      throw new LeagueReadError('PROJECTION_TAMPERED');
    }
  }
  if (season.rows.length !== 1) return 'deferred';
  await ensureLateEntrantMembership(db, playerId, weekStart, nowMs);
  await refreshWeeklyProjection(db, playerId, weekStart, nowMs);
  const ready = await db.query(
    `SELECT 1
       FROM league_player_membership m
       JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = $1 AND m.player_id = $2`,
    [String(season.rows[0]!.season_id), playerId],
  );
  if (ready.rows.length !== 1) return 'deferred';
  await db.query(`DELETE FROM league_score_projection_outbox WHERE series_id = $1::uuid`, [seriesId]);
  return outcome;
}

async function leagueSummitSchemaReady(db: Queryable): Promise<boolean> {
  const result = await db.query(`SELECT to_regclass('public.league_summit_tier') AS rel`);
  return result.rows[0]?.rel != null;
}

async function resolveHighestPopulatedTier(
  db: Queryable,
  seasonId: string,
): Promise<{
  tierIndex: number;
  leagueId: string;
  division: number;
  eligibleCount: number;
} | null> {
  const resolved = await db.query(
    `SELECT m.tier_index, m.league_id, m.division, COUNT(*)::int AS n
       FROM league_player_membership m
       JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = $1 AND w.series_count > 0
      GROUP BY m.tier_index, m.league_id, m.division
      ORDER BY m.tier_index DESC
      LIMIT 1`,
    [seasonId],
  );
  if (resolved.rows.length !== 1) return null;
  return {
    tierIndex: Number(resolved.rows[0]!.tier_index),
    leagueId: String(resolved.rows[0]!.league_id),
    division: Number(resolved.rows[0]!.division),
    eligibleCount: Number(resolved.rows[0]!.n),
  };
}

export async function refreshSummitTier(
  db: Queryable,
  seasonId: string,
  nowMs: number,
): Promise<void> {
  if (!(await leagueSummitSchemaReady(db))) return;
  const resolved = await resolveHighestPopulatedTier(db, seasonId);
  if (!resolved) {
    await db.query(`DELETE FROM league_summit_tier WHERE season_id = $1`, [seasonId]);
    return;
  }
  await db.query(
    `INSERT INTO league_summit_tier (
        season_id, tier_index, league_id, division, eligible_count, revision, updated_at_ms
      ) VALUES ($1,$2,$3,$4,$5,1,$6)
      ON CONFLICT (season_id) DO UPDATE
        SET tier_index = EXCLUDED.tier_index,
            league_id = EXCLUDED.league_id,
            division = EXCLUDED.division,
            eligible_count = EXCLUDED.eligible_count,
            revision = league_summit_tier.revision + 1,
            updated_at_ms = EXCLUDED.updated_at_ms`,
    [
      seasonId,
      resolved.tierIndex,
      resolved.leagueId,
      resolved.division,
      resolved.eligibleCount,
      nowMs,
    ],
  );
}

function addUtcDays(weekStart: string, days: number): string {
  const ms = Date.parse(`${weekStart}T00:00:00.000Z`);
  return new Date(ms + days * 86400000).toISOString().slice(0, 10);
}

async function loadSeasonPolicy(
  db: Queryable,
  seasonId: string,
): Promise<{ policy: PinnedLeaguePolicy; weekStart: string; state: string } | null> {
  const season = await db.query(
    `SELECT s.week_start::text AS week_start, s.state, s.policy_id,
            p.open_main_leagues, p.subdivision_count, p.nothingness_open, p.nothingness_quota
       FROM league_season s
       JOIN league_policy_version p ON p.policy_id = s.policy_id
      WHERE s.season_id = $1`,
    [seasonId],
  );
  if (season.rows.length !== 1) return null;
  return {
    policy: policyFromRow(season.rows[0]!),
    weekStart: String(season.rows[0]!.week_start).slice(0, 10),
    state: String(season.rows[0]!.state),
  };
}

/**
 * First verified series of the week pins a permanent group for that week.
 * Existing members are never moved midweek. Late entrants fill a free slot
 * or open a new group in their carried league (Iron if none).
 */
export async function ensureLateEntrantMembership(
  db: Queryable,
  playerId: string,
  weekStart: string,
  nowMs: number,
): Promise<void> {
  if (!(await leagueSchemaReady(db))) return;
  const season = await db.query(
    `SELECT season_id FROM league_season WHERE week_start = $1::date`,
    [weekStart],
  );
  if (season.rows.length !== 1) return;
  const seasonId = String(season.rows[0]!.season_id);
  const existing = await db.query(
    `SELECT 1 FROM league_player_membership WHERE season_id = $1 AND player_id = $2`,
    [seasonId, playerId],
  );
  if (existing.rows.length === 1) return;

  const loaded = await loadSeasonPolicy(db, seasonId);
  if (!loaded) return;
  let tierIndex = 0;
  let inactiveStreak = 0;
  const previous = await db.query(
    `SELECT m.tier_index, m.inactive_streak, s.state
       FROM league_season s
       JOIN league_player_membership m ON m.season_id = s.season_id
      WHERE s.week_start = $1::date AND m.player_id = $2`,
    [addUtcDays(weekStart, -7), playerId],
  );
  if (previous.rows.length === 1) {
    tierIndex = Number(previous.rows[0]!.tier_index);
    inactiveStreak = Number(previous.rows[0]!.inactive_streak);
    if (String(previous.rows[0]!.state) === 'FINAL') {
      const result = await db.query(
        `SELECT to_tier_index FROM league_season_result r
           JOIN league_season s ON s.season_id = r.season_id
          WHERE s.week_start = $1::date AND r.player_id = $2`,
        [addUtcDays(weekStart, -7), playerId],
      );
      if (result.rows.length === 1) tierIndex = Number(result.rows[0]!.to_tier_index);
    }
  }
  if (tierIndex < 0 || tierIndex >= loaded.policy.tiers.length) tierIndex = 0;
  const tier = loaded.policy.tiers[tierIndex]!;
  const openGroup = await db.query(
    `SELECT g.group_id, COUNT(m.player_id)::int AS n
       FROM league_competition_group g
       LEFT JOIN league_player_membership m
         ON m.season_id = g.season_id AND m.group_id = g.group_id
      WHERE g.season_id = $1 AND g.tier_index = $2
      GROUP BY g.group_id, g.capacity
     HAVING COUNT(m.player_id) < g.capacity
      ORDER BY g.group_id ASC
      LIMIT 1`,
    [seasonId, tierIndex],
  );
  let groupId: string;
  if (openGroup.rows.length === 1) {
    groupId = String(openGroup.rows[0]!.group_id);
  } else {
    const count = await db.query(
      `SELECT COUNT(*)::int AS n FROM league_competition_group
        WHERE season_id = $1 AND tier_index = $2`,
      [seasonId, tierIndex],
    );
    groupId = `${seasonId}:${tierIndex}:${Number(count.rows[0]!.n)}`;
    await db.query(
      `INSERT INTO league_competition_group (
          season_id, group_id, tier_index, league_id, division, capacity
        ) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (season_id, group_id) DO NOTHING`,
      [seasonId, groupId, tierIndex, tier.leagueId, tier.division, tier.groupCapacity],
    );
  }
  await db.query(
    `INSERT INTO league_player_membership (
        season_id, player_id, tier_index, group_id, league_id, division,
        inactive_streak, assigned_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (season_id, player_id) DO NOTHING`,
    [
      seasonId,
      playerId,
      tierIndex,
      groupId,
      tier.leagueId,
      tier.division,
      inactiveStreak,
      nowMs,
    ],
  );
}

export async function readPlayerLeagueMembership(
  db: Queryable,
  playerId: string,
): Promise<{ leagueId: string; division: number; tierIndex: number } | null> {
  if (!(await leagueSchemaReady(db))) return null;
  const row = await db.query(
    `SELECT m.league_id, m.division, m.tier_index
       FROM league_player_membership m
       JOIN league_season s ON s.season_id = m.season_id
      WHERE m.player_id = $1
      ORDER BY s.week_start DESC
      LIMIT 1`,
    [playerId],
  );
  if (row.rows.length !== 1) return null;
  return {
    leagueId: String(row.rows[0]!.league_id),
    division: Number(row.rows[0]!.division),
    tierIndex: Number(row.rows[0]!.tier_index),
  };
}

async function refreshWeeklyProjection(
  db: Queryable,
  playerId: string,
  weekStart: string,
  nowMs: number,
): Promise<void> {
  const season = await db.query(
    `SELECT season_id FROM league_season WHERE week_start = $1::date`,
    [weekStart],
  );
  if (season.rows.length !== 1) return;
  const seasonId = String(season.rows[0]!.season_id);
  const membership = await db.query(
    `SELECT group_id FROM league_player_membership WHERE season_id = $1 AND player_id = $2`,
    [seasonId, playerId],
  );
  if (membership.rows.length !== 1) return;
  const groupId = String(membership.rows[0]!.group_id);
  const agg = await db.query(
    `SELECT COALESCE(SUM(score_all),0)::bigint AS total_score,
            COUNT(*)::int AS series_count,
            COALESCE(string_agg(projection_digest, ',' ORDER BY original_utc_date), '') AS digest_src
       FROM league_verified_score_projection
      WHERE player_id = $1 AND week_start = $2::date`,
    [playerId, weekStart],
  );
  const total = Number(agg.rows[0]!.total_score);
  const count = Number(agg.rows[0]!.series_count);
  const digest = createHash('sha256')
    .update(`${seasonId}|${playerId}|${total}|${count}|${String(agg.rows[0]!.digest_src)}`)
    .digest('hex');
  await db.query(
    `INSERT INTO league_weekly_score_projection (
        season_id, player_id, group_id, total_score, series_count, projection_digest, updated_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (season_id, player_id) DO UPDATE
        SET group_id = EXCLUDED.group_id,
            total_score = EXCLUDED.total_score,
            series_count = EXCLUDED.series_count,
            projection_digest = EXCLUDED.projection_digest,
            updated_at_ms = EXCLUDED.updated_at_ms`,
    [seasonId, playerId, groupId, total, count, digest, nowMs],
  );
  await refreshSummitTier(db, seasonId, nowMs);
}

export async function drainLeagueProjectionOutbox(
  db: Queryable,
  limit = 25,
  provenanceKey: string = process.env.PZD_F2B_PROVENANCE_KEY ?? '',
  testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate,
): Promise<number> {
  if (!(await leagueSchemaReady(db))) return 0;
  const pending = (await relationReady(db, 'tournament_daily_claim'))
    ? await db.query(
        `SELECT o.series_id::text AS series_id
           FROM league_score_projection_outbox o
           LEFT JOIN tournament_daily_claim c ON c.series_id = o.series_id
           LEFT JOIN league_season s
             ON s.week_start = (
               c.original_utc_date - ((EXTRACT(ISODOW FROM c.original_utc_date)::int) - 1)
             )
          ORDER BY CASE WHEN c.series_id IS NOT NULL AND s.season_id IS NULL THEN 1 ELSE 0 END,
                   o.enqueued_at_ms ASC
          LIMIT $1`,
        [limit],
      )
    : await db.query(
        `SELECT series_id::text AS series_id FROM league_score_projection_outbox
          ORDER BY enqueued_at_ms ASC LIMIT $1`,
        [limit],
      );
  let written = 0;
  for (const row of pending.rows) {
    const outcome = await writeVerifiedLeagueProjection(db, String(row.series_id), provenanceKey,testOnlyCertificateAuthorityCandidate);
    if (outcome === 'written' || outcome === 'duplicate') written += 1;
  }
  return written;
}

export async function drainLeagueProjectionOutboxUntilIdle(
  db: Queryable,
  provenanceKey: string = process.env.PZD_F2B_PROVENANCE_KEY ?? '',
  batchSize = 25,
  testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate,
): Promise<number> {
  let written = 0;
  for (let i = 0; i < 40; i++) {
    const batch = await drainLeagueProjectionOutbox(db, batchSize, provenanceKey,testOnlyCertificateAuthorityCandidate);
    written += batch;
    if (batch < batchSize) break;
  }
  return written;
}

async function relationReady(db: Queryable, name: string): Promise<boolean> {
  const result = await db.query(`SELECT to_regclass($1) AS rel`, [`public.${name}`]);
  return result.rows[0]?.rel != null;
}

export async function weekLeagueProjectionComplete(
  db: Queryable,
  weekStart: string,
  provenanceKey: string = process.env.PZD_F2B_PROVENANCE_KEY ?? '',
  testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate,
): Promise<boolean> {
  if(testOnlyCertificateAuthorityCandidate &&
    !(testOnlyCertificateAuthorityCandidate instanceof CertifiedResultAuthorityCandidate))throw new Error('CERTIFICATE_TEST_ONLY_REQUIRED');
  if(testOnlyCertificateAuthorityCandidate){
    for(const relation of ['league_score_projection_outbox','tournament_daily_claim',
      'tournament_daily_series_completion','tournament_f2b_trusted_provenance','league_verified_score_projection']){
      if(!await relationReady(db,relation))return false;
    }
  }
  if (await relationReady(db, 'league_score_projection_outbox') && await relationReady(db, 'tournament_daily_claim')) {
    const pending = await db.query(
      `SELECT 1
         FROM league_score_projection_outbox o
         JOIN tournament_daily_claim c ON c.series_id = o.series_id
        WHERE c.original_utc_date >= $1::date
          AND c.original_utc_date < ($1::date + 7)
        LIMIT 1`,
      [weekStart],
    );
    if (pending.rows.length > 0) return false;
  }
  const authorizedByPlayer = new Map<string, number>();
  if (
    await relationReady(db, 'tournament_daily_claim') &&
    await relationReady(db, 'tournament_f2b_trusted_provenance')
  ) {
    const series = await db.query(
      `SELECT c.series_id::text AS series_id
         FROM tournament_daily_claim c
         ${testOnlyCertificateAuthorityCandidate?'':`JOIN tournament_daily_series_completion done ON done.series_id = c.series_id
         JOIN tournament_f2b_trusted_provenance p ON p.series_id = c.series_id`}
        WHERE c.status = 'COMPLETED'
          AND c.original_utc_date >= $1::date
          AND c.original_utc_date < ($1::date + 7)`,
      [weekStart],
    );
    if(testOnlyCertificateAuthorityCandidate){
      // Compare complete certificate coverage and projection rows, in bounded
      // batches instead of replaying each official game under the league lock.
      const ids=series.rows.map(row=>String(row.series_id));
      if(new Set(ids).size!==ids.length)return false;
      for(let offset=0;offset<ids.length;offset+=1000){
        const batch=ids.slice(offset,offset+1000);
        const certified=await testOnlyCertificateAuthorityCandidate.readBatch(db as pg.Pool,batch);
        if(certified.length!==batch.length)return false;
        const projections=await db.query(
          `SELECT series_id::text,player_id,to_char(original_utc_date,'YYYY-MM-DD') AS original_utc_date,
            score_all,score_easy,score_medium,score_hard,on_time_awarded,provenance_seal,projection_digest
            FROM league_verified_score_projection WHERE series_id=ANY($1::uuid[])`,[batch]);
        if(projections.rows.length!==batch.length)return false;
        const byId=new Map(projections.rows.map(row=>[String(row.series_id),row]));
        for(const {result,provenanceSeal} of certified){
          const row=byId.get(result.seriesId);
          if(!row||row.player_id!==result.playerId||row.original_utc_date!==result.originalUtcDate||
            Number(row.score_all)!==result.all||Number(row.score_easy)!==result.easy||
            Number(row.score_medium)!==result.medium||Number(row.score_hard)!==result.hard||
            row.on_time_awarded!==result.onTimeAwarded||row.provenance_seal!==provenanceSeal||
            row.projection_digest!==projectionDigest({seriesId:result.seriesId,playerId:result.playerId,
              originalUtcDate:result.originalUtcDate,scoreAll:result.all,provenanceSeal}))return false;
          const total=(authorizedByPlayer.get(result.playerId)??0)+result.all;
          if(!Number.isSafeInteger(total))return false;
          authorizedByPlayer.set(result.playerId,total);
        }
      }
    }else{
      for (const row of series.rows) {
        const seriesId = String(row.series_id);
        const authorized = await authorizePublishedSeries(db as pg.Pool, seriesId, provenanceKey);
        if (!authorized.authorized) return false;
        const projected = await db.query(
          `SELECT 1 FROM league_verified_score_projection WHERE series_id = $1::uuid`,
          [seriesId],
        );
        if (projected.rows.length !== 1) return false;
        authorizedByPlayer.set(
          authorized.playerId,
          (authorizedByPlayer.get(authorized.playerId) ?? 0) + authorized.all,
        );
      }
    }
  }
  if (await relationReady(db, 'tournament_f2c_settlement')) {
    const settlement = await db.query(
      `SELECT 1 FROM tournament_f2c_settlement WHERE week_start = $1::date`,
      [weekStart],
    );
    if (settlement.rows.length === 1 && authorizedByPlayer.size > 0) {
      const season = await db.query(
        `SELECT season_id FROM league_season WHERE week_start = $1::date`,
        [weekStart],
      );
      if (season.rows.length !== 1) return false;
      for (const [playerId, total] of authorizedByPlayer) {
        const weekly = await db.query(
          `SELECT total_score FROM league_weekly_score_projection
            WHERE season_id = $1 AND player_id = $2`,
          [String(season.rows[0]!.season_id), playerId],
        );
        if (weekly.rows.length !== 1 || Number(weekly.rows[0]!.total_score) !== total) {
          return false;
        }
      }
    }
  }
  return true;
}

function policyFromRow(row: Record<string, unknown>): PinnedLeaguePolicy {
  const open = row.open_main_leagues as string[];
  return buildPinnedPolicy({
    openMainLeagues: open as MainLeagueId[],
    subdivisionCount: Number(row.subdivision_count) as 1 | 2 | 4,
    nothingnessOpen: row.nothingness_open === true,
    weeklyActivePopulationForQuota: 0,
    pinnedNothingnessQuota: Number(row.nothingness_quota),
  });
}

export async function readLeagueStandings(
  db: Queryable,
  playerId: string,
): Promise<Record<string, unknown>> {
  if (!(await leagueSchemaReady(db))) throw new LeagueReadError('SCHEMA_NOT_READY');
  const season = await db.query(
    `SELECT s.season_id, s.week_start::text AS week_start, s.state, s.policy_id,
            p.open_main_leagues, p.subdivision_count, p.nothingness_open, p.nothingness_quota
       FROM league_season s
       JOIN league_policy_version p ON p.policy_id = s.policy_id
      ORDER BY s.week_start DESC LIMIT 1`,
  );
  if (season.rows.length !== 1) throw new LeagueReadError('LEAGUE_SEASON_MISSING');
  const seasonRow = season.rows[0]!;
  const seasonId = String(seasonRow.season_id);
  const membership = await db.query(
    `SELECT tier_index, group_id, league_id, division, inactive_streak
       FROM league_player_membership
      WHERE season_id = $1 AND player_id = $2`,
    [seasonId, playerId],
  );
  if (membership.rows.length !== 1) {
    return {
      state: String(seasonRow.state),
      weekStart: String(seasonRow.week_start).slice(0, 10),
      membership: null,
      rows: [],
      self: null,
    };
  }
  const groupId = String(membership.rows[0]!.group_id);
  const ranked = await db.query(
    `SELECT m.player_id,
            COALESCE(w.total_score, 0)::bigint AS total_score,
            COALESCE(w.series_count, 0)::int AS series_count,
            w.projection_digest
       FROM league_player_membership m
       LEFT JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = $1 AND m.group_id = $2
      ORDER BY COALESCE(w.total_score, 0) DESC, m.player_id ASC
      LIMIT $3`,
    [seasonId, groupId, LEAGUE_GROUP_ROW_LIMIT],
  );
  if (ranked.rows.length > LEAGUE_GROUP_ROW_LIMIT) {
    throw new LeagueReadError('GROUP_BOUND_EXCEEDED');
  }
  for (const row of ranked.rows) {
        if (Number(row.series_count) > 0) {
      const check = await db.query(
        `SELECT series_id::text AS series_id, projection_digest, score_all, provenance_seal,
                original_utc_date::text AS original_utc_date, player_id
           FROM league_verified_score_projection
          WHERE player_id = $1 AND week_start = $2::date`,
        [String(row.player_id), String(seasonRow.week_start).slice(0, 10)],
      );
      if (check.rows.length !== Number(row.series_count)) {
        throw new LeagueReadError('PROJECTION_TAMPERED');
      }
      let recomputed = 0;
      for (const series of check.rows) {
        const digest = projectionDigest({
          seriesId: String(series.series_id),
          playerId: String(series.player_id),
          originalUtcDate: String(series.original_utc_date).slice(0, 10),
          scoreAll: Number(series.score_all),
          provenanceSeal: String(series.provenance_seal),
        });
        if (digest !== String(series.projection_digest)) {
          throw new LeagueReadError('PROJECTION_TAMPERED');
        }
        recomputed += Number(series.score_all);
      }
      if (recomputed !== Number(row.total_score)) {
        throw new LeagueReadError('PROJECTION_TAMPERED');
      }
    }
  }
  const scores = ranked.rows.map((row) => ({
    playerId: String(row.player_id),
    score: Number(row.total_score),
  }));
  const groupSize = ranked.rows.length;
  const zoneCap = groupSize <= 1 ? 0 : Math.floor(groupSize / 2);
  const rows = [];
  for (let i = 0; i < scores.length; i++) {
    const score = scores[i]!.score;
    const rank = 1 + scores.filter((item) => item.score > score).length;
    let zone = 'stay';
    if (String(seasonRow.state) !== 'FINAL' && zoneCap > 0 && Number(ranked.rows[i]!.series_count) > 0) {
      if (rank <= zoneCap) zone = 'promote';
      else if (rank > groupSize - zoneCap) zone = 'relegate';
    }
    rows.push({
      playerId: scores[i]!.playerId,
      score,
      rank,
      displayPosition: i + 1,
      self: scores[i]!.playerId === playerId,
      zone,
    });
  }
  const self = rows.find((row) => row.self) ?? null;
  const result = await db.query(
    `SELECT zone, movement_kind, from_tier_index, to_tier_index, competition_rank, weekly_score
       FROM league_season_result WHERE season_id = $1 AND player_id = $2`,
    [seasonId, playerId],
  );
  return {
    state: String(seasonRow.state),
    weekStart: String(seasonRow.week_start).slice(0, 10),
    membership: {
      leagueId: String(membership.rows[0]!.league_id),
      division: Number(membership.rows[0]!.division),
      groupId,
      tierIndex: Number(membership.rows[0]!.tier_index),
    },
    rows,
    self,
    finalResult: result.rows[0] ?? null,
    weekEndUtc: addUtcDays(String(seasonRow.week_start).slice(0, 10), 7),
    engineReplayCount: 0,
  };
}

export async function readLeagueToday(
  db: Queryable,
  playerId: string,
  utcDate: string,
): Promise<Record<string, unknown>> {
  if (!(await leagueSchemaReady(db))) throw new LeagueReadError('SCHEMA_NOT_READY');
  const weekStart = weekStartUtc(utcDate);
  const season = await db.query(
    `SELECT season_id FROM league_season WHERE week_start = $1::date`,
    [weekStart],
  );
  if (season.rows.length !== 1) throw new LeagueReadError('LEAGUE_SEASON_MISSING');
  const seasonId = String(season.rows[0]!.season_id);
  const membership = await db.query(
    `SELECT group_id FROM league_player_membership WHERE season_id = $1 AND player_id = $2`,
    [seasonId, playerId],
  );
  if (membership.rows.length !== 1) return { date: utcDate, rows: [] };
  const groupId = String(membership.rows[0]!.group_id);
  const rows = await db.query(
    `SELECT p.player_id, p.score_all, p.score_easy, p.score_medium, p.score_hard, p.on_time_awarded
       FROM league_player_membership m
       JOIN league_verified_score_projection p
         ON p.player_id = m.player_id AND p.original_utc_date = $3::date
      WHERE m.season_id = $1 AND m.group_id = $2
      ORDER BY p.score_all DESC, p.player_id ASC
      LIMIT $4`,
    [seasonId, groupId, utcDate, LEAGUE_GROUP_ROW_LIMIT],
  );
  return {
    date: utcDate,
    engineReplayCount: 0,
    rows: rows.rows.map((row, index) => ({
      playerId: String(row.player_id),
      score: Number(row.score_all),
      easy: Number(row.score_easy),
      medium: Number(row.score_medium),
      hard: Number(row.score_hard),
      onTimeAwarded: row.on_time_awarded === true,
      displayPosition: index + 1,
      self: String(row.player_id) === playerId,
    })),
  };
}

/** Called only after trusted F2-C FINAL exists for the same UTC week. */
export async function settleLeagueAfterTrustedFinal(
  pool: pg.Pool,
  weekStart: string,
  provenanceKey: string = process.env.PZD_F2B_PROVENANCE_KEY ?? '',
  testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate,
): Promise<'settled' | 'already_final' | 'skipped'> {
  if (!(await leagueSchemaReady(pool))) return 'skipped';
  const season = await pool.query(
    `SELECT season_id, state FROM league_season WHERE week_start = $1::date`,
    [weekStart],
  );
  if (season.rows.length !== 1) return 'skipped';
  await drainLeagueProjectionOutboxUntilIdle(pool, provenanceKey,25,testOnlyCertificateAuthorityCandidate);
  if (String(season.rows[0]!.state) === 'FINAL') {
    await awardFinalizedLeagueBadges(pool, {
      seasonId: String(season.rows[0]!.season_id),
    });
    return 'already_final';
  }
  // The authoritative transactional check in persistLeagueSettlement already
  // verifies every replay and projection. An identical preflight would replay
  // the full week twice without adding a correctness guarantee.
  try {
    const result = await persistLeagueSettlement(pool, String(season.rows[0]!.season_id), provenanceKey,testOnlyCertificateAuthorityCandidate);
    await drainLeagueProjectionOutboxUntilIdle(pool, provenanceKey,25,testOnlyCertificateAuthorityCandidate);
    return result.alreadyFinal ? 'already_final' : 'settled';
  } catch (error) {
    if (error instanceof LeagueReadError && error.code === 'PROJECTION_PENDING') return 'skipped';
    throw error;
  }
}

export async function persistLeagueSettlement(
  pool: pg.Pool,
  seasonId: string,
  provenanceKey: string = process.env.PZD_F2B_PROVENANCE_KEY ?? '',
  testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate,
): Promise<{ alreadyFinal: boolean; settlementId: string }> {
  const client = await pool.connect();
  let outcome: { alreadyFinal: boolean; settlementId: string };
  try {
    await client.query('BEGIN');
    const season = await client.query(
      `SELECT s.*, s.week_start::text AS week_start_text,
              p.open_main_leagues, p.subdivision_count, p.nothingness_open, p.nothingness_quota, p.rule_version
         FROM league_season s
         JOIN league_policy_version p ON p.policy_id = s.policy_id
        WHERE s.season_id = $1
        FOR UPDATE`,
      [seasonId],
    );
    if (season.rows.length !== 1) throw new LeagueReadError('LEAGUE_SEASON_MISSING');
    const row = season.rows[0]!;
    const weekStart = String(row.week_start_text).slice(0, 10);
    if (String(row.state) === 'FINAL' && row.settlement_id) {
      await client.query('COMMIT');
      outcome = { alreadyFinal: true, settlementId: String(row.settlement_id) };
    } else {
    const f2c = await client.query(
      `SELECT settlement_id::text AS settlement_id FROM tournament_f2c_settlement WHERE week_start = $1::date`,
      [weekStart],
    );
    if (f2c.rows.length !== 1) throw new LeagueReadError('WEEK_NOT_FINAL');
    if (!(await weekLeagueProjectionComplete(client, weekStart, provenanceKey,testOnlyCertificateAuthorityCandidate))) {
      throw new LeagueReadError('PROJECTION_PENDING');
    }
    const seed = String(row.lottery_seed_hex ?? '');
    const commitment = String(row.lottery_commitment);
    const revealed = createHash('sha256').update(Buffer.from(seed, 'hex')).digest('hex');
    if (revealed !== commitment) throw new LeagueReadError('LOTTERY_COMMITMENT_MISMATCH');
    const policy = policyFromRow(row);
    const members = await client.query(
      `SELECT player_id, tier_index, group_id, inactive_streak
         FROM league_player_membership WHERE season_id = $1`,
      [seasonId],
    );
    const groups = await client.query(
      `SELECT group_id, tier_index FROM league_competition_group WHERE season_id = $1`,
      [seasonId],
    );
    const scores = await client.query(
      `SELECT player_id, total_score, series_count, projection_digest
         FROM league_weekly_score_projection WHERE season_id = $1`,
      [seasonId],
    );
    const scoreByPlayer = new Map(
      scores.rows.map((item) => [String(item.player_id), item]),
    );
    const players: LeaguePlayerSnapshot[] = members.rows.map((item) => {
      const score = scoreByPlayer.get(String(item.player_id));
      const seriesCount = score ? Number(score.series_count) : 0;
      return {
        playerId: String(item.player_id),
        tierIndex: Number(item.tier_index),
        groupId: String(item.group_id),
        weeklyScore: score ? Number(score.total_score) : 0,
        active: seriesCount > 0,
        inactiveStreak: Number(item.inactive_streak),
      };
    });
    const groupSnapshots = groups.rows.map((group) => ({
      groupId: String(group.group_id),
      tierIndex: Number(group.tier_index),
      playerIds: members.rows
        .filter((item) => String(item.group_id) === String(group.group_id))
        .map((item) => String(item.player_id)),
    }));
    const ordinal = await client.query(
      `SELECT COUNT(*)::int AS n FROM league_season WHERE week_start <= $1::date`,
      [weekStart],
    );
    const settled = settleLeagueSeason({
      seasonId,
      seasonOrdinal: Number(ordinal.rows[0]!.n),
      policy,
      lotterySeedHex: seed,
      players,
      groups: groupSnapshots,
    });
    const settlementId = randomUUID();
    const nowMs = Date.now();
    // A delayed FINAL must not advertise a promotion/demotion which cannot
    // be applied to already pinned next-week members (or award Rising Star).
    const frozenNext = await client.query(
      `SELECT 1 FROM league_season s
        WHERE s.week_start = $1::date AND (
          EXISTS (SELECT 1 FROM league_player_membership m WHERE m.season_id = s.season_id)
          OR EXISTS (SELECT 1 FROM league_weekly_score_projection w WHERE w.season_id = s.season_id)
        )`,
      [addUtcDays(weekStart, 7)],
    );
    const movements = frozenNext.rows.length === 0 ? settled.movements
      : settled.movements.map((movement) => ({
          ...movement, toTierIndex: movement.fromTierIndex, kind: 'stay' as const,
        }));
    for (const movement of movements) {
      const zone =
        movement.kind === 'promote'
          ? 'promote'
          : movement.kind === 'relegate' || movement.kind === 'inactivity_relegate'
            ? 'relegate'
            : movement.active
              ? 'stay'
              : 'inactive';
      await client.query(
        `INSERT INTO league_season_result (
            season_id, player_id, group_id, weekly_score, competition_rank, zone,
            from_tier_index, to_tier_index, movement_kind
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          seasonId,
          movement.playerId,
          movement.groupId,
          movement.weeklyScore,
          movement.competitionRank,
          zone,
          movement.fromTierIndex,
          movement.toTierIndex,
          movement.kind,
        ],
      );
      await client.query(
        `INSERT INTO league_movement_journal (
            season_id, player_id, from_tier_index, to_tier_index, movement_kind, recorded_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          seasonId,
          movement.playerId,
          movement.fromTierIndex,
          movement.toTierIndex,
          movement.kind,
          nowMs,
        ],
      );
    }
    await client.query(
      `UPDATE league_season
          SET state = 'FINAL',
              settlement_id = $2::uuid,
              weekly_active_population = $3,
              finalized_at_ms = $4
        WHERE season_id = $1`,
      [seasonId, settlementId, settled.weeklyActivePopulation, nowMs],
    );
    await persistNextSeasonMemberships(client, {
      previousSeasonId: seasonId,
      previousWeekStart: weekStart,
      policyId: String(row.policy_id),
      policy,
      nextMemberships: settled.nextMemberships,
      nowMs,
    });
    await client.query('COMMIT');
    outcome = { alreadyFinal: false, settlementId };
    }
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  // Awards run after the league commit so a badge write cannot roll back a
  // finalized season. Retry and already-final reconciliation are idempotent.
  await awardFinalizedLeagueBadges(pool, { seasonId });
  return outcome;
}

/**
 * Calendar rollover is independent of trusted FINAL. After the existing grace
 * hour, carry the last pinned tiers into a new empty season if settlement has
 * not already created it. Never copy scores, finalize history or move tiers.
 * The predecessor lock serializes this with persistLeagueSettlement.
 */
export async function ensureCurrentLeagueSeason(
  pool: pg.Pool,
  nowMs: number,
): Promise<boolean> {
  const currentMondayMs = utcWeekMondayMs(Math.floor(nowMs / 86400000) * 86400000);
  if (nowMs < currentMondayMs + 60 * 60 * 1000) return false;
  const currentWeek = new Date(currentMondayMs).toISOString().slice(0, 10);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const previous = await client.query(
      `SELECT s.season_id, s.policy_id, p.open_main_leagues, p.subdivision_count,
              p.nothingness_open, p.nothingness_quota
         FROM league_season s
         JOIN league_policy_version p ON p.policy_id = s.policy_id
        WHERE s.week_start < $1::date
        ORDER BY s.week_start DESC LIMIT 1
        FOR UPDATE OF s`,
      [currentWeek],
    );
    const existing = await client.query(
      `SELECT 1 FROM league_season WHERE week_start = $1::date`,
      [currentWeek],
    );
    if (existing.rows.length > 0 || previous.rows.length !== 1) {
      await client.query('COMMIT');
      return false;
    }
    const row = previous.rows[0]!;
    const policy = policyFromRow(row);
    const members = await client.query(
      `SELECT player_id, tier_index, inactive_streak
         FROM league_player_membership WHERE season_id = $1`,
      [String(row.season_id)],
    );
    await persistNextSeasonMemberships(client, {
      previousSeasonId: String(row.season_id),
      previousWeekStart: addUtcDays(currentWeek, -7),
      policyId: String(row.policy_id),
      policy,
      nextMemberships: members.rows.map((member) => ({
        playerId: String(member.player_id),
        tierIndex: Number(member.tier_index),
        inactiveStreak: Number(member.inactive_streak),
      })),
      nowMs,
    });
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function persistNextSeasonMemberships(
  client: Queryable,
  input: {
    previousSeasonId: string;
    previousWeekStart: string;
    policyId: string;
    policy: PinnedLeaguePolicy;
    nextMemberships: readonly { playerId: string; tierIndex: number; inactiveStreak: number }[];
    nowMs: number;
  },
): Promise<void> {
  const nextWeek = addUtcDays(input.previousWeekStart, 7);
  const existing = await client.query(
    `SELECT season_id FROM league_season WHERE week_start = $1::date`,
    [nextWeek],
  );
  if (existing.rows.length === 1) {
    const nextSeasonId = String(existing.rows[0]!.season_id);
    const members = await client.query(
      `SELECT COUNT(*)::int AS n FROM league_player_membership WHERE season_id = $1`,
      [nextSeasonId],
    );
    const scores = await client.query(
      `SELECT COUNT(*)::int AS n FROM league_weekly_score_projection WHERE season_id = $1`,
      [nextSeasonId],
    );
    // Midweek freeze: never reassign after the next week already has members or scores.
    if (Number(members.rows[0]!.n) > 0 || Number(scores.rows[0]!.n) > 0) return;
  }
  const lottery = newLotteryCommitment();
  const nextSeasonId = existing.rows.length === 1
    ? String(existing.rows[0]!.season_id)
    : `season:${nextWeek}`;
  if (existing.rows.length !== 1) {
    await client.query(
      `INSERT INTO league_season (
          season_id, week_start, policy_id, state, lottery_commitment, lottery_seed_hex, created_at_ms
        ) VALUES ($1,$2::date,$3,'OPEN',$4,$5,$6)`,
      [nextSeasonId, nextWeek, input.policyId, lottery.commitment, lottery.seedHex, input.nowMs],
    );
  }
  const groups = assignBalancedGroups({
    policy: input.policy,
    memberships: input.nextMemberships,
    seasonId: nextSeasonId,
  });
  const groupByPlayer = new Map<string, string>();
  for (const group of groups) {
    const tier = input.policy.tiers[group.tierIndex]!;
    await client.query(
      `INSERT INTO league_competition_group (
          season_id, group_id, tier_index, league_id, division, capacity
        ) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (season_id, group_id) DO NOTHING`,
      [nextSeasonId, group.groupId, group.tierIndex, tier.leagueId, tier.division, tier.groupCapacity],
    );
    for (const playerId of group.playerIds) groupByPlayer.set(playerId, group.groupId);
  }
  for (const membership of input.nextMemberships) {
    const tier = input.policy.tiers[membership.tierIndex]!;
    const groupId = groupByPlayer.get(membership.playerId);
    if (!groupId) continue;
    await client.query(
      `INSERT INTO league_player_membership (
          season_id, player_id, tier_index, group_id, league_id, division,
          inactive_streak, assigned_at_ms
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (season_id, player_id) DO NOTHING`,
      [
        nextSeasonId,
        membership.playerId,
        membership.tierIndex,
        groupId,
        tier.leagueId,
        tier.division,
        membership.inactiveStreak,
        input.nowMs,
      ],
    );
  }
  await refreshSummitTier(client, nextSeasonId, input.nowMs);
}

const SUMMIT_PAGE_LIMIT = 20;
const SUMMIT_FORBIDDEN_QUERY = [
  'league',
  'leagueId',
  'tier',
  'tierIndex',
  'division',
  'groupId',
] as const;

export function summitQueryRejected(url: URL): boolean {
  return SUMMIT_FORBIDDEN_QUERY.some((key) => url.searchParams.has(key));
}

function encodeSummitCursor(body: {
  seasonId: string;
  tierIndex: number;
  revision: number;
  score: number;
  playerId: string;
}): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      board: 'summit',
      seasonId: body.seasonId,
      tierIndex: body.tierIndex,
      revision: body.revision,
      score: body.score,
      playerId: body.playerId,
    }),
    'utf8',
  ).toString('base64url');
}

function decodeSummitCursor(token: string): {
  seasonId: string;
  tierIndex: number;
  revision: number;
  score: number;
  playerId: string;
} | null {
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (parsed.v !== 1 || parsed.board !== 'summit') return null;
    if (typeof parsed.seasonId !== 'string' || parsed.seasonId.length < 1) return null;
    if (!Number.isSafeInteger(parsed.tierIndex) || Number(parsed.tierIndex) < 0) return null;
    if (!Number.isSafeInteger(parsed.revision) || Number(parsed.revision) < 1) return null;
    if (!Number.isSafeInteger(parsed.score) || Number(parsed.score) < 0) return null;
    if (typeof parsed.playerId !== 'string' || parsed.playerId.length < 1) return null;
    return {
      seasonId: parsed.seasonId,
      tierIndex: Number(parsed.tierIndex),
      revision: Number(parsed.revision),
      score: Number(parsed.score),
      playerId: parsed.playerId,
    };
  } catch {
    return null;
  }
}

async function assertWeeklyProjectionIntegrity(
  db: Queryable,
  weekStart: string,
  playerId: string,
  seriesCount: number,
  totalScore: number,
): Promise<void> {
  if (seriesCount <= 0) return;
  const check = await db.query(
    `SELECT series_id::text AS series_id, projection_digest, score_all, provenance_seal,
            original_utc_date::text AS original_utc_date, player_id
       FROM league_verified_score_projection
      WHERE player_id = $1 AND week_start = $2::date`,
    [playerId, weekStart],
  );
  if (check.rows.length !== seriesCount) {
    throw new LeagueReadError('PROJECTION_TAMPERED');
  }
  let recomputed = 0;
  for (const series of check.rows) {
    const digest = projectionDigest({
      seriesId: String(series.series_id),
      playerId: String(series.player_id),
      originalUtcDate: String(series.original_utc_date).slice(0, 10),
      scoreAll: Number(series.score_all),
      provenanceSeal: String(series.provenance_seal),
    });
    if (digest !== String(series.projection_digest)) {
      throw new LeagueReadError('PROJECTION_TAMPERED');
    }
    recomputed += Number(series.score_all);
  }
  if (recomputed !== totalScore) {
    throw new LeagueReadError('PROJECTION_TAMPERED');
  }
}

export async function readLeagueSummit(
  db: Queryable,
  playerId: string,
  cursorToken: string | null,
): Promise<Record<string, unknown>> {
  if (!(await leagueSchemaReady(db))) throw new LeagueReadError('SCHEMA_NOT_READY');
  if (!(await leagueSummitSchemaReady(db))) throw new LeagueReadError('SCHEMA_NOT_READY');
  const season = await db.query(
    `SELECT s.season_id, s.week_start::text AS week_start, s.state
       FROM league_season s
      ORDER BY s.week_start DESC LIMIT 1`,
  );
  if (season.rows.length !== 1) throw new LeagueReadError('LEAGUE_SEASON_MISSING');
  const seasonRow = season.rows[0]!;
  const seasonId = String(seasonRow.season_id);
  const weekStart = String(seasonRow.week_start).slice(0, 10);
  const maintained = await db.query(
    `SELECT tier_index, league_id, division, eligible_count, revision
       FROM league_summit_tier WHERE season_id = $1`,
    [seasonId],
  );
  const resolved =
    maintained.rows.length === 1
      ? {
          tierIndex: Number(maintained.rows[0]!.tier_index),
          leagueId: String(maintained.rows[0]!.league_id),
          division: Number(maintained.rows[0]!.division),
          eligibleCount: Number(maintained.rows[0]!.eligible_count),
          revision: Number(maintained.rows[0]!.revision),
        }
      : await (async () => {
          const fallback = await resolveHighestPopulatedTier(db, seasonId);
          if (!fallback) return null;
          return { ...fallback, revision: 1 };
        })();
  if (!resolved || resolved.eligibleCount <= 0) {
    return {
      state: String(seasonRow.state),
      weekStart,
      summit: null,
      rows: [],
      nextCursor: null,
      engineReplayCount: 0,
    };
  }
  let cursorScore: number | null = null;
  let cursorPlayer: string | null = null;
  if (cursorToken) {
    const cursor = decodeSummitCursor(cursorToken);
    if (!cursor) throw new LeagueReadError('MALFORMED_REQUEST');
    if (
      cursor.seasonId !== seasonId ||
      cursor.tierIndex !== resolved.tierIndex ||
      cursor.revision !== resolved.revision
    ) {
      throw new LeagueReadError('SNAPSHOT_CHANGED');
    }
    cursorScore = cursor.score;
    cursorPlayer = cursor.playerId;
  }
  const ranked = await db.query(
    `SELECT m.player_id, m.league_id, m.division,
            w.total_score, w.series_count
       FROM league_player_membership m
       JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = $1
        AND m.tier_index = $2
        AND w.series_count > 0
        AND (
          $3::bigint IS NULL
          OR w.total_score < $3
          OR (w.total_score = $3 AND m.player_id > $4)
        )
      ORDER BY w.total_score DESC, m.player_id ASC
      LIMIT $5`,
    [seasonId, resolved.tierIndex, cursorScore, cursorPlayer, SUMMIT_PAGE_LIMIT + 1],
  );
  const page = ranked.rows.slice(0, SUMMIT_PAGE_LIMIT);
  for (const row of page) {
    await assertWeeklyProjectionIntegrity(
      db,
      weekStart,
      String(row.player_id),
      Number(row.series_count),
      Number(row.total_score),
    );
  }
  const pageScores = [...new Set(page.map((row) => Number(row.total_score)))];
  const higherByScore = new Map<number, number>();
  for (const score of pageScores) {
    const higher = await db.query(
      `SELECT COUNT(*)::int AS n
         FROM league_player_membership m
         JOIN league_weekly_score_projection w
           ON w.season_id = m.season_id AND w.player_id = m.player_id
        WHERE m.season_id = $1
          AND m.tier_index = $2
          AND w.series_count > 0
          AND w.total_score > $3`,
      [seasonId, resolved.tierIndex, score],
    );
    higherByScore.set(score, Number(higher.rows[0]?.n ?? 0));
  }
  const higherThan = (score: number) => higherByScore.get(score) ?? 0;
  const rows = page.map((row, index) => {
    const score = Number(row.total_score);
    return {
      playerId: String(row.player_id),
      score,
      rank: 1 + higherThan(score),
      displayPosition: 1 + higherThan(score),
      self: String(row.player_id) === playerId,
      leagueId: String(row.league_id),
      division: Number(row.division),
    };
  });
  const last = page[page.length - 1];
  const nextCursor =
    ranked.rows.length > SUMMIT_PAGE_LIMIT && last
      ? encodeSummitCursor({
          seasonId,
          tierIndex: resolved.tierIndex,
          revision: resolved.revision,
          score: Number(last.total_score),
          playerId: String(last.player_id),
        })
      : null;
  return {
    state: String(seasonRow.state),
    weekStart,
    summit: {
      leagueId: resolved.leagueId,
      division: resolved.division,
      tierIndex: resolved.tierIndex,
      eligibleCount: resolved.eligibleCount,
      revision: resolved.revision,
    },
    rows,
    nextCursor,
    engineReplayCount: 0,
  };
}

export type PublicLeagueCompetition = {
  weekStart: string;
  state: string;
  weeklyScore: number | null;
  leagueRank: number | null;
  summitRank: number | null;
};

/** Read-only weekly rank/score for one player. Does not replay gameplay. */
export async function readPublicLeagueCompetition(
  db: Queryable,
  playerId: string,
): Promise<PublicLeagueCompetition | null> {
  if (!(await leagueSchemaReady(db))) return null;
  const season = await db.query(
    `SELECT season_id, week_start::text AS week_start, state
       FROM league_season
      ORDER BY week_start DESC LIMIT 1`,
  );
  if (season.rows.length !== 1) return null;
  const seasonId = String(season.rows[0]!.season_id);
  const weekStart = String(season.rows[0]!.week_start).slice(0, 10);
  const state = String(season.rows[0]!.state);
  const membership = await db.query(
    `SELECT group_id, tier_index
       FROM league_player_membership
      WHERE season_id = $1 AND player_id = $2`,
    [seasonId, playerId],
  );
  if (membership.rows.length !== 1) {
    return {
      weekStart,
      state,
      weeklyScore: null,
      leagueRank: null,
      summitRank: null,
    };
  }
  const groupId = String(membership.rows[0]!.group_id);
  const tierIndex = Number(membership.rows[0]!.tier_index);
  const scoreRow = await db.query(
    `SELECT COALESCE(total_score, 0)::bigint AS total_score,
            COALESCE(series_count, 0)::int AS series_count
       FROM league_weekly_score_projection
      WHERE season_id = $1 AND player_id = $2`,
    [seasonId, playerId],
  );
  const weeklyScore = scoreRow.rows.length === 1
    ? Number(scoreRow.rows[0]!.total_score)
    : 0;
  const seriesCount = scoreRow.rows.length === 1
    ? Number(scoreRow.rows[0]!.series_count)
    : 0;
  const leagueRankRow = await db.query(
    `SELECT 1 + COUNT(*)::int AS rank
       FROM league_player_membership m
       LEFT JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = $1
        AND m.group_id = $2
        AND COALESCE(w.total_score, 0) > $3`,
    [seasonId, groupId, weeklyScore],
  );
  const leagueRank = Number(leagueRankRow.rows[0]?.rank ?? 1);
  let summitRank: number | null = null;
  if (seriesCount > 0 && (await leagueSummitSchemaReady(db))) {
    const maintained = await db.query(
      `SELECT tier_index FROM league_summit_tier WHERE season_id = $1`,
      [seasonId],
    );
    const summitTier = maintained.rows.length === 1
      ? Number(maintained.rows[0]!.tier_index)
      : (await resolveHighestPopulatedTier(db, seasonId))?.tierIndex ?? null;
    if (summitTier != null && summitTier === tierIndex) {
      const summitRankRow = await db.query(
        `SELECT 1 + COUNT(*)::int AS rank
           FROM league_player_membership m
           JOIN league_weekly_score_projection w
             ON w.season_id = m.season_id AND w.player_id = m.player_id
          WHERE m.season_id = $1
            AND m.tier_index = $2
            AND w.series_count > 0
            AND w.total_score > $3`,
        [seasonId, tierIndex, weeklyScore],
      );
      summitRank = Number(summitRankRow.rows[0]?.rank ?? 1);
    }
  }
  return { weekStart, state, weeklyScore, leagueRank, summitRank };
}

export function newLotteryCommitment(): { seedHex: string; commitment: string } {
  const seedHex = randomBytes(32).toString('hex');
  const commitment = createHash('sha256').update(Buffer.from(seedHex, 'hex')).digest('hex');
  return { seedHex, commitment };
}

export function defaultIronPolicyId(): string {
  return `${LEAGUE_RULE_VERSION}:iron-only`;
}

export type { LeagueId };
export { assignBalancedGroups };
