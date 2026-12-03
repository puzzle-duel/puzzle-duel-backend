/**
 * Bounded historical public-identity backfill.
 * Plan counts missing rows and writes nothing.
 * Apply inserts at most 5000 profiles and requires a separate confirm token.
 * Refuses production names. Staging also requires PZD_BACKFILL_TARGET=pzd_staging.
 * Leaderboard reads never call this.
 */
import pg from 'pg';
import {
  backfillHistoricalPublicIdentities,
  countMissingPublicIdentities,
} from '../src/tournament/profile/player-public-profile.mts';

const confirm = process.env.PZD_BACKFILL_CONFIRM;
const plan = confirm === 'historical-public-identity-plan';
const apply = confirm === 'historical-public-identity';
const databaseUrl = process.env.PZD_BACKFILL_DATABASE_URL;
const service = process.env.PZD_BACKFILL_PGSERVICE;
const target = process.env.PZD_BACKFILL_TARGET;

function refuse(): never {
  process.stderr.write('REFUSED\n');
  process.exit(2);
}

if (!plan && !apply) refuse();
if (Boolean(databaseUrl) === Boolean(service)) refuse();
if (service !== undefined && service !== 'pzd_staging_migrate') refuse();
if (databaseUrl) {
  let urlName = '';
  try {
    urlName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
  } catch {
    refuse();
  }
  if (!/^[a-z0-9_]+$/i.test(urlName) || /prod|postgres|template|ingress/i.test(urlName)) refuse();
  if (urlName === 'pzd_staging' && target !== 'pzd_staging') refuse();
  delete process.env.PGSERVICE;
} else {
  process.env.PGSERVICE = 'pzd_staging_migrate';
}

const pool = databaseUrl
  ? new pg.Pool({ connectionString: databaseUrl, max: 1 })
  : new pg.Pool({ max: 1 });

try {
  const current = await pool.query<{ name: string }>(
    'SELECT current_database() AS name',
  );
  const name = current.rows[0]?.name ?? '';
  if (!/^[a-z0-9_]+$/i.test(name) || /prod|postgres|template|ingress/i.test(name)) refuse();
  if (name === 'pzd_staging' && target !== 'pzd_staging') refuse();
  if (databaseUrl) {
    const urlName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
    if (urlName !== name) refuse();
  }
  const eligible = await countMissingPublicIdentities(pool);
  if (plan) {
    process.stdout.write(`${JSON.stringify({ mode: 'plan', eligible, maxPlayers: 5000 })}\n`);
  } else {
    const created = await backfillHistoricalPublicIdentities(pool, {
      batchSize: 200,
      maxPlayers: 5000,
    });
    process.stdout.write(`${JSON.stringify({ mode: 'apply', eligible, created, maxPlayers: 5000 })}\n`);
  }
} finally {
  await pool.end();
}
