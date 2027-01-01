/**
 * Suite-scoped disposable PostgreSQL databases for PZD-63 progression PG tests.
 * Prevents parallel Node test files from DROP/CREATE-racing shared public tables.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

export function assertIsolatedTestDatabase(name: string): void {
  if (!name || name === 'pzd_staging' || /(?:^|_)(?:prod|production|live|staging)(?:$|_)/i.test(name)) {
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${name}`);
  }
  if (!/^pzd_[a-z0-9_]*test[a-z0-9_]*$/i.test(name) && name !== 'pzd_ci') {
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${name}`);
  }
}

export function loadProgressionMigrationSql(dbName: string): string {
  const escaped = dbName.replace(/'/g, "''");
  const sql = readFileSync(
    join(root, 'migrations/staging/0014_player_progression.sql'),
    'utf8',
  ).replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${escaped}'`);
  // Skip REVOKE/GRANT when pzd_app_runtime may be absent.
  return sql.replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
}

export async function createDisposableProgressionDatabase(
  adminUrl: string,
  isolatedName: string,
): Promise<{ admin: pg.Pool; pool: pg.Pool; dbName: string }> {
  assertIsolatedTestDatabase(isolatedName);
  const admin = new pg.Pool({ connectionString: adminUrl, max: 1 });
  const current = await admin.query<{ current_database: string }>('SELECT current_database()');
  const sourceName = current.rows[0]!.current_database;
  assertIsolatedTestDatabase(sourceName);

  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [isolatedName],
  );
  await admin.query(`DROP DATABASE IF EXISTS ${isolatedName}`);
  await admin.query(`CREATE DATABASE ${isolatedName}`);

  const url = new URL(adminUrl);
  url.pathname = `/${isolatedName}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
  // Terminating backends during suite teardown must not surface as
  // uncaughtException attributed to an earlier concurrency test.
  pool.on('error', () => undefined);
  return { admin, pool, dbName: isolatedName };
}

export async function destroyDisposableProgressionDatabase(
  admin: pg.Pool,
  pool: pg.Pool,
  isolatedName: string,
): Promise<void> {
  pool.on('error', () => undefined);
  try {
    await pool.end();
  } catch {
    // Pool may already be closing.
  }
  await new Promise((r) => setTimeout(r, 75));
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${isolatedName}`);
      break;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== '55006' && attempt === 2) throw err;
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [isolatedName],
      );
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  await admin.end();
}

export async function resetProgressionTables(client: pg.Pool | pg.PoolClient): Promise<void> {
  await client.query('DROP TABLE IF EXISTS public.pzd64_score_noise_fixture CASCADE');
  await client.query('DROP TABLE IF EXISTS public.player_progression_live_recovery CASCADE');
  await client.query('DROP TABLE IF EXISTS public.player_progression_award CASCADE');
  await client.query('DROP TABLE IF EXISTS public.player_progression CASCADE');
  await client.query('DROP TABLE IF EXISTS public.tournament_daily_series_completion CASCADE');
}

export async function applyProgressionSchema(
  client: pg.Pool | pg.PoolClient,
  dbName: string,
  opts: { scoreNoiseFixture?: boolean } = {},
): Promise<void> {
  await client.query(loadProgressionMigrationSql(dbName));
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.tournament_daily_series_completion (
      series_id uuid PRIMARY KEY,
      player_id text NOT NULL,
      completed_at_ms bigint NOT NULL
    )
  `);
  if (opts.scoreNoiseFixture) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.pzd64_score_noise_fixture (
        series_id uuid PRIMARY KEY,
        payload jsonb NOT NULL
      )
    `);
  }
}

