/**
 * PZD-56: staging ingress + PostgreSQL persistence for practice badge sync.
 * Exercises isStagingRankedRoute forwarding into tournament-http — not handler-only.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import pg from 'pg';
import { PinnedRs256JwtVerifier } from '../../src/tournament/auth/pinned-jwt-verifier.mts';
import { PostgresVerifiedIdentitySessionStore } from '../../src/tournament/auth/postgres-verified-sessions.mts';
import { createTournamentHttpHandler } from '../../src/tournament/auth/tournament-http.mts';
import { explicitTestRankedHttpGateConfig } from '../../src/tournament/auth/ranked-feature-gate.mts';
import { GUEST_AUDIENCE, GUEST_ISSUER } from '../../src/staging/staging-access-token.mts';
import { isStagingRankedRoute } from '../../src/staging/staging-server.mts';
import { diagnosticRoute } from '../../src/diagnostics/http-correlation.mts';
import {
  buildBadgeSyncDiagnostic,
  emitBadgeSyncDiagnostic,
} from '../../src/tournament/badges/badge-sync-diagnostics.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const describePg = databaseUrl ? test : test.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SYNC_PATH = '/v1/profile/me/badges/practice/sync';

function mintStagingAccess(input: {
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
  kid: string;
  sub: string;
  familyId?: string;
  accountType?: 'guest' | 'verified';
  now: number;
}): string {
  const claims: Record<string, unknown> = {
    iss: GUEST_ISSUER,
    aud: GUEST_AUDIENCE,
    sub: input.sub,
    iat: input.now - 5,
    exp: input.now + 600,
  };
  if (input.accountType) claims.account_type = input.accountType;
  if (input.familyId) claims.fid = input.familyId;
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: input.kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const msg = `${head}.${body}`;
  return `Bearer ${msg}.${sign('RSA-SHA256', Buffer.from(msg), input.privateKey).toString('base64url')}`;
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

function completion(id: string, utcDate: string) {
  return {
    completionId: id,
    completedAtMs: Date.parse(`${utcDate}T12:00:00.000Z`),
    utcDate,
    difficulty: 'easy',
    rulesVersion: 'core-001.v3',
    generatorVersion: 'gen-001.v1',
  };
}

function batch(prefix: string, count: number, startDate = '2026-11-01') {
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(`${startDate}T00:00:00.000Z`);
    day.setUTCDate(day.getUTCDate() + i);
    const utcDate = day.toISOString().slice(0, 10);
    return completion(`${prefix}-${i}`, utcDate);
  });
}

describePg('staging ingress practice badge sync forwarding', async (t) => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
  const admin = await pool.connect();
  let dbName = '';
  try {
    const db = await admin.query<{ current_database: string }>('SELECT current_database()');
    dbName = db.rows[0]!.current_database;
    if (!/^pzd_[a-z0-9_]*test[a-z0-9_]*$/i.test(dbName) && dbName !== 'pzd_ci') {
      throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${dbName}`);
    }
    await admin.query(`
      DROP TABLE IF EXISTS public.player_practice_completion CASCADE;
      DROP TABLE IF EXISTS public.player_badge_award CASCADE;
      DROP TABLE IF EXISTS public.badge_prestige_threshold CASCADE;
      DROP TABLE IF EXISTS tournament_auth_session CASCADE;
      DROP TABLE IF EXISTS tournament_verified_identity CASCADE;
      DROP TABLE IF EXISTS tournament_on_time_badge CASCADE;
      DROP TABLE IF EXISTS tournament_verified_subgame_score CASCADE;
      DROP TABLE IF EXISTS trusted_challenge_binding CASCADE;
      DROP TABLE IF EXISTS tournament_daily_series_completion CASCADE;
      DROP TABLE IF EXISTS public.pzd_guest_refresh CASCADE;
      DROP TABLE IF EXISTS public.pzd_guest_families CASCADE;
      DROP TABLE IF EXISTS public.pzd_guest_accounts CASCADE;
    `);
    await admin.query(`
      CREATE TABLE public.pzd_guest_accounts (
        player_id uuid PRIMARY KEY,
        account_class text NOT NULL DEFAULT 'guest',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.pzd_guest_families (
        family_id uuid PRIMARY KEY,
        player_id uuid NOT NULL REFERENCES public.pzd_guest_accounts(player_id),
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.pzd_guest_refresh (
        token_digest char(64) PRIMARY KEY,
        family_id uuid NOT NULL REFERENCES public.pzd_guest_families(family_id),
        player_id uuid NOT NULL REFERENCES public.pzd_guest_accounts(player_id),
        expires_at timestamptz NOT NULL,
        used_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE tournament_daily_series_completion (
        series_id uuid PRIMARY KEY,
        player_id text NOT NULL,
        completed_at_ms bigint NOT NULL DEFAULT 0,
        original_utc_date date NOT NULL DEFAULT CURRENT_DATE,
        claim_started_at_ms bigint NOT NULL DEFAULT 0
      );
      CREATE TABLE tournament_verified_subgame_score (
        series_id uuid NOT NULL,
        subgame_ordinal int NOT NULL,
        score bigint NOT NULL,
        PRIMARY KEY (series_id, subgame_ordinal)
      );
      CREATE TABLE trusted_challenge_binding (
        series_key text NOT NULL,
        subgame_ordinal int NOT NULL,
        rules_version text,
        generator_version text,
        PRIMARY KEY (series_key, subgame_ordinal)
      );
      CREATE TABLE tournament_on_time_badge (
        series_id uuid PRIMARY KEY,
        awarded boolean NOT NULL,
        claim_started_at_ms bigint NOT NULL,
        original_utc_date date NOT NULL
      );
    `);
    await applyBadgeMigration(admin, dbName);
  } finally {
    admin.release();
  }

  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = 'ingress-badge-sync';
  const now = Math.floor(Date.now() / 1000);
  const verifiedPlayerId = randomUUID();
  const verifiedPlayerBId = randomUUID();
  const verifiedPlayerCId = randomUUID();
  const guestPlayerId = randomUUID();
  const verifiedFamilyId = randomUUID();
  const verifiedFamilyBId = randomUUID();
  const verifiedFamilyCId = randomUUID();
  const guestFamilyId = randomUUID();

  await pool.query(
    `INSERT INTO public.pzd_guest_accounts (player_id, account_class)
     VALUES ($1, 'verified'), ($2, 'verified'), ($3, 'verified'), ($4, 'guest')`,
    [verifiedPlayerId, verifiedPlayerBId, verifiedPlayerCId, guestPlayerId],
  );
  await pool.query(
    `INSERT INTO public.pzd_guest_families (family_id, player_id)
     VALUES ($1, $2), ($3, $4), ($5, $6), ($7, $8)`,
    [
      verifiedFamilyId, verifiedPlayerId,
      verifiedFamilyBId, verifiedPlayerBId,
      verifiedFamilyCId, verifiedPlayerCId,
      guestFamilyId, guestPlayerId,
    ],
  );
  await pool.query(
    `INSERT INTO public.pzd_guest_refresh (token_digest, family_id, player_id, expires_at)
     VALUES ($1, $2, $3, $4), ($5, $6, $7, $4), ($8, $9, $10, $4), ($11, $12, $13, $4)`,
    [
      'b'.repeat(64), verifiedFamilyId, verifiedPlayerId, new Date(Date.now() + 86_400_000),
      'c'.repeat(64), verifiedFamilyBId, verifiedPlayerBId,
      'e'.repeat(64), verifiedFamilyCId, verifiedPlayerCId,
      'd'.repeat(64), guestFamilyId, guestPlayerId,
    ],
  );

  const stagingVerifier = new PinnedRs256JwtVerifier({
    issuer: GUEST_ISSUER,
    audience: GUEST_AUDIENCE,
    keys: [{
      keyId: kid,
      rsaPublicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    }],
    maxTokenAgeSeconds: 900,
    allowStagingGuestClaims: true,
  });
  const sessions = new PostgresVerifiedIdentitySessionStore(pool);
  await sessions.migrate();

  const diagnosticSinkLines: string[] = [];
  const tournamentHandler = createTournamentHttpHandler({
    verifier: stagingVerifier,
    sessions,
    claims: {
      getClaimForPlayer: async () => null,
      migrate: async () => undefined,
    } as never,
    writers: {} as never,
    fence: {} as never,
    pool,
    rankedHttpGate: explicitTestRankedHttpGateConfig(),
    actualRuntimeEnv: { NODE_ENV: 'test' } as NodeJS.ProcessEnv,
    diagnosticSink: (line) => {
      diagnosticSinkLines.push(line);
    },
    gameplayForSession: () => {
      throw new Error('gameplay_not_used');
    },
  });

  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const requestId = 'a'.repeat(32);
    res.setHeader('x-request-id', requestId);
    if (isStagingRankedRoute(req.url, req.method)) {
      void tournamentHandler(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(503);
          res.end(JSON.stringify({ error: 'TOURNAMENT_UNAVAILABLE' }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
    await pool.query('DROP TABLE IF EXISTS public.player_practice_completion CASCADE');
    await pool.query('DROP TABLE IF EXISTS public.player_badge_award CASCADE');
    await pool.query('DROP TABLE IF EXISTS public.badge_prestige_threshold CASCADE');
    await pool.end();
  });

  const verifiedBearer = () => mintStagingAccess({
    privateKey: pair.privateKey,
    kid,
    sub: verifiedPlayerId,
    accountType: 'verified',
    familyId: verifiedFamilyId,
    now,
  });
  const verifiedBearerB = () => mintStagingAccess({
    privateKey: pair.privateKey,
    kid,
    sub: verifiedPlayerBId,
    accountType: 'verified',
    familyId: verifiedFamilyBId,
    now,
  });
  const verifiedBearerC = () => mintStagingAccess({
    privateKey: pair.privateKey,
    kid,
    sub: verifiedPlayerCId,
    accountType: 'verified',
    familyId: verifiedFamilyCId,
    now,
  });
  const guestBearer = () => mintStagingAccess({
    privateKey: pair.privateKey,
    kid,
    sub: guestPlayerId,
    accountType: 'guest',
    familyId: guestFamilyId,
    now,
  });

  async function postSync(
    bearer: string,
    completions: unknown[],
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${base}${SYNC_PATH}`, {
      method: 'POST',
      headers: {
        authorization: bearer,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ completions }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  async function practiceMasterCount(playerId: string): Promise<number> {
    const r = await pool.query<{ c: string | number }>(
      `SELECT count(*)::int AS c FROM player_badge_award
       WHERE player_id = $1 AND badge_id = 'practice_master'`,
      [playerId],
    );
    return Number(r.rows[0]?.c ?? 0);
  }

  async function completionCount(playerId: string): Promise<number> {
    const r = await pool.query<{ c: string | number }>(
      `SELECT count(*)::int AS c FROM player_practice_completion WHERE player_id = $1`,
      [playerId],
    );
    return Number(r.rows[0]?.c ?? 0);
  }

  await t.test('inspector classifies badge sync as profile_badge_sync', () => {
    assert.equal(diagnosticRoute(SYNC_PATH), 'profile_badge_sync');
    assert.equal(isStagingRankedRoute(SYNC_PATH, 'POST'), true);
  });

  await t.test('privacy-safe badge sync diagnostics omit identifiers', () => {
    const lines: string[] = [];
    emitBadgeSyncDiagnostic(
      buildBadgeSyncDiagnostic('badge_sync_completed', {
        requestId: 'abcdef0123456789abcdef0123456789',
        submittedCount: 10,
        acceptedCount: 10,
        practiceMasterEarnedCount: 1,
        httpStatus: 200,
        durationMs: 12,
      }),
      (line) => lines.push(line),
    );
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(parsed.code, 'badge_sync_completed');
    assert.equal(parsed.submittedCount, 10);
    assert.equal(parsed.practiceMasterEarnedCount, 1);
    assert.equal('playerId' in parsed, false);
    assert.equal('completionId' in parsed, false);
  });

  await t.test('missing authentication returns 401 through ingress', async () => {
    const res = await fetch(`${base}${SYNC_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ completions: [] }),
    });
    assert.equal(res.status, 401);
  });

  await t.test('revoked family returns 401 through ingress', async () => {
    await pool.query(
      `UPDATE public.pzd_guest_families SET revoked_at=clock_timestamp() WHERE family_id=$1`,
      [verifiedFamilyId],
    );
    const res = await postSync(verifiedBearer(), []);
    assert.equal(res.status, 401);
    await pool.query(
      `UPDATE public.pzd_guest_families SET revoked_at=NULL WHERE family_id=$1`,
      [verifiedFamilyId],
    );
  });

  await t.test('guest authentication returns 403 through ingress', async () => {
    const res = await postSync(guestBearer(), batch('guest', 1));
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'RANKED_AUTH_REQUIRED');
  });

  await t.test('invalid payload rejected without persistence', async () => {
    const before = await completionCount(verifiedPlayerId);
    const bad = await fetch(`${base}${SYNC_PATH}`, {
      method: 'POST',
      headers: {
        authorization: verifiedBearer(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        awards: [{ badgeId: 'practice_master', evidenceKey: 'cheat' }],
      }),
    });
    assert.equal(bad.status, 400);
    const empty = await postSync(verifiedBearer(), [
      {
        completionId: 'bad-diff',
        completedAtMs: Date.parse('2026-11-01T12:00:00.000Z'),
        utcDate: '2026-11-01',
        difficulty: 'nightmare',
        rulesVersion: 'core-001.v3',
        generatorVersion: 'gen-001.v1',
      },
    ]);
    assert.equal(empty.status, 400);
    assert.equal(await completionCount(verifiedPlayerId), before);
  });

  await t.test('nine completions yield zero Practice Master; tenth awards one', async () => {
    const nine = batch('pm-a', 9);
    const r9 = await postSync(verifiedBearer(), nine);
    assert.equal(r9.status, 200);
    assert.equal(r9.body.insertedCompletions, 9);
    assert.equal(await practiceMasterCount(verifiedPlayerId), 0);

    const tenth = batch('pm-a', 10).slice(9);
    const r10 = await postSync(verifiedBearer(), tenth);
    assert.equal(r10.status, 200);
    assert.equal(r10.body.insertedCompletions, 1);
    assert.equal(await practiceMasterCount(verifiedPlayerId), 1);
  });

  await t.test('eleventh does not add Practice Master; twentieth awards second', async () => {
    const eleventh = batch('pm-a', 11).slice(10);
    const r11 = await postSync(verifiedBearer(), eleventh);
    assert.equal(r11.status, 200);
    assert.equal(await practiceMasterCount(verifiedPlayerId), 1);

    const rest = batch('pm-a', 20).slice(11);
    const r20 = await postSync(verifiedBearer(), rest);
    assert.equal(r20.status, 200);
    assert.equal(await practiceMasterCount(verifiedPlayerId), 2);
    assert.equal(await completionCount(verifiedPlayerId), 20);
  });

  await t.test('replaying the same batch is idempotent', async () => {
    const replay = await postSync(verifiedBearer(), batch('pm-a', 20));
    assert.equal(replay.status, 200);
    assert.equal(replay.body.insertedCompletions, 0);
    assert.equal(await practiceMasterCount(verifiedPlayerId), 2);
    assert.equal(await completionCount(verifiedPlayerId), 20);
  });

  await t.test('concurrent overlapping batches cannot duplicate awards', async () => {
    const player = verifiedPlayerBId;
    const bearer = verifiedBearerB();
    const firstTen = batch('conc', 10, '2026-10-01');
    const overlapping = [
      ...firstTen.slice(0, 5),
      ...batch('conc-extra', 5, '2026-10-11'),
    ];
    const [a, b] = await Promise.all([
      postSync(bearer, firstTen),
      postSync(bearer, overlapping),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(await practiceMasterCount(player), 1);
    assert.equal(await completionCount(player), 15);
  });

  await t.test('concurrent disjoint ninth+tenth completions award Practice Master once', async () => {
    const player = verifiedPlayerCId;
    const bearer = verifiedBearerC();
    const seed = await postSync(bearer, batch('lock-seed', 8, '2026-06-01'));
    assert.equal(seed.status, 200);
    assert.equal(await completionCount(player), 8);
    assert.equal(await practiceMasterCount(player), 0);

    const ninth = completion('lock-9', '2026-06-09');
    const tenth = completion('lock-10', '2026-06-10');
    const [r9, r10] = await Promise.all([
      postSync(bearer, [ninth]),
      postSync(bearer, [tenth]),
    ]);
    assert.equal(r9.status, 200);
    assert.equal(r10.status, 200);
    assert.equal(await completionCount(player), 10);
    assert.equal(await practiceMasterCount(player), 1);
    assert.equal(
      (r9.body.insertedCompletions as number) + (r10.body.insertedCompletions as number),
      2,
    );
  });

  await t.test('centralized diagnostic sink records badge sync events without PII', async () => {
    diagnosticSinkLines.length = 0;
    const res = await postSync(verifiedBearerC(), []);
    assert.equal(res.status, 200);
    assert.ok(diagnosticSinkLines.length >= 2);
    const parsed = diagnosticSinkLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const codes = new Set(parsed.map((e) => e.code));
    assert.ok(codes.has('badge_sync_received'));
    assert.ok(codes.has('badge_sync_completed'));
    for (const event of parsed) {
      assert.equal('playerId' in event, false);
      assert.equal('completionId' in event, false);
      assert.equal(event.requestId, 'a'.repeat(32));
    }
    // Inspector allowlist must include these codes (workflow regression).
    const inspector = readFileSync(
      join(root, '.github/workflows/staging-diagnostic-status.yml'),
      'utf8',
    );
    for (const code of [
      'badge_sync_received',
      'badge_sync_completed',
      'badge_sync_failed',
      'practice_completion_persisted',
      'practice_master_awarded',
    ]) {
      assert.match(inspector, new RegExp(`\\b${code}\\b`));
    }
    assert.match(inspector, /Practice badge sync operations/);
  });

  await t.test('account A cannot mutate or read account B evidence', async () => {
    const beforeB = await completionCount(verifiedPlayerBId);
    const beforePmB = await practiceMasterCount(verifiedPlayerBId);
    const cross = await postSync(verifiedBearer(), batch('cross-a', 1, '2026-09-01'));
    assert.equal(cross.status, 200);
    assert.equal(await completionCount(verifiedPlayerBId), beforeB);
    assert.equal(await practiceMasterCount(verifiedPlayerBId), beforePmB);

    const badgesA = await fetch(`${base}/v1/profile/me/badges`, {
      headers: { authorization: verifiedBearer() },
    });
    assert.equal(badgesA.status, 200);
    const bodyA = await badgesA.json() as { badges?: Array<{ badgeId?: string; earnedCount?: number }> };
    const pmA = bodyA.badges?.find((b) => b.badgeId === 'practice_master');
    assert.ok(pmA);
    assert.equal(pmA!.earnedCount, 2);

    const badgesB = await fetch(`${base}/v1/profile/me/badges`, {
      headers: { authorization: verifiedBearerB() },
    });
    assert.equal(badgesB.status, 200);
    const bodyB = await badgesB.json() as { badges?: Array<{ badgeId?: string; earnedCount?: number }> };
    const pmB = bodyB.badges?.find((b) => b.badgeId === 'practice_master');
    assert.ok(pmB);
    assert.equal(pmB!.earnedCount, 1);
  });

  await t.test('GET profile badges shows Practice Master after sync', async () => {
    const res = await fetch(`${base}/v1/profile/me/badges`, {
      headers: { authorization: verifiedBearer() },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as {
      badges?: Array<{ badgeId?: string; earnedCount?: number }>;
    };
    const pm = body.badges?.find((b) => b.badgeId === 'practice_master');
    assert.ok(pm);
    assert.equal(pm!.earnedCount, 2);
  });

  await t.test('On-Time badge path remains unaffected', async () => {
    const seriesId = randomUUID();
    await pool.query(
      `INSERT INTO tournament_daily_series_completion
         (series_id, player_id, completed_at_ms, original_utc_date, claim_started_at_ms)
       VALUES ($1, $2, $3, '2026-11-10', $3)`,
      [seriesId, verifiedPlayerId, Date.parse('2026-11-10T12:00:00.000Z')],
    );
    await pool.query(
      `INSERT INTO tournament_on_time_badge
         (series_id, awarded, claim_started_at_ms, original_utc_date)
       VALUES ($1, true, $2, '2026-11-10')`,
      [seriesId, Date.parse('2026-11-10T12:00:00.000Z')],
    );
    const res = await fetch(`${base}/v1/profile/me/badges`, {
      headers: { authorization: verifiedBearer() },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as {
      badges?: Array<{ badgeId?: string; earnedCount?: number }>;
    };
    const onTime = body.badges?.find((b) => b.badgeId === 'on_time');
    assert.ok(onTime);
    assert.equal(onTime!.earnedCount, 1);
    assert.equal(await practiceMasterCount(verifiedPlayerId), 2);
  });

  await t.test('unsupported methods stay rejected at ingress', async () => {
    const get = await fetch(`${base}${SYNC_PATH}`, {
      headers: { authorization: verifiedBearer() },
    });
    assert.equal(get.status, 404);
    const put = await fetch(`${base}${SYNC_PATH}`, {
      method: 'PUT',
      headers: {
        authorization: verifiedBearer(),
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(put.status, 404);
  });

  await t.test('transaction failure followed by retry preserves exactly-once milestones', async () => {
    const player = verifiedPlayerBId;
    const bearer = verifiedBearerB();
    const beforePm = await practiceMasterCount(player);
    const beforeCompletions = await completionCount(player);
    // Force a mid-txn failure via conflicting duplicate payload in one request.
    const conflict = await postSync(bearer, [
      completion('conflict-1', '2026-08-01'),
      {
        completionId: 'conflict-1',
        completedAtMs: Date.parse('2026-08-02T12:00:00.000Z'),
        utcDate: '2026-08-02',
        difficulty: 'easy',
        rulesVersion: 'core-001.v3',
        generatorVersion: 'gen-001.v1',
      },
    ]);
    assert.equal(conflict.status, 400);
    assert.equal(await practiceMasterCount(player), beforePm);
    assert.equal(await completionCount(player), beforeCompletions);

    const retry = await postSync(bearer, [completion('conflict-1', '2026-08-01')]);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.insertedCompletions, 1);
    assert.equal(await completionCount(player), beforeCompletions + 1);
    assert.equal(await practiceMasterCount(player), beforePm);
  });

  await t.test('missing schema returns SCHEMA_NOT_READY', async () => {
    await pool.query('DROP TABLE IF EXISTS public.player_practice_completion CASCADE');
    const res = await postSync(verifiedBearer(), batch('schema', 1, '2026-07-01'));
    assert.equal(res.status, 503);
    assert.equal(res.body.error, 'SCHEMA_NOT_READY');

    const restore = await pool.connect();
    try {
      await applyBadgeMigration(restore, dbName);
    } finally {
      restore.release();
    }
  });
});
