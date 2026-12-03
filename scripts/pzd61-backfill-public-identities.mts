/**
 * Bounded historical public-identity backfill.
 * Does nothing unless PZD_BACKFILL_CONFIRM=historical-public-identity.
 * Refuses production database names. Do not point it at a live database
 * without a separate owner authorization. Leaderboard reads never call this.
 */
import pg from 'pg';
import { backfillHistoricalPublicIdentities } from '../src/tournament/profile/player-public-profile.mts';

const confirm = process.env.PZD_BACKFILL_CONFIRM;
const databaseUrl = process.env.PZD_BACKFILL_DATABASE_URL;
if (confirm !== 'historical-public-identity' || !databaseUrl) {
  process.stderr.write('REFUSED\n');
  process.exit(2);
}
const name = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
if (!/^[a-z0-9_]+$/i.test(name) || /prod|postgres|template/i.test(name)) {
  process.stderr.write('REFUSED\n');
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
try {
  const created = await backfillHistoricalPublicIdentities(pool, {
    batchSize: 200,
    maxPlayers: 5000,
  });
  process.stdout.write(`${JSON.stringify({ created })}\n`);
} finally {
  await pool.end();
}
