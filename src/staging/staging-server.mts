/**
 * Isolated staging bootstrap. Never exposes UAT token issuance or ranked routes.
 * DB migrations are an explicit separate operator action.
 */
import { createServer } from 'node:http';
import { createRequestPerformance, finishRequestPerformance, withRequestPerformance } from '../diagnostics/request-performance.mts';
import { buildHttpDiagnostic, diagnosticRoute, resolveRequestId } from '../diagnostics/http-correlation.mts';
import { StagingPerformanceMonitor } from '../diagnostics/staging-performance-monitor.mts';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { appendFileSync, lstatSync, readFileSync, renameSync, statSync } from 'node:fs';
import { createGuestAuthHttpHandler, guestAuthDiagnosticReason } from './guest-auth-http.mts';
import { PostgresStagingGuestAuth, GUEST_ISSUER, GUEST_AUDIENCE } from './guest-auth-service.mts';
import { createProviderAuthHttpHandler, providerAuthDiagnosticReason } from './provider-auth-http.mts';
import { PostgresProviderIdentityAuth } from './provider-identity-service.mts';
import { ProviderJwks } from './provider-jwks.mts';
import {
  assertExactActiveFamily,
  resolveCanonicalStagingPlayer,
  detectAccountClassColumn,
  detectIdentityImmutabilityReady,
  detectProviderSchemaReady,
} from './staging-access-token.mts';
import { PinnedRs256JwtVerifier } from '../tournament/auth/pinned-jwt-verifier.mts';
import { PostgresVerifiedIdentitySessionStore } from '../tournament/auth/postgres-verified-sessions.mts';
import { createStagingTournamentHandler } from './staging-tournament.mts';
import { isAccountScopedReadPath } from '../tournament/auth/tournament-http.mts';
import { assertWomboProofApiSchema,createWomboProofHandler } from '../wombo/wombo-proof-http.mts';
import { writerDenialDiagnostic } from '../tournament/auth/tournament-http.mts';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

function csvAudiences(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(',').map((part) => part.trim()).filter((part) => part.length > 0 && part.length <= 256);
}

/** Route diagnostic reports through the same verified guest/session handler as ranked moves. */
export function isStagingRankedRoute(url: string | undefined, method: string | undefined): boolean {
  if (!url) return false;
  const path = url.split('?', 1)[0] ?? '';
  const verb = (method ?? '').toUpperCase();
  return (path.startsWith('/v1/tournament/') && path !== '/v1/tournament/session') ||
    path === '/v1/profile/me/badges' ||
    // PZD-53/PZD-56: exact method+path only — never wildcard /v1/profile/*
    (path === '/v1/profile/me/personal-records' && verb === 'GET') ||
    (path === '/v1/profile/me/personal-records/practice/sync' && verb === 'POST') ||
    (path === '/v1/profile/me/badges/practice/sync' && verb === 'POST') ||
    (path === '/v1/profile/me/public-settings' && (verb === 'GET' || verb === 'PATCH')) ||
    (path === '/v1/profile/me/avatar' && (verb === 'PUT' || verb === 'DELETE')) ||
    (path === '/v1/profile/me/blocks' && verb === 'GET') ||
    (path === '/v1/profile/me/public-data' && verb === 'DELETE') ||
    (path === '/v1/profile/support' && verb === 'GET') ||
    (path === '/v1/moderation/reports' && verb === 'GET') ||
    (path === '/v1/moderation/avatars' && verb === 'GET') ||
    (/^\/v1\/moderation\/avatars\/[0-9a-f-]{36}$/.test(path) && verb === 'GET') ||
    (/^\/v1\/moderation\/avatars\/[0-9a-f-]{36}\/resolve$/.test(path) && verb === 'POST') ||
    (/^\/v1\/moderation\/reports\/[0-9a-f-]{36}\/resolve$/.test(path) && verb === 'POST') ||
    (/^\/v1\/players\/[0-9a-f-]{36}\/profile$/.test(path) && verb === 'GET') ||
    (/^\/v1\/players\/[0-9a-f-]{36}\/avatar$/.test(path) && verb === 'GET') ||
    (/^\/v1\/players\/[0-9a-f-]{36}\/reports$/.test(path) && verb === 'POST') ||
    (/^\/v1\/players\/[0-9a-f-]{36}\/block$/.test(path) && (verb === 'PUT' || verb === 'DELETE')) ||
    (path === '/v1/diagnostics/reports' && verb === 'POST');
}

export function stagingConfig(env: NodeJS.ProcessEnv = process.env) {
  if (env.PZD_RUNTIME_PROFILE !== 'staging') throw new Error('PZD_RUNTIME_PROFILE must be staging');
  if (env.PZD_RANKED_HTTP_ENABLED === 'true') throw new Error('Global ranked HTTP flag is forbidden in staging');
  if (env.PZD_STAGING_TOURNAMENT_ENABLED === 'true' && env.PZD_STAGING_GUEST_AUTH_ENABLED !== 'true') {
    throw new Error('Staging tournament requires guest authentication');
  }
  if (env.PZD_STAGING_SAME_DEVICE_RECOVERY_ENABLED === 'true' &&
      env.PZD_STAGING_TOURNAMENT_ENABLED !== 'true') {
    throw new Error('Staging recovery requires staging tournament');
  }
  if (env.PZD_UAT_APPLY_MIGRATIONS === '1') throw new Error('Automatic migrations are forbidden');
  const host = env.PZD_STAGING_HOST ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('Staging must bind to loopback only');
  const port = Number(env.PZD_STAGING_PORT ?? '8787');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid staging port');
  const databaseUrl = env.PZD_STAGING_DATABASE_URL;
  if (!databaseUrl) throw new Error('PZD_STAGING_DATABASE_URL is required');
  const url = new URL(databaseUrl);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/pzd_staging') {
    throw new Error('Staging DB must be the isolated local pzd_staging database');
  }
  const guestAuthEnabled = env.PZD_STAGING_GUEST_AUTH_ENABLED === 'true';
  const guestRetryEnabled = env.PZD_STAGING_GUEST_RETRY_ENABLED === 'true';
  if (guestRetryEnabled && !guestAuthEnabled) throw new Error('Guest retry requires guest auth');
  const keyPath = env.PZD_STAGING_GUEST_SIGNING_KEY_FILE;
  const keyId = env.PZD_STAGING_GUEST_SIGNING_KID;
  if (guestAuthEnabled && (!keyPath || !keyPath.startsWith('/') || !keyId || !/^[A-Za-z0-9_-]{1,128}$/.test(keyId))) {
    throw new Error('Staging guest auth requires absolute private key path and pinned kid');
  }
  const appleAudiences = csvAudiences(env.PZD_STAGING_APPLE_AUDIENCES);
  const googleAudiences = csvAudiences(env.PZD_STAGING_GOOGLE_AUDIENCES);
  assertStagingAppleAudiences(appleAudiences);
  return {
    host, port, databaseUrl, guestAuthEnabled, guestRetryEnabled, keyPath, keyId,
    appleAudiences, googleAudiences,
  };
}

/** Staging Apple audience is the staging iOS Bundle ID only. Production Bundle
 * ID and mixed lists fail closed so a production identity token cannot mint a
 * staging session. Empty remains allowed until the owner sets the env var. */
export const STAGING_APPLE_BUNDLE_ID = 'app.puzzleduel.puzzleDuelMobile.staging';
export const PRODUCTION_APPLE_BUNDLE_ID = 'app.puzzleduel.puzzleDuelMobile';

export function assertStagingAppleAudiences(audiences: readonly string[]): void {
  if (!audiences.length) return;
  if (audiences.includes(PRODUCTION_APPLE_BUNDLE_ID)) {
    throw new Error('Staging Apple audiences must not include the production Bundle ID');
  }
  if (audiences.length !== 1 || audiences[0] !== STAGING_APPLE_BUNDLE_ID) {
    throw new Error('Staging Apple audiences must be exactly the staging Bundle ID');
  }
}

export async function startStagingServer(env: NodeJS.ProcessEnv = process.env) {
  const config = stagingConfig(env);
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 3, connectionTimeoutMillis: 3000 });
  try {
    await pool.query('SELECT 1');
    // Shared private staging sink for HTTP and session lifecycle events.
    // Do not let diagnostic I/O affect authentication or tournament behavior.
    const appendStagingDiagnostic = (line: string) => {
      console.log(line);
      const path = '/home/pzd-staging/pzd-staging/http-diagnostics.log';
      try {
        const existing = lstatSync(path, { throwIfNoEntry: false });
        if (existing?.isSymbolicLink() || (existing && !existing.isFile())) {
          throw new Error('Unsafe diagnostic log path');
        }
        if (existing && existing.size + Buffer.byteLength(line) + 1 > 5 * 1024 * 1024) {
          renameSync(path, path + '.1');
        }
        appendFileSync(path, line + '\n', { mode: 0o600 });
      } catch {
        console.warn('Staging diagnostic file unavailable');
      }
    };
    let guestHandler: ReturnType<typeof createGuestAuthHttpHandler> | undefined;
    let providerHandler: ReturnType<typeof createProviderAuthHttpHandler> | undefined;
    let tournamentHandler: ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>) | undefined;
    let sessionHandler: ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>) | undefined;
    let womboHandler: ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>) | undefined;
    if (config.guestAuthEnabled) {
      // Fail closed if the migration has not been explicitly applied.
      for (const table of ['pzd_guest_accounts', 'pzd_guest_families', 'pzd_guest_refresh']) {
        const result = await pool.query<{ exists: string | null }>('SELECT to_regclass($1) AS exists', [table]);
        if (!result.rows[0]?.exists) throw new Error('Guest auth schema is not ready');
      }
      const keyFile = config.keyPath!;
      if ((statSync(keyFile).mode & 0o077) !== 0) throw new Error('Guest signing key permissions are too broad');
      const privateKey = createPrivateKey(readFileSync(keyFile));
      if (privateKey.asymmetricKeyType !== 'rsa' ||
          (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
        throw new Error('Guest signing key must be RSA 2048 or stronger');
      }
      if (config.guestRetryEnabled) {
        const ready = await pool.query<{ present: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM information_schema.columns
            WHERE table_schema='public' AND table_name='pzd_guest_refresh'
              AND column_name='rotation_id_digest') AS present`,
        );
        if (ready.rows[0]?.present !== true) throw new Error('Guest retry schema is not ready');
      }
      const accountClassEnabled = await detectAccountClassColumn(pool);
      guestHandler = createGuestAuthHttpHandler(
        new PostgresStagingGuestAuth(
          pool, privateKey, config.keyId!, config.guestRetryEnabled, accountClassEnabled,
        ),
      );
      const verifier = new PinnedRs256JwtVerifier({
        issuer: GUEST_ISSUER, audience: GUEST_AUDIENCE,
        keys: [{ keyId: config.keyId!, rsaPublicKeyPem: createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString() }],
        maxTokenAgeSeconds: 900, allowStagingGuestClaims: true,
      });
      // Only the isolated tournament runtime opens the new proof inbox.
      // Guest-only auth verification does not expose a legacy XP fallback.
      if (env.PZD_STAGING_TOURNAMENT_ENABLED === 'true') {
        await assertWomboProofApiSchema(pool);
        const replayWombo = createWomboProofHandler(pool,{pendingPerPlayer:4,pendingGlobal:256,openGlobal:1024});
        womboHandler = async (req,res)=>{
          let playerId:string;
          try{
            const identity=verifier.verifyAuthorizationHeader(req.headers.authorization);
            if(identity.accountType!=='verified'||!identity.familyId)throw new Error('UNAUTHENTICATED');
            playerId=await resolveCanonicalStagingPlayer({pool,playerId:identity.subject,
              familyId:identity.familyId,expectedAccountType:'verified'});
          }catch{
            res.writeHead(401);res.end(JSON.stringify({error:'UNAUTHENTICATED'}));return;
          }
          await replayWombo(req,res,playerId);
        };
      }
      const authorizeExactFamily = async (
        playerId: string,
        familyId: string | undefined,
        expectedAccountType: 'guest' | 'verified',
      ): Promise<boolean> => {
        if (!familyId) return false;
        try {
          await assertExactActiveFamily({
            pool,
            playerId,
            familyId,
            expectedAccountType,
            accountClassEnabled,
          });
          return true;
        } catch {
          return false;
        }
      };
      // Short-circuit: never probe immutability triggers until 0005/0006 tables exist.
      const providerSchemaReady = await detectProviderSchemaReady(pool);
      const identityImmutabilityReady = providerSchemaReady
        ? await detectIdentityImmutabilityReady(pool)
        : false;
      if (providerSchemaReady && identityImmutabilityReady) {
        providerHandler = createProviderAuthHttpHandler({
          pool,
          identity: new PostgresProviderIdentityAuth(pool, privateKey, config.keyId!),
          jwks: new ProviderJwks(),
          config: {
            appleAudiences: config.appleAudiences,
            googleAudiences: config.googleAudiences,
          },
          guestVerifier: verifier,
          requireExactActiveGuestFamily: async (playerId, familyId) =>
            authorizeExactFamily(playerId, familyId, 'guest'),
        });
      }
      const sessions = new PostgresVerifiedIdentitySessionStore(pool,{canonicalStagingSubject:env.PZD_STAGING_TOURNAMENT_ENABLED==='true'});
      for (const table of ['tournament_verified_identity', 'tournament_auth_session']) {
        const result = await pool.query<{ exists: string | null }>('SELECT to_regclass($1) AS exists', [table]);
        if (!result.rows[0]?.exists) throw new Error('Tournament session schema is not ready');
      }
      if (env.PZD_STAGING_TOURNAMENT_ENABLED === 'true') {
        const provenanceKey = env.PZD_F2B_PROVENANCE_KEY ?? '';
        const rankedHandler = await createStagingTournamentHandler(
          pool,
          privateKey,
          config.keyId!,
          provenanceKey,
          { diagnosticSink: appendStagingDiagnostic },
        );
        tournamentHandler = async (req, res) => {
          // The guarded inner handler verifies JWT + exact family + mapping
          // for these paths. Avoid a duplicate JWT and DB auth before it.
          if(isAccountScopedReadPath(new URL(req.url??'/','http://127.0.0.1').pathname)){
            await rankedHandler(req,res);return;
          }
          let identity;
          try { identity = verifier.verifyAuthorizationHeader(req.headers.authorization); }
          catch { res.writeHead(401); res.end(JSON.stringify({ error: 'UNAUTHENTICATED' })); return; }
          const accountType = identity.accountType;
          if (!accountType ||
              !(await authorizeExactFamily(identity.subject, identity.familyId, accountType))) {
            res.writeHead(401); res.end(JSON.stringify({ error: 'UNAUTHENTICATED' })); return;
          }
          await rankedHandler(req, res);
        };
      }
      sessionHandler = async (req, res) => {
        const method = req.method ?? 'GET';
        const trace = (stage: string) => {
          // Fixed stage strings only: no player, device, token or session material.
          // Ingress resolves the ID once and stores it on the response.
          // Never regenerate it here: invalid/missing client IDs must still correlate.
          const requestId = res.getHeader('x-request-id');
          if (typeof requestId !== 'string') return;
          appendStagingDiagnostic(JSON.stringify({
            timestamp: new Date().toISOString(),
            code: 'staging_session_transition',
            requestId,
            operation: 'tournament_session',
            stage,
          }));
        };
        trace('session_request_begin');
        if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) {
          res.writeHead(404); res.end(JSON.stringify({ error: 'NOT_FOUND' })); return;
        }
        if (req.headers['transfer-encoding'] !== undefined ||
            (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) {
          res.writeHead(400); res.end(JSON.stringify({ error: 'MALFORMED_REQUEST' })); return;
        }
        let identity;
        try { identity = verifier.verifyAuthorizationHeader(req.headers.authorization); }
        catch { trace('jwt_verification_rejected'); res.writeHead(401); res.end(JSON.stringify({ error: 'UNAUTHENTICATED' })); return; }
        const accountType = identity.accountType;
        if (!accountType ||
            !(await authorizeExactFamily(identity.subject, identity.familyId, accountType))) {
          trace('guest_family_inactive');
          res.writeHead(401); res.end(JSON.stringify({ error: 'UNAUTHENTICATED' })); return;
        }
        if (method === 'POST') {
          trace('new_session_open_begin');
          const opened = await sessions.openAfterVerifiedJwt(identity);
          trace('new_session_open_ok');
          res.writeHead(201); res.end(JSON.stringify(opened)); return;
        }
        const secret = req.headers['x-pzd-session-secret'];
        if (typeof secret !== 'string') {
          trace('session_secret_missing');
          res.writeHead(401); res.end(JSON.stringify({ error: 'UNAUTHENTICATED' })); return;
        }
        if (method === 'DELETE') {
          const revoked = await sessions.revokeSession(identity, secret);
          trace(revoked ? 'session_revoke_ok' : 'session_revoke_rejected');
          res.writeHead(revoked ? 204 : 401);
          res.end(revoked ? '' : JSON.stringify({ error: 'UNAUTHENTICATED' })); return;
        }
        const verified = method === 'PATCH'
          ? await sessions.renewActiveSession(identity, secret)
          : await sessions.authenticateVerifiedSession(identity, secret);
        if (!verified) {
          trace(method === 'PATCH' ? 'session_renew_rejected' : 'session_restore_rejected');
          res.writeHead(401); res.end(JSON.stringify({ error: 'UNAUTHENTICATED' })); return;
        }
        trace(method === 'PATCH' ? 'session_renew_ok' : 'session_restore_ok');
        res.writeHead(200); res.end(JSON.stringify(verified));
      };

    }
    const monitor = new StagingPerformanceMonitor('api', () => ({
      total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount,
    }));
    const server = createServer((req, res) => {
      // Staging-only: correlate iOS x-request-id with backend responses.
      // Store only allowlisted status/method/duration metadata, never headers or URLs.
      const requestId = resolveRequestId(req.headers['x-request-id']);
      res.setHeader('x-request-id', requestId);
      const perf = createRequestPerformance();
      if (!(req.method === 'GET' && req.url === '/healthz')) {
        const started = process.hrtime.bigint();
        res.once('finish', () => {
          const entry = buildHttpDiagnostic({
            requestId,
            operation: req.url?.split('?', 1)[0] === '/v1/diagnostics/reports'
              ? 'diagnostic_report' : 'tournament_http',
            route: diagnosticRoute(req.url),
            errorCode: providerAuthDiagnosticReason(res)
              ?? guestAuthDiagnosticReason(res)
              ?? res.getHeader('x-pzd-error-code'),
            writerDenial: writerDenialDiagnostic(res),
            method: req.method ?? 'OTHER',
            status: res.statusCode,
            durationMs: Number(process.hrtime.bigint() - started) / 1_000_000,
          });
          const performance = finishRequestPerformance(perf);
          monitor.recordHttp(entry.route, entry.status, entry.durationMs, entry.errorCode);
          appendStagingDiagnostic(JSON.stringify({ ...entry, ...(Object.keys(performance).length ? { performance } : {}) }));
        });
      }
      res.setHeader('cache-control', 'no-store');
      res.setHeader('content-type', 'application/json');
      // Session lifecycle is handled separately; tournament HTTP must not shadow it.
      if (tournamentHandler && isStagingRankedRoute(req.url, req.method)) {
        const handler = tournamentHandler;
        void withRequestPerformance(perf, () => handler(req, res)).catch(() => {
          if (!res.headersSent) {
            res.writeHead(503); res.end(JSON.stringify({ error: 'TOURNAMENT_UNAVAILABLE' }));
          } else { res.destroy(); }
        });
        return;
      }
      if (sessionHandler && req.url === '/v1/tournament/session') {
        void sessionHandler(req, res).catch(() => {
          if (!res.headersSent) {
            res.writeHead(503); res.end(JSON.stringify({ error: 'AUTH_UNAVAILABLE' }));
          } else { res.destroy(); }
        });
        return;
      }
      if (providerHandler && req.url?.startsWith('/v1/auth/providers/')) {
        void providerHandler(req, res).then(handled => {
          if (!handled && !res.headersSent) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'NOT_FOUND' }));
          }
        }).catch(() => {
          if (!res.headersSent) {
            res.writeHead(503);
            res.end(JSON.stringify({ error: 'AUTH_UNAVAILABLE' }));
          }
        });
        return;
      }
      if (guestHandler && req.url?.startsWith('/v1/auth/')) {
        void guestHandler(req, res).then(handled => {
          if (!handled && !res.headersSent) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'NOT_FOUND' }));
          }
        }).catch(() => {
          if (!res.headersSent) {
            res.writeHead(503);
            res.end(JSON.stringify({ error: 'AUTH_UNAVAILABLE' }));
          }
        });
        return;
      }
      if (womboHandler && req.url?.split('?', 1)[0] === '/v1/wombo/replay') {
        const handler = womboHandler;
        void handler(req, res).catch(() => {
          if (!res.headersSent) {
            res.writeHead(503);
            res.end(JSON.stringify({ error: 'WOMBO_UNAVAILABLE' }));
          } else {
            res.destroy();
          }
        });
        return;
      }
      if (req.method !== 'GET' || req.url !== '/healthz') {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'NOT_FOUND' }));
        return;
      }
      void pool.query('SELECT 1').then(() => {
        res.writeHead(200);
        res.end(JSON.stringify({ status: 'ok', service: 'pzd-staging-bootstrap' }));
      }).catch(() => {
        res.writeHead(503);
        res.end(JSON.stringify({ status: 'unavailable' }));
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, resolve);
      });
    } catch (error) {
      throw error;
    }
    // Optional one-time local PG service discovery; no periodic DB queries,
    // no startup dependency and no additional per-request SQL.
    monitor.start();
    void pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      .then(result => monitor.identifyPostgres(result.rows[0]?.pid ?? 0)).catch(() => {});
    server.once('close', () => { void monitor.stop(); });
    const shutdown = () => {
      server.close(() => { void pool.end(); });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    console.log('PZD staging bootstrap listening on loopback');
    return { server, pool };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStagingServer().catch((error: unknown) => {
    console.error('Staging startup refused:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

