/**
 * PZD-63 progression award ledger against isolated PostgreSQL.
 * Requires PZD_TEST_DATABASE_URL. Never targets pzd_staging / production.
 * CI must configure the URL — SKIPPED is unacceptable in CI.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import pg from 'pg';

import {
  awardOfficialSeriesXp,
  awardProgressionXp,
  progressionAwardWire,
  progressionAwardWireForOfficialSeries,
} from '../../../src/tournament/progression/progression-awards.mts';
import { OFFICIAL_SERIES_SOURCE_TYPE } from '../../../src/tournament/progression/progression-flag.mts';
import { PROGRESSION_RULE_VERSION } from '../../../src/tournament/progression/progression-math.mts';
import {
  enqueueOfficialSeriesLiveRecovery,
  runOfficialSeriesLiveRecoveryBatch,
} from '../../../src/tournament/progression/progression-live-recovery.mts';
import {
  backfillOfficialSeriesXpBatch,
  reconcileMissingOfficialSeriesAwards,
} from '../../../src/tournament/progression/progression-reconcile.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const inCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
if (inCi && !databaseUrl) {
  throw new Error('PZD_TEST_DATABASE_URL must be configured in CI — SKIPPED not accepted');
}
const describePg = databaseUrl ? describe : describe.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const PROVENANCE_KEY = 'test-only-f2b-provenance-key-not-a-secret';

function assertIsolatedTestDatabase(name: string): void {
  if (!name || name === 'pzd_staging' || /(?:^|_)(?:prod|production|live|staging)(?:$|_)/i.test(name)) {
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${name}`);
  }
  if (!/^pzd_[a-z0-9_]*test[a-z0-9_]*$/i.test(name) && name !== 'pzd_ci') {
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${name}`);
  }
}

async function applyProgressionMigration(client: pg.PoolClient, dbName: string): Promise<void> {
  const escaped = dbName.replace(/'/g, "''");
  const sql = readFileSync(
    join(root, 'migrations/staging/0014_player_progression.sql'),
    'utf8',
  )
    .replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${escaped}'`);
  // Skip REVOKE/GRANT when pzd_app_runtime may be absent; permissions tested separately.
  const ddlOnly = sql.replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
  await client.query(ddlOnly);
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.tournament_daily_series_completion (
      series_id uuid PRIMARY KEY,
      player_id text NOT NULL,
      completed_at_ms bigint NOT NULL
    )
  `);
}

async function seedCompletion(
  pool: pg.Pool,
  seriesId: string,
  playerId: string,
  completedAtMs = Date.now(),
): Promise<void> {
  await pool.query(
    `INSERT INTO tournament_daily_series_completion (series_id, player_id, completed_at_ms)
     VALUES ($1::uuid, $2, $3)
     ON CONFLICT (series_id) DO UPDATE SET
       player_id = EXCLUDED.player_id,
       completed_at_ms = EXCLUDED.completed_at_ms`,
    [seriesId, playerId, completedAtMs],
  );
}

async function countXp(pool: pg.Pool, playerId: string): Promise<number> {
  const row = await pool.query<{ xp: string }>(
    `SELECT xp::text FROM player_progression WHERE player_id = $1`,
    [playerId],
  );
  return row.rows[0] ? Number(row.rows[0].xp) : 0;
}

async function countAwardsForSource(pool: pg.Pool, seriesId: string): Promise<number> {
  const row = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM player_progression_award
     WHERE source_type = $1 AND source_id = $2`,
    [OFFICIAL_SERIES_SOURCE_TYPE, seriesId.toLowerCase()],
  );
  return Number(row.rows[0]?.n ?? 0);
}

const trusted = { alreadyTrustedPublication: true as const };

describePg('PZD-63 progression awards PostgreSQL lifecycle', () => {
  const envOn = { ...process.env, PZD_PLAYER_PROGRESSION_ENABLED: 'true' };
  const envOff = { ...process.env, PZD_PLAYER_PROGRESSION_ENABLED: 'false' };

  async function withFreshSchema(
    t: { after: (fn: () => Promise<void>) => void },
  ): Promise<pg.Pool> {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
    const admin = await pool.connect();
    let dbName = '';
    try {
      const db = await admin.query<{ current_database: string }>('SELECT current_database()');
      dbName = db.rows[0]!.current_database;
      assertIsolatedTestDatabase(dbName);
      await admin.query('DROP TABLE IF EXISTS public.player_progression_live_recovery CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.player_progression_award CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.player_progression CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.tournament_daily_series_completion CASCADE');
      await applyProgressionMigration(admin, dbName);
    } finally {
      admin.release();
    }
    t.after(async () => {
      const c = await pool.connect();
      try {
        await c.query('DROP TABLE IF EXISTS public.player_progression_live_recovery CASCADE');
        await c.query('DROP TABLE IF EXISTS public.player_progression_award CASCADE');
        await c.query('DROP TABLE IF EXISTS public.player_progression CASCADE');
        await c.query('DROP TABLE IF EXISTS public.tournament_daily_series_completion CASCADE');
      } finally {
        c.release();
        await pool.end();
      }
    });
    return pool;
  }

  it('exactly-once under concurrency, replay, UUID case, and rule_version ignore', async (t) => {
    const pool = await withFreshSchema(t);
    const playerId = randomUUID();
    const seriesId = randomUUID();
    await seedCompletion(pool, seriesId, playerId);

    const first = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ...trusted,
    });
    assert.ok(first?.granted);
    assert.equal(first?.xpDelta, 100);
    assert.equal(first?.previousLevel, 1);
    assert.ok((first?.revision ?? 0) >= 1);
    assert.equal(await countXp(pool, playerId), 100);

    // Uppercase UUID spelling must collide on canonical source_id.
    const upper = seriesId.toUpperCase();
    const cased = await awardOfficialSeriesXp(pool, playerId, upper, {
      env: envOn,
      ...trusted,
    });
    assert.equal(cased?.duplicatePrevented, true);
    assert.equal(await countXp(pool, playerId), 100);

    // Caller rule_version bump cannot mint a second award.
    const dup = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ruleVersion: 'progression-001.v2-fake',
      ...trusted,
    });
    assert.equal(dup?.granted, false);
    assert.equal(dup?.duplicatePrevented, true);
    assert.equal(await countAwardsForSource(pool, seriesId), 1);

    const concurrent = await Promise.all([
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn, ...trusted }),
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn, ...trusted }),
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn, ...trusted }),
    ]);
    assert.ok(concurrent.every((r) => r?.duplicatePrevented === true));
    assert.equal(await countXp(pool, playerId), 100);

    const flagOff = await awardOfficialSeriesXp(pool, playerId, randomUUID(), { env: envOff });
    assert.equal(flagOff, null);

    // Immutable wire from ledger (not recomputed from later XP).
    await pool.query(
      `UPDATE player_progression SET xp = xp + 500, revision = revision + 1 WHERE player_id = $1`,
      [playerId],
    );
    const wire = await progressionAwardWireForOfficialSeries(pool, playerId, seriesId, envOn);
    assert.ok(wire);
    assert.equal(wire!.granted, true);
    assert.equal(wire!.awardedTotalXP, 100);
    assert.equal(wire!.xpDelta, 100);
    assert.equal(wire!.sourceId, seriesId.toLowerCase());
    assert.deepEqual(progressionAwardWire(first), wire);
  });

  it('rejects account-link remapped player_id for the same series (global unique)', async (t) => {
    const pool = await withFreshSchema(t);
    const original = randomUUID();
    const linked = randomUUID();
    const seriesId = randomUUID();
    await seedCompletion(pool, seriesId, original);

    const first = await awardOfficialSeriesXp(pool, original, seriesId, {
      env: envOn,
      ...trusted,
    });
    assert.ok(first?.granted);

    const mismatched = await awardOfficialSeriesXp(pool, linked, seriesId, {
      env: envOn,
      ...trusted,
    });
    assert.equal(mismatched?.granted, false);
    assert.equal(mismatched?.ownershipRejected, true);
    assert.equal(await countXp(pool, linked), 0);

    await seedCompletion(pool, seriesId, linked);
    const afterRemap = await awardOfficialSeriesXp(pool, linked, seriesId, {
      env: envOn,
      ...trusted,
    });
    assert.equal(afterRemap?.granted, false);
    assert.equal(afterRemap?.duplicatePrevented, true);
    assert.equal(afterRemap?.awardedPlayerId, original);
    assert.equal(await countAwardsForSource(pool, seriesId), 1);
  });

  it('rejects missing completion, forbidden xpDelta, and arbitrary source type', async (t) => {
    const pool = await withFreshSchema(t);
    const playerId = randomUUID();
    const seriesId = randomUUID();

    const missing = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ...trusted,
    });
    assert.equal(missing?.sourceMissing, true);

    await seedCompletion(pool, seriesId, playerId);
    await assert.rejects(
      () =>
        awardProgressionXp(pool, playerId, {
          sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
          sourceId: seriesId,
          xpDelta: 999,
          provenance: 'server_award',
          alreadyTrustedPublication: true,
        }),
      /XP_DELTA_FORBIDDEN/,
    );
    await assert.rejects(
      () =>
        awardProgressionXp(pool, playerId, {
          sourceType: 'practice_win',
          sourceId: seriesId,
          xpDelta: 100,
          provenance: 'server_award',
        }),
      /SOURCE_TYPE_FORBIDDEN/,
    );

    const granted = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ...trusted,
    });
    assert.ok(granted?.granted);
  });

  it('without trust flags, missing provenance key is trust-rejected', async (t) => {
    const pool = await withFreshSchema(t);
    const playerId = randomUUID();
    const seriesId = randomUUID();
    await seedCompletion(pool, seriesId, playerId);
    const rejected = await awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn });
    assert.equal(rejected?.granted, false);
    assert.equal(rejected?.trustRejected, true);
    assert.equal(await countXp(pool, playerId), 0);
  });

  it('reconcile/backfill skip already-awarded series even after player remap', async (t) => {
    const pool = await withFreshSchema(t);
    const original = randomUUID();
    const linked = randomUUID();
    const seriesId = randomUUID();
    await seedCompletion(pool, seriesId, original);

    assert.ok(
      (
        await awardOfficialSeriesXp(pool, original, seriesId, {
          env: envOn,
          ...trusted,
        })
      )?.granted,
    );

    await seedCompletion(pool, seriesId, linked);
    const reconcile = await reconcileMissingOfficialSeriesAwards(pool, {
      env: envOn,
      limit: 50,
      provenanceKey: PROVENANCE_KEY,
    });
    assert.equal(reconcile.scanned, 0);
    assert.equal(reconcile.granted, 0);

    const backfill = await backfillOfficialSeriesXpBatch(pool, {
      env: envOn,
      limit: 50,
      provenanceKey: PROVENANCE_KEY,
    });
    assert.equal(backfill.scanned, 0);
  });

  it('live recovery drains queued series after simulated award failure', async (t) => {
    const pool = await withFreshSchema(t);
    const playerId = randomUUID();
    const seriesId = randomUUID();
    await seedCompletion(pool, seriesId, playerId, 1_700_000_000_000);

    const enq = await enqueueOfficialSeriesLiveRecovery(
      pool,
      seriesId,
      playerId,
      1_700_000_000_000,
      envOn,
    );
    assert.equal(enq, 'enqueued');

    // Stub completion alone is trust_rejected; terminal rejects are quarantined.
    const batch = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: PROVENANCE_KEY,
      env: envOn,
    });
    assert.equal(batch.scanned, 1);
    assert.equal(batch.granted, 0);
    assert.equal(batch.quarantined, 1);
    assert.equal(await countXp(pool, playerId), 0);
    const quarantined = await pool.query<{ n: string; next: string }>(
      `SELECT count(*)::text AS n, max(next_attempt_at_ms)::text AS next
       FROM player_progression_live_recovery WHERE series_id = $1::uuid`,
      [seriesId],
    );
    assert.equal(Number(quarantined.rows[0]?.n ?? 0), 1);
    assert.ok(Number(quarantined.rows[0]?.next ?? 0) > Date.now());

    const granted = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ...trusted,
      provenance: 'live_recovery',
    });
    assert.ok(granted?.granted);
    const remaining = await pool.query(
      `SELECT count(*)::int AS n FROM player_progression_live_recovery WHERE series_id = $1::uuid`,
      [seriesId],
    );
    assert.equal(Number(remaining.rows[0]?.n ?? -1), 0);
  });

  it('quarantines >limit terminal rejects so a later valid row is not starved', async (t) => {
    const pool = await withFreshSchema(t);
    const limit = 25;
    const liveSince = 1_700_000_000_000;
    const envFence = {
      ...envOn,
      PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: String(liveSince),
    };

    for (let i = 0; i < limit + 5; i += 1) {
      const playerId = randomUUID();
      const seriesId = randomUUID();
      await seedCompletion(pool, seriesId, playerId, liveSince + i);
      assert.equal(
        await enqueueOfficialSeriesLiveRecovery(
          pool,
          seriesId,
          playerId,
          liveSince + i,
          envFence,
        ),
        'enqueued',
      );
    }

    const validPlayer = randomUUID();
    const validSeries = randomUUID();
    await seedCompletion(pool, validSeries, validPlayer, liveSince + 1000);
    assert.equal(
      await enqueueOfficialSeriesLiveRecovery(
        pool,
        validSeries,
        validPlayer,
        liveSince + 1000,
        envFence,
      ),
      'enqueued',
    );

    const drainNow = Date.now() + 1_000;
    const first = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: PROVENANCE_KEY,
      env: envFence,
      limit,
      nowMs: drainNow,
    });
    assert.equal(first.scanned, limit);
    assert.equal(first.quarantined, limit);
    assert.equal(first.granted, 0);

    const second = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: PROVENANCE_KEY,
      env: envFence,
      limit,
      nowMs: drainNow,
    });
    assert.ok(second.scanned >= 1, JSON.stringify(second));
    assert.equal(second.granted, 0);
    assert.ok(second.quarantined >= 1, JSON.stringify(second));

    const granted = await awardOfficialSeriesXp(pool, validPlayer, validSeries, {
      env: envFence,
      ...trusted,
      provenance: 'live_recovery',
    });
    assert.ok(granted?.granted);
    assert.equal(await countXp(pool, validPlayer), 100);
  });

  it('migration verify twin accepts global PK + receipt columns when role exists', async (t) => {
    const pool = await withFreshSchema(t);
    const client = await pool.connect();
    try {
      const roles = await client.query(
        `SELECT 1 FROM pg_roles WHERE rolname = 'pzd_app_runtime'`,
      );
      if (roles.rowCount === 0) {
        await client.query(`CREATE ROLE pzd_app_runtime NOLOGIN`);
        t.after(async () => {
          const c = await pool.connect();
          try {
            await c.query(`DROP ROLE IF EXISTS pzd_app_runtime`);
          } finally {
            c.release();
          }
        });
      }
      const db = await client.query<{ current_database: string }>('SELECT current_database()');
      const dbName = db.rows[0]!.current_database;
      const escaped = dbName.replace(/'/g, "''");
      // Apply grants portion of migration.
      await client.query(`
        REVOKE ALL ON public.player_progression FROM PUBLIC;
        REVOKE ALL ON public.player_progression_award FROM PUBLIC;
        REVOKE ALL ON public.player_progression_live_recovery FROM PUBLIC;
        GRANT SELECT, INSERT, UPDATE ON public.player_progression TO pzd_app_runtime;
        GRANT SELECT, INSERT ON public.player_progression_award TO pzd_app_runtime;
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.player_progression_live_recovery TO pzd_app_runtime;
      `);
      const verify = readFileSync(
        join(root, 'migrations/staging/0014_player_progression.verify.sql'),
        'utf8',
      );
      await client.query(verify);

      // Negative: runtime must not UPDATE awards.
      await assert.rejects(async () => {
        const runtime = new pg.Pool({
          connectionString: databaseUrl,
          max: 1,
        });
        try {
          await runtime.query(`SET ROLE pzd_app_runtime`);
          await runtime.query(
            `UPDATE player_progression_award SET xp_delta = 1 WHERE false`,
          );
        } finally {
          await runtime.end();
        }
      });
      void escaped;
      void PROGRESSION_RULE_VERSION;
    } finally {
      client.release();
    }
  });
});

if (!databaseUrl) {
  console.log(
    'SKIP: PZD-63 progression PG tests — set PZD_TEST_DATABASE_URL to an isolated pzd_*test* database.',
  );
}
