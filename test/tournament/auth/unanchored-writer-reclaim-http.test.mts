/**
 * PZD-55 HTTP rejection coverage for reclaim-writer (guest + cross-account).
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';

import { ControllableClock } from '../../../src/tournament/ingress/clock.mts';
import { PostgresAdmissionJournal } from '../../../src/tournament/ingress/postgres-journal.mts';
import { PostgresSeriesFenceStore } from '../../../src/tournament/ingress/series-fence.mts';
import { PinnedRs256JwtVerifier } from '../../../src/tournament/auth/pinned-jwt-verifier.mts';
import { PostgresVerifiedIdentitySessionStore } from '../../../src/tournament/auth/postgres-verified-sessions.mts';
import { PostgresSeriesWriterStore } from '../../../src/tournament/auth/series-writer-binding.mts';
import { createTournamentHttpHandler } from '../../../src/tournament/auth/tournament-http.mts';
import { PostgresUnanchoredWriterReclaim } from '../../../src/tournament/auth/unanchored-writer-reclaim.mts';
import { explicitTestRankedHttpGateConfig } from '../../../src/tournament/auth/ranked-feature-gate.mts';
import { AtomicDailyClaimBootstrap } from '../../../src/tournament/claims/atomic-claim-bootstrap.mts';
import {
  digestManifestPayload,
  PinnedManifestRegistry,
} from '../../../src/tournament/claims/pinned-manifest-registry.mts';
import {
  TrustedGameplayService,
  PostgresTrustedChallengeStore,
  PostgresAcceptedMoveLedger,
  PostgresAuthoritativeSnapshotStore,
  PostgresTrustedUnitOfWork,
} from '../../../src/tournament/adjudication/index.mts';
import { AtomicDeviceHandoffUnitOfWork } from '../../../src/tournament/adjudication/atomic-device-handoff.mts';
import type { SessionAuthorizationGateway } from '../../../src/tournament/auth/session-authorization-gateway.mts';
import { resolveActiveSubgameOrdinal } from '../../../src/tournament/claims/active-ordinal.mts';

const url = process.env.PZD_INGRESS_DATABASE_URL;
assert.ok(url, 'PostgreSQL 18 required; never skip reclaim HTTP tests');

test('guest and cross-account reclaim-writer are rejected over HTTP', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 12 });
  for (const sql of [
    'DROP TABLE IF EXISTS tournament_writer_recovery_challenge',
    'ALTER TABLE IF EXISTS tournament_series_writer DROP COLUMN IF EXISTS original_device_credential_id',
    'ALTER TABLE IF EXISTS tournament_auth_session DROP COLUMN IF EXISTS device_credential_id',
    'DROP TABLE IF EXISTS tournament_device_credential',
    'DROP TABLE IF EXISTS tournament_series_writer',
    'DROP TABLE IF EXISTS authoritative_game_snapshot',
    'DROP TABLE IF EXISTS accepted_move_ledger',
    'DROP TABLE IF EXISTS trusted_challenge_binding',
    'DROP TABLE IF EXISTS series_fence_state',
    'DROP TABLE IF EXISTS tournament_daily_claim CASCADE',
    'DROP TABLE IF EXISTS command_admission_journal',
    'DROP TABLE IF EXISTS tournament_auth_session',
    'DROP TABLE IF EXISTS tournament_verified_identity',
  ]) await pool.query(sql);

  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = 'https://staging.puzzle-duel.app';
  const audience = 'puzzle-duel-api';
  const verifier = new PinnedRs256JwtVerifier({
    issuer,
    audience,
    keys: [{
      keyId: 'test',
      rsaPublicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    }],
    maxTokenAgeSeconds: 3600,
    allowStagingGuestClaims: true,
  });

  function bearer(sub: string, accountType?: 'guest' | 'verified'): string {
    const now = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test' }))
      .toString('base64url');
    const body = Buffer.from(JSON.stringify({
      iss: issuer,
      aud: audience,
      sub,
      iat: now - 10,
      exp: now + 250,
      ...(accountType
        ? {
            account_type: accountType,
            fid: '11111111-1111-4111-8111-111111111111',
          }
        : {}),
    })).toString('base64url');
    const msg = `${head}.${body}`;
    return `Bearer ${msg}.${sign('RSA-SHA256', Buffer.from(msg), pair.privateKey).toString('base64url')}`;
  }

  const fixture = JSON.parse(readFileSync(
    'docs/contracts/gameplay/v3/fixtures/V3-01-legal-placement.json', 'utf8',
  )) as { initialState: unknown };
  const subgames = [1, 2, 3, 4, 5, 6].map((ordinal) => ({
    ordinal,
    challengeId: `http-reclaim-${ordinal}`,
    generatorVersion: 'gen-001.v1-adapter-test',
    contentVersion: 'http-reclaim',
    initialState: fixture.initialState,
  }));
  const contentVersion = 'http-reclaim-manifest';
  const digest = digestManifestPayload(contentVersion, subgames);
  const manifests = new PinnedManifestRegistry(
    [{ digest, contentVersion, subgames }],
    digest,
  );

  const sessions = new PostgresVerifiedIdentitySessionStore(pool);
  await sessions.migrate();
  const claims = new AtomicDailyClaimBootstrap(pool, manifests, {
    anchorOriginalDevice: false,
  });
  await claims.migrate();
  const reclaim = new PostgresUnanchoredWriterReclaim(pool);
  const writers = new PostgresSeriesWriterStore(pool);
  const fence = new PostgresSeriesFenceStore(pool);
  await fence.migrate();
  const clock = new ControllableClock(new Date());
  const journal = new PostgresAdmissionJournal(pool, clock);
  await journal.migrate();
  const uow = new PostgresTrustedUnitOfWork(pool);
  await uow.migrate();

  const handler = createTournamentHttpHandler({
    verifier,
    sessions,
    claims,
    writers,
    unanchoredWriterReclaim: reclaim,
    fence,
    pool,
    provenanceKey: 'x'.repeat(32),
    rankedHttpGate: explicitTestRankedHttpGateConfig(),
    actualRuntimeEnv: { NODE_ENV: 'test' } as NodeJS.ProcessEnv,
    gameplayForSession: (gateway: SessionAuthorizationGateway) =>
      new TrustedGameplayService({
        journal,
        fence,
        challenges: new PostgresTrustedChallengeStore(pool),
        ledger: new PostgresAcceptedMoveLedger(pool),
        snapshots: new PostgresAuthoritativeSnapshotStore(pool),
        clock,
        authorization: gateway,
        postgresUow: uow,
        deviceHandoffUow: new AtomicDeviceHandoffUnitOfWork(pool),
        resolveActiveOrdinal: (seriesKey, playerId) =>
          resolveActiveSubgameOrdinal(pool, seriesKey, playerId),
      }),
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const openOwner = await fetch(`${base}/v1/tournament/session`, {
      method: 'POST',
      headers: { authorization: bearer('owner-reclaim-http', 'verified') },
    });
    assert.equal(openOwner.status, 201);
    const ownerSession = await openOwner.json() as {
      sessionSecret: string;
      sessionId: string;
    };

    const claimRes = await fetch(`${base}/v1/tournament/claims/daily`, {
      method: 'POST',
      headers: {
        authorization: bearer('owner-reclaim-http', 'verified'),
        'x-pzd-session-secret': ownerSession.sessionSecret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        originalUtcDate: new Date().toISOString().slice(0, 10),
      }),
    });
    assert.ok(claimRes.status === 200 || claimRes.status === 201);
    const claim = await claimRes.json() as { seriesId: string };
    assert.ok(claim.seriesId);

    await pool.query(
      `UPDATE tournament_auth_session SET expires_at_ms = 1 WHERE session_id = $1`,
      [ownerSession.sessionId],
    );

    const openGuest = await fetch(`${base}/v1/tournament/session`, {
      method: 'POST',
      headers: { authorization: bearer('guest-reclaim-http', 'guest') },
    });
    assert.equal(openGuest.status, 201);
    const guestSession = await openGuest.json() as { sessionSecret: string };

    const guestRes = await fetch(
      `${base}/v1/tournament/series/${claim.seriesId}/reclaim-writer`,
      {
        method: 'POST',
        headers: {
          authorization: bearer('guest-reclaim-http', 'guest'),
          'x-pzd-session-secret': guestSession.sessionSecret,
          'content-length': '0',
        },
      },
    );
    assert.equal(guestRes.status, 403);
    assert.equal((await guestRes.json() as { error: string }).error, 'RANKED_AUTH_REQUIRED');

    const openOther = await fetch(`${base}/v1/tournament/session`, {
      method: 'POST',
      headers: { authorization: bearer('other-reclaim-http', 'verified') },
    });
    assert.equal(openOther.status, 201);
    const otherSession = await openOther.json() as { sessionSecret: string };

    const crossRes = await fetch(
      `${base}/v1/tournament/series/${claim.seriesId}/reclaim-writer`,
      {
        method: 'POST',
        headers: {
          authorization: bearer('other-reclaim-http', 'verified'),
          'x-pzd-session-secret': otherSession.sessionSecret,
          'content-length': '0',
        },
      },
    );
    assert.equal(crossRes.status, 409);
    const crossError = (await crossRes.json() as { error: string }).error;
    // Fail-closed: foreign verified session must never reclaim another player's writer.
    assert.ok(
      crossError === 'SERIES_NOT_OWNED' || crossError === 'RECOVERY_NOT_ELIGIBLE',
      crossError,
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await pool.end();
  }
});
