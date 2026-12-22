/**
 * PZD-71 first-season activation helpers.
 *
 * Idempotent policy + current-week season only. Does not insert players,
 * reset data, settle past weeks, or change PZD_ADAPTIVE_LEAGUE_ENABLED.
 */
import { utcWeekMondayMs } from '../claims/hard-cutoff.mts';
import {
  newLotteryCommitment,
  writeVerifiedLeagueProjection,
  type Queryable,
} from './league-store.mts';

export const INITIAL_EIGHT_TESTER_POLICY_ID = 'league-001.v1:iron-bronze-silver';

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '42P01';
}

function isPool(db: Queryable): db is Queryable & { connect: () => Promise<Queryable & { release: () => void }> } {
  return typeof (db as { connect?: unknown }).connect === 'function';
}

export async function bootstrapInitialLeagueSeason(
  db: Queryable,
  input: { readonly weekStart: string; readonly nowMs: number },
): Promise<{
  policyId: string;
  seasonId: string;
  createdSeason: boolean;
  playersInserted: 0;
}> {
  if (!isPool(db)) return bootstrapInitialLeagueSeasonInTx(db, input);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await bootstrapInitialLeagueSeasonInTx(client, input);
    await client.query('COMMIT');
    return result;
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

async function bootstrapInitialLeagueSeasonInTx(
  db: Queryable,
  input: { readonly weekStart: string; readonly nowMs: number },
): Promise<{
  policyId: string;
  seasonId: string;
  createdSeason: boolean;
  playersInserted: 0;
}> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.weekStart)) {
    throw new Error('INVALID_WEEK_START');
  }
  const monday = new Date(utcWeekMondayMs(Date.parse(`${input.weekStart}T00:00:00.000Z`)))
    .toISOString()
    .slice(0, 10);
  if (monday !== input.weekStart) throw new Error('WEEK_START_NOT_MONDAY');
  const existing = await db.query(
    `SELECT rule_version, open_main_leagues, subdivision_count, nothingness_open, nothingness_quota
       FROM league_policy_version WHERE policy_id = $1`,
    [INITIAL_EIGHT_TESTER_POLICY_ID],
  );
  if (existing.rows.length === 0) {
    await db.query(
      `INSERT INTO league_policy_version (
          policy_id, rule_version, open_main_leagues, subdivision_count,
          nothingness_open, nothingness_quota, owner_approved, created_at_ms
        ) VALUES ($1,'league-001.v1', ARRAY['iron','bronze','silver'], 1, FALSE, 0, TRUE, $2)`,
      [INITIAL_EIGHT_TESTER_POLICY_ID, input.nowMs],
    );
  } else {
    const row = existing.rows[0]!;
    const open = (row.open_main_leagues as string[]).join(',');
    if (
      String(row.rule_version) !== 'league-001.v1' ||
      open !== 'iron,bronze,silver' ||
      Number(row.subdivision_count) !== 1 ||
      row.nothingness_open === true ||
      Number(row.nothingness_quota) !== 0
    ) {
      throw new Error('POLICY_MISMATCH');
    }
  }
  const season = await db.query(
    `SELECT season_id FROM league_season WHERE week_start = $1::date`,
    [input.weekStart],
  );
  if (season.rows.length === 1) {
    return {
      policyId: INITIAL_EIGHT_TESTER_POLICY_ID,
      seasonId: String(season.rows[0]!.season_id),
      createdSeason: false,
      playersInserted: 0,
    };
  }
  const lottery = newLotteryCommitment();
  const seasonId = `season:${input.weekStart}`;
  await db.query(
    `INSERT INTO league_season (
        season_id, week_start, policy_id, state, lottery_commitment, lottery_seed_hex, created_at_ms
      ) VALUES ($1,$2::date,$3,'OPEN',$4,$5,$6)`,
    [
      seasonId,
      input.weekStart,
      INITIAL_EIGHT_TESTER_POLICY_ID,
      lottery.commitment,
      lottery.seedHex,
      input.nowMs,
    ],
  );
  return {
    policyId: INITIAL_EIGHT_TESTER_POLICY_ID,
    seasonId,
    createdSeason: true,
    playersInserted: 0,
  };
}

export async function preflightLeagueActivation(
  db: Queryable,
  weekStart: string,
): Promise<{
  policyPresent: boolean;
  seasonPresent: boolean;
  pastSeasonCount: number;
  verifiedPlayersThisWeek: number | null;
}> {
  const policy = await db.query(
    `SELECT 1 FROM league_policy_version WHERE policy_id = $1`,
    [INITIAL_EIGHT_TESTER_POLICY_ID],
  );
  const season = await db.query(
    `SELECT 1 FROM league_season WHERE week_start = $1::date`,
    [weekStart],
  );
  const past = await db.query(
    `SELECT COUNT(*)::int AS n FROM league_season WHERE week_start < $1::date`,
    [weekStart],
  );
  let verifiedPlayersThisWeek: number | null = null;
  try {
    const verified = await db.query(
      `SELECT COUNT(DISTINCT c.player_id)::int AS n
         FROM tournament_daily_claim c
         JOIN tournament_daily_series_completion done ON done.series_id = c.series_id
         JOIN tournament_f2b_trusted_provenance p ON p.series_id = c.series_id
        WHERE c.status = 'COMPLETED'
          AND c.original_utc_date >= $1::date
          AND c.original_utc_date < ($1::date + 7)`,
      [weekStart],
    );
    verifiedPlayersThisWeek = Number(verified.rows[0]?.n ?? 0);
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
  }
  return {
    policyPresent: policy.rows.length === 1,
    seasonPresent: season.rows.length === 1,
    pastSeasonCount: Number(past.rows[0]?.n ?? 0),
    verifiedPlayersThisWeek,
  };
}

/**
 * Projects already-verified series for the supplied current week only.
 * Past weeks are not read for movement and no settlement is written.
 */
export async function reconcileCurrentWeekVerifiedScores(
  db: Queryable,
  weekStart: string,
  provenanceKey: string = process.env.PZD_F2B_PROVENANCE_KEY ?? '',
): Promise<{
  scanned: number;
  written: number;
  duplicate: number;
  rejected: number;
  historicalWeeksTouched: 0;
}> {
  let series: { rows: Record<string, unknown>[] };
  try {
    series = await db.query(
      `SELECT c.series_id::text AS series_id
         FROM tournament_daily_claim c
         JOIN tournament_daily_series_completion done ON done.series_id = c.series_id
         JOIN tournament_f2b_trusted_provenance p ON p.series_id = c.series_id
        WHERE c.status = 'COMPLETED'
          AND c.original_utc_date >= $1::date
          AND c.original_utc_date < ($1::date + 7)
        ORDER BY c.series_id`,
      [weekStart],
    );
  } catch (error) {
    if (isMissingRelation(error)) throw new Error('TOURNAMENT_SCHEMA_MISSING');
    throw error;
  }
  let written = 0;
  let duplicate = 0;
  let rejected = 0;
  for (const row of series.rows) {
    const outcome = await writeVerifiedLeagueProjection(db, String(row.series_id), provenanceKey);
    if (outcome === 'written') written += 1;
    else if (outcome === 'duplicate') duplicate += 1;
    else rejected += 1;
  }
  return {
    scanned: series.rows.length,
    written,
    duplicate,
    rejected,
    historicalWeeksTouched: 0,
  };
}
