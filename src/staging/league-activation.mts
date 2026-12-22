/**
 * Owner-gated PZD-71 staging activation helper.
 * Packaged under src/ so staging CD includes it. Does not apply migrations
 * and does not change PZD_ADAPTIVE_LEAGUE_ENABLED.
 *
 * Modes:
 * - preflight: read-only
 * - bootstrap: idempotent current-week policy + empty season
 * - reconcile: current-week verified F2-B scores only; no past-week promotion
 */
import pg from 'pg';
import { utcWeekMondayMs } from '../tournament/claims/hard-cutoff.mts';
import {
  bootstrapInitialLeagueSeason,
  preflightLeagueActivation,
  reconcileCurrentWeekVerifiedScores,
} from '../tournament/league/league-activation.mts';

const mode = process.argv[2];
const confirm = process.env.PZD_ADAPTIVE_LEAGUE_ACTIVATION_CONFIRM ?? '';
if (mode !== 'preflight' && mode !== 'bootstrap' && mode !== 'reconcile') {
  console.error('mode must be preflight, bootstrap, or reconcile');
  process.exit(2);
}
if (confirm !== 'PREPARE PZD-71 LEAGUE ACTIVATION') {
  console.error('confirmation mismatch');
  process.exit(2);
}
if (process.argv.some((arg) => /0018|migration|flag/i.test(arg))) {
  console.error('migration replay and flag changes are refused');
  process.exit(2);
}
const databaseUrl = process.env.PZD_STAGING_DATABASE_URL;
if (!databaseUrl) {
  console.error('PZD_STAGING_DATABASE_URL missing');
  process.exit(2);
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
try {
  const now = await pool.query(
    `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
  );
  const nowMs = Number(now.rows[0]?.ms);
  const weekStart = new Date(utcWeekMondayMs(nowMs)).toISOString().slice(0, 10);
  if (mode === 'preflight') {
    const report = await preflightLeagueActivation(pool, weekStart);
    console.log(JSON.stringify({
      mode,
      weekStart,
      ...report,
      flagChanged: false,
      migrationApplied: false,
    }));
  } else if (mode === 'bootstrap') {
    const report = await bootstrapInitialLeagueSeason(pool, { weekStart, nowMs });
    console.log(JSON.stringify({
      mode,
      weekStart,
      ...report,
      flagChanged: false,
      migrationApplied: false,
      historicalPromotion: false,
    }));
  } else {
    const season = await pool.query(
      `SELECT 1 FROM league_season WHERE week_start = $1::date`,
      [weekStart],
    );
    if (season.rows.length !== 1) {
      console.error('current-week season missing; bootstrap first');
      process.exit(3);
    }
    const report = await reconcileCurrentWeekVerifiedScores(
      pool,
      weekStart,
      process.env.PZD_F2B_PROVENANCE_KEY ?? '',
    );
    console.log(JSON.stringify({
      mode,
      weekStart,
      ...report,
      flagChanged: false,
      migrationApplied: false,
      historicalPromotion: false,
    }));
  }
} finally {
  await pool.end();
}
