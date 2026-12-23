/**
 * PZD-67: historical rejected advance key + changed writer generation.
 * PostgreSQL + HTTP. Isolated test database only; never staging.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { applyMove, parseGameState, type GameState } from '../../../src/engine/core001v3/index.mts';
import { ControllableClock } from '../../../src/tournament/ingress/clock.mts';
import { PostgresAdmissionJournal } from '../../../src/tournament/ingress/postgres-journal.mts';
import { PostgresSeriesFenceStore } from '../../../src/tournament/ingress/series-fence.mts';
import { PinnedRs256JwtVerifier } from '../../../src/tournament/auth/pinned-jwt-verifier.mts';
import { PostgresVerifiedIdentitySessionStore } from '../../../src/tournament/auth/postgres-verified-sessions.mts';
import { PostgresSeriesWriterStore } from '../../../src/tournament/auth/series-writer-binding.mts';
import { createTournamentHttpHandler } from '../../../src/tournament/auth/tournament-http.mts';
import { PostgresUnanchoredWriterReclaim } from '../../../src/tournament/auth/unanchored-writer-reclaim.mts';
import { PostgresSameDeviceRecovery } from '../../../src/tournament/auth/postgres-same-device-recovery.mts';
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
assert.ok(url, 'PostgreSQL 18 required; never skip advance payload-conflict HTTP tests');

type Json = Record<string, unknown>;

function chooseMove(state: GameState): { offerIndex: 0 | 1 | 2; row: number; column: number } | null {
  for (const offerIndex of [0, 1, 2] as const) {
    for (let row = 0; row < state.boardSize; row += 1) {
      for (let column = 0; column < state.boardSize; column += 1) {
        const result = applyMove(state, { offerIndex, tap: { row, column } });
        if (result.kind === 'applied') return { offerIndex, row, column };
      }
    }
  }
  return null;
}

test('historical rejected advance key conflicts after writer generation change, then E3 advances once', async () => {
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

  function bearer(sub: string): string {
    const now = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({
      iss: issuer, aud: audience, sub, iat: now - 10, exp: now + 3500,
      account_type: 'verified', fid: '11111111-1111-4111-8111-111111111111',
    })).toString('base64url');
    const msg = `${head}.${body}`;
    return `Bearer ${msg}.${sign('RSA-SHA256', Buffer.from(msg), pair.privateKey).toString('base64url')}`;
  }

  const fixture = JSON.parse(readFileSync(
    'docs/contracts/gameplay/v3/fixtures/V3-01-legal-placement.json', 'utf8',
  )) as { initialState: unknown };
  const subgames = [1, 2, 3, 4, 5, 6].map((ordinal) => ({
    ordinal,
    challengeId: `http-advance-${ordinal}`,
    generatorVersion: 'gen-001.v1-adapter-test',
    contentVersion: 'http-advance',
    initialState: fixture.initialState,
  }));
  const contentVersion = 'http-advance-manifest';
  const digest = digestManifestPayload(contentVersion, subgames);
  const manifests = new PinnedManifestRegistry([{ digest, contentVersion, subgames }], digest);

  const sessions = new PostgresVerifiedIdentitySessionStore(pool);
  await sessions.migrate();
  const claims = new AtomicDailyClaimBootstrap(pool, manifests, { anchorOriginalDevice: false });
  await claims.migrate();
  const recovery = new PostgresSameDeviceRecovery(pool);
  await recovery.migrate();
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

  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;
  const authorization = bearer('advance-conflict-http');

  async function open(): Promise<{ secret: string; sessionId: string }> {
    const response = await fetch(`${base}/v1/tournament/session`, {
      method: 'POST', headers: { authorization },
    });
    assert.equal(response.status, 201);
    const json = await response.json() as { sessionSecret: string; sessionId: string };
    return { secret: json.sessionSecret, sessionId: json.sessionId };
  }

  function client(secret: string) {
    return async function request(method: string, path: string, body?: unknown) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization,
          'x-pzd-session-secret': secret,
          ...(body === undefined ? { 'content-length': '0' } : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, json: text ? JSON.parse(text) as Json : null };
    };
  }

  async function playUntilEnded(api: ReturnType<typeof client>, seriesId: string, generation: number) {
    for (let guard = 0; guard < 20; guard += 1) {
      const view = await api('GET', `/v1/tournament/series/${seriesId}/board`);
      assert.equal(view.status, 200, JSON.stringify(view.json));
      if (view.json?.awaitAdvance === true || view.json?.gameStatus === 'ended') return view;
      const state = parseGameState(view.json?.state);
      const choice = chooseMove(state);
      assert.ok(choice, 'legal move');
      const applied = await api('POST', `/v1/tournament/series/${seriesId}/commands`, {
        commandType: 'move',
        idempotencyKey: `move-${seriesId}-${view.json?.ordinal}-${view.json?.boardRevision}`,
        move: {
          offerIndex: choice.offerIndex,
          tap: [choice.row, choice.column],
          expectedBoardRevision: Number(view.json?.boardRevision),
          writerGeneration: generation,
        },
      });
      assert.equal(applied.status, 200, JSON.stringify(applied.json));
    }
    throw new Error('board did not end');
  }

  try {
    const first = await open();
    let api = client(first.secret);
    const today = new Date().toISOString().slice(0, 10);
    const claim = await api('POST', '/v1/tournament/claims/daily', { originalUtcDate: today });
    assert.equal(claim.status, 201, JSON.stringify(claim.json));
    const seriesId = String(claim.json?.seriesId);
    let generation = Number(claim.json?.writerGeneration ?? 1);

    for (const ordinal of [1, 2]) {
      await playUntilEnded(api, seriesId, generation);
      const advanced = await api('POST', `/v1/tournament/series/${seriesId}/commands`, {
        commandType: 'advance',
        idempotencyKey: `advance-${seriesId}-${ordinal}`,
      });
      assert.equal(advanced.status, 200, JSON.stringify(advanced.json));
    }

    const historicalKey = `advance-${seriesId}-3`;
    const premature = await api('POST', `/v1/tournament/series/${seriesId}/commands`, {
      commandType: 'advance',
      idempotencyKey: historicalKey,
    });
    assert.equal(premature.status, 409, JSON.stringify(premature.json));
    assert.equal(premature.json?.error, 'ADVANCE_NOT_ELIGIBLE');

    const ended = await playUntilEnded(api, seriesId, generation);
    assert.equal(ended.json?.ordinal, 3);
    assert.equal(ended.json?.awaitAdvance, true);

    await pool.query(
      `UPDATE tournament_auth_session SET expires_at_ms = 1 WHERE session_id = $1`,
      [first.sessionId],
    );
    const restored = await open();
    api = client(restored.secret);
    const reclaimed = await api('POST', `/v1/tournament/series/${seriesId}/reclaim-writer`);
    assert.equal(reclaimed.status, 200, JSON.stringify(reclaimed.json));
    generation = Number(reclaimed.json?.writerGeneration);
    assert.ok(generation >= 2, `writer generation ${generation}`);

    const board = await api('GET', `/v1/tournament/series/${seriesId}/board`);
    assert.equal(board.status, 200);
    assert.equal(board.json?.ordinal, 3);
    assert.equal(board.json?.awaitAdvance, true);

    const conflict = await api('POST', `/v1/tournament/series/${seriesId}/commands`, {
      commandType: 'advance',
      idempotencyKey: historicalKey,
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
    assert.equal(conflict.json?.error, 'IDEMPOTENCY_PAYLOAD_CONFLICT');
    const admission = conflict.json?.advanceAdmission as Json;
    assert.equal(admission?.outcome, 'rejected');
    assert.equal(admission?.rejectReason, 'ADVANCE_NOT_ELIGIBLE');
    assert.equal(admission?.subgameOrdinal, 3);
    const leaked = JSON.stringify(conflict.json);
    assert.equal(leaked.includes('admissionId'), false);
    assert.equal(leaked.includes(first.sessionId), false);

    const journal = await pool.query(
      `SELECT outcome, result_json->>'rejectReason' AS reason
       FROM command_admission_journal
       WHERE series_key = $1 AND command_type = 'advance' AND idempotency_key = $2`,
      [seriesId, historicalKey],
    );
    assert.equal(journal.rowCount, 1);
    assert.equal(journal.rows[0].outcome, 'rejected');
    assert.equal(journal.rows[0].reason, 'ADVANCE_NOT_ELIGIBLE');

    const recovered = await api('POST', `/v1/tournament/series/${seriesId}/commands`, {
      commandType: 'advance',
      idempotencyKey: `${historicalKey}-r2`,
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
    const after = await api('GET', `/v1/tournament/series/${seriesId}/board`);
    assert.equal(after.json?.ordinal, 4);
    assert.equal(after.json?.awaitAdvance, false);

    const replay = await api('POST', `/v1/tournament/series/${seriesId}/commands`, {
      commandType: 'advance',
      idempotencyKey: `${historicalKey}-r2`,
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.json));
    const again = await api('GET', `/v1/tournament/series/${seriesId}/board`);
    assert.equal(again.json?.ordinal, 4);

    await pool.query(
      `UPDATE tournament_auth_session SET expires_at_ms = 1 WHERE session_id = $1`,
      [restored.sessionId],
    );
    const third = await open();
    api = client(third.secret);
    const reclaimAgain = await api('POST', `/v1/tournament/series/${seriesId}/reclaim-writer`);
    assert.equal(reclaimAgain.status, 200, JSON.stringify(reclaimAgain.json));
    const appliedConflict = await api('POST', `/v1/tournament/series/${seriesId}/commands`, {
      commandType: 'advance',
      idempotencyKey: `${historicalKey}-r2`,
    });
    assert.equal(appliedConflict.status, 409, JSON.stringify(appliedConflict.json));
    assert.equal(appliedConflict.json?.error, 'IDEMPOTENCY_PAYLOAD_CONFLICT');
    assert.equal((appliedConflict.json?.advanceAdmission as Json)?.outcome, 'applied');
    const still = await api('GET', `/v1/tournament/series/${seriesId}/board`);
    assert.equal(still.json?.ordinal, 4);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await pool.end();
  }
});
