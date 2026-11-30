/**
 * PZD-55 — week-bound resume after soft idle expiry.
 * Soft 300s idle must not block reclaim/recovery/commands while hard cutoff open.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

import { PostgresVerifiedIdentitySessionStore } from '../../../src/tournament/auth/postgres-verified-sessions.mts';
import { AtomicDailyClaimBootstrap } from '../../../src/tournament/claims/atomic-claim-bootstrap.mts';
import { PostgresSameDeviceRecovery } from '../../../src/tournament/auth/postgres-same-device-recovery.mts';
import { PostgresUnanchoredWriterReclaim } from '../../../src/tournament/auth/unanchored-writer-reclaim.mts';
import {
  PinnedManifestRegistry, digestManifestPayload,
} from '../../../src/tournament/claims/pinned-manifest-registry.mts';
import { canonicalDeviceRecoveryProof } from '../../../src/tournament/auth/device-recovery-proof.mts';
import { ControllableClock } from '../../../src/tournament/ingress/clock.mts';
import { MemoryAdmissionJournal } from '../../../src/tournament/ingress/journal.mts';
import { MemorySeriesFenceStore } from '../../../src/tournament/ingress/series-fence.mts';
import { SeriesCommandArbiter } from '../../../src/tournament/ingress/arbiter.mts';
import { idleDeadlineFrom } from '../../../src/tournament/ingress/types.mts';
import { fixedMoveEffect } from '../ingress/test-helpers.mts';

const url = process.env.PZD_INGRESS_DATABASE_URL;
assert.ok(url, 'PostgreSQL 18 required; never skip idle-resume tests');

function manifest() {
  const fixture = JSON.parse(readFileSync(
    'docs/contracts/gameplay/v3/fixtures/V3-01-legal-placement.json', 'utf8',
  )) as { initialState: unknown };
  const subgames = [1, 2, 3, 4, 5, 6].map((ordinal) => ({
    ordinal,
    challengeId: `idle-resume-${ordinal}`,
    generatorVersion: 'gen-001.v1-adapter-test',
    contentVersion: 'idle-resume-test',
    initialState: fixture.initialState,
  }));
  const contentVersion = 'idle-resume-manifest';
  const digest = digestManifestPayload(contentVersion, subgames);
  return new PinnedManifestRegistry(
    [{ digest, contentVersion, subgames }],
    digest,
  );
}

function keypair() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return { privateKey: pair.privateKey, der };
}

async function setup(anchorOriginalDevice = false) {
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
  ]) {
    await pool.query(sql);
  }
  const sessions = new PostgresVerifiedIdentitySessionStore(pool);
  await sessions.migrate();
  const claims = new AtomicDailyClaimBootstrap(pool, manifest(), {
    anchorOriginalDevice,
  });
  await claims.migrate();
  const recovery = new PostgresSameDeviceRecovery(pool);
  await recovery.migrate();
  const reclaim = new PostgresUnanchoredWriterReclaim(pool);
  async function open(sub: string) {
    return sessions.openAfterVerifiedJwt({
      issuer: 'https://test.example.org',
      subject: sub,
      issuedAt: Math.floor(Date.now() / 1000) - 5,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      keyId: 'server-verified',
    });
  }
  async function cleanup() {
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
    ]) {
      await pool.query(sql);
    }
    await pool.end();
  }
  return { pool, sessions, claims, recovery, reclaim, open, cleanup };
}

async function register(
  env: Awaited<ReturnType<typeof setup>>,
  session: Awaited<ReturnType<typeof env.open>>,
  key: ReturnType<typeof keypair>,
) {
  const keyHash = createHash('sha256').update(key.der).digest('hex');
  const message = [
    'PZD-REGISTER-DEVICE-V1',
    session.playerId,
    session.sessionId,
    keyHash,
  ].join('\n');
  const result = await env.recovery.registerKey({
    session,
    spkiBase64Url: key.der.toString('base64url'),
    signatureBase64Url: sign('sha256', Buffer.from(message), key.privateKey).toString(
      'base64url',
    ),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error('registration failed');
}

async function claimUnanchored(
  env: Awaited<ReturnType<typeof setup>>,
  session: Awaited<ReturnType<typeof env.open>>,
) {
  const claim = await env.claims.claimAndBootstrap({
    session,
    originalUtcDate: new Date().toISOString().slice(0, 10),
  });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  if (!claim.ok) throw new Error('claim failed');
  return claim.claim.seriesId;
}

async function ageIdle(pool: pg.Pool, seriesId: string, ageMs: number) {
  const now = Date.now();
  await pool.query(
    `UPDATE series_fence_state
     SET idle_deadline_at_ms = $2, score = 4800, board_revision = 14
     WHERE series_key = $1`,
    [seriesId, now - ageMs],
  );
  const fence = await pool.query(
    `SELECT status, score, board_revision, idle_deadline_at_ms, hard_cutoff_at_ms
     FROM series_fence_state WHERE series_key = $1`,
    [seriesId],
  );
  assert.equal(fence.rows[0].status, 'ACTIVE');
  assert.equal(Number(fence.rows[0].score), 4800);
  assert.ok(Number(fence.rows[0].hard_cutoff_at_ms) > now);
  return fence.rows[0];
}

for (const age of [
  { label: '5 minutes', ms: 5 * 60_000 },
  { label: '1 hour', ms: 60 * 60_000 },
  { label: '24 hours', ms: 24 * 60 * 60_000 },
]) {
  test(`unanchored reclaim after idle ${age.label} preserves 4800 progress`, async () => {
    const env = await setup(false);
    try {
      const original = await env.open(`idle-${age.ms}`);
      const seriesId = await claimUnanchored(env, original);
      await ageIdle(env.pool, seriesId, age.ms);
      await env.sessions.revokeSession(
        {
          issuer: 'https://test.example.org',
          subject: `idle-${age.ms}`,
          issuedAt: Math.floor(Date.now() / 1000) - 5,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          keyId: 'server-verified',
        },
        original.sessionSecret,
      );
      const next = await env.open(`idle-${age.ms}`);
      const recovered = await env.reclaim.reclaim({ session: next, seriesId });
      assert.equal(recovered.ok, true, JSON.stringify(recovered));
      if (!recovered.ok) return;
      assert.equal(recovered.data.writerGeneration, 2);
      assert.equal(recovered.data.boardRevision, 14);
      const fence = await env.pool.query(
        `SELECT status, score, board_revision, writer_generation, idle_deadline_at_ms
         FROM series_fence_state WHERE series_key = $1`,
        [seriesId],
      );
      assert.equal(fence.rows[0].status, 'ACTIVE');
      assert.equal(Number(fence.rows[0].score), 4800);
      assert.equal(Number(fence.rows[0].board_revision), 14);
      assert.equal(Number(fence.rows[0].writer_generation), 2);
      assert.ok(Number(fence.rows[0].idle_deadline_at_ms) > Date.now());
    } finally {
      await env.cleanup();
    }
  });
}

test('same-session resume refreshes soft idle without generation bump', async () => {
  const env = await setup(false);
  try {
    const session = await env.open('same-session-idle');
    const seriesId = await claimUnanchored(env, session);
    await ageIdle(env.pool, seriesId, 60 * 60_000);
    const resumed = await env.reclaim.reclaim({ session, seriesId });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    if (!resumed.ok) return;
    assert.equal(resumed.data.writerGeneration, 1);
    const fence = await env.pool.query(
      `SELECT writer_generation, idle_deadline_at_ms, score FROM series_fence_state
       WHERE series_key = $1`,
      [seriesId],
    );
    assert.equal(Number(fence.rows[0].writer_generation), 1);
    assert.equal(Number(fence.rows[0].score), 4800);
    assert.ok(Number(fence.rows[0].idle_deadline_at_ms) > Date.now());
  } finally {
    await env.cleanup();
  }
});

test('session expiry then login reclaim after idle succeeds', async () => {
  const env = await setup(false);
  try {
    const original = await env.open('session-expiry-idle');
    const seriesId = await claimUnanchored(env, original);
    await ageIdle(env.pool, seriesId, 10 * 60_000);
    await env.pool.query(
      'UPDATE tournament_auth_session SET expires_at_ms = 1 WHERE session_id = $1',
      [original.sessionId],
    );
    const next = await env.open('session-expiry-idle');
    const recovered = await env.reclaim.reclaim({ session: next, seriesId });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    if (!recovered.ok) return;
    assert.equal(recovered.data.boardRevision, 14);
    assert.equal(recovered.data.writerGeneration, 2);
  } finally {
    await env.cleanup();
  }
});

test('concurrent active writer still rejected after idle expiry', async () => {
  const env = await setup(false);
  try {
    const original = await env.open('concurrent-idle');
    const seriesId = await claimUnanchored(env, original);
    await ageIdle(env.pool, seriesId, 60 * 60_000);
    const next = await env.open('concurrent-idle');
    const denied = await env.reclaim.reclaim({ session: next, seriesId });
    assert.deepEqual(denied, { ok: false, reason: 'WRITER_STILL_ACTIVE' });
    const fence = await env.pool.query(
      `SELECT writer_generation, score, status FROM series_fence_state
       WHERE series_key = $1`,
      [seriesId],
    );
    assert.equal(Number(fence.rows[0].writer_generation), 1);
    assert.equal(Number(fence.rows[0].score), 4800);
    assert.equal(fence.rows[0].status, 'ACTIVE');
  } finally {
    await env.cleanup();
  }
});

test('hard cutoff still blocks reclaim after idle', async () => {
  const env = await setup(false);
  try {
    const original = await env.open('hard-cutoff-idle');
    const seriesId = await claimUnanchored(env, original);
    await ageIdle(env.pool, seriesId, 60_000);
    await env.pool.query(
      'UPDATE series_fence_state SET hard_cutoff_at_ms = 1 WHERE series_key = $1',
      [seriesId],
    );
    await env.pool.query(
      'UPDATE tournament_auth_session SET expires_at_ms = 1 WHERE session_id = $1',
      [original.sessionId],
    );
    const next = await env.open('hard-cutoff-idle');
    const denied = await env.reclaim.reclaim({ session: next, seriesId });
    assert.deepEqual(denied, { ok: false, reason: 'HARD_CUTOFF_EXPIRED' });
  } finally {
    await env.cleanup();
  }
});

test('anchored recovery after idle refreshes deadline and preserves score', async () => {
  const env = await setup(true);
  try {
    const key = keypair();
    const original = await env.open('anchored-idle');
    await register(env, original, key);
    const claim = await env.claims.claimAndBootstrap({
      session: original,
      originalUtcDate: new Date().toISOString().slice(0, 10),
    });
    assert.equal(claim.ok, true, JSON.stringify(claim));
    if (!claim.ok) return;
    const seriesId = claim.claim.seriesId;
    await ageIdle(env.pool, seriesId, 60 * 60_000);
    await env.pool.query(
      'UPDATE tournament_auth_session SET expires_at_ms = 1 WHERE session_id = $1',
      [original.sessionId],
    );
    const next = await env.open('anchored-idle');
    await register(env, next, key);
    const challenge = await env.recovery.issueChallenge({
      session: next,
      seriesId,
    });
    assert.equal(challenge.ok, true, JSON.stringify(challenge));
    if (!challenge.ok) return;
    const proof = {
      challengeId: challenge.data.challengeId,
      seriesId,
      playerId: next.playerId,
      newSessionId: next.sessionId,
      deviceCredentialId: challenge.data.deviceCredentialId,
      nonce: challenge.data.nonce,
      expectedWriterGeneration: challenge.data.expectedWriterGeneration,
      expiresAtMs: challenge.data.expiresAtMs,
    };
    const signatureBase64Url = sign(
      'sha256',
      Buffer.from(canonicalDeviceRecoveryProof(proof)),
      key.privateKey,
    ).toString('base64url');
    const recovered = await env.recovery.recover({
      session: next,
      seriesId,
      proof,
      signatureBase64Url,
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const fence = await env.pool.query(
      `SELECT score, writer_generation, idle_deadline_at_ms, status
       FROM series_fence_state WHERE series_key = $1`,
      [seriesId],
    );
    assert.equal(fence.rows[0].status, 'ACTIVE');
    assert.equal(Number(fence.rows[0].score), 4800);
    assert.equal(Number(fence.rows[0].writer_generation), 2);
    assert.ok(Number(fence.rows[0].idle_deadline_at_ms) > Date.now());
  } finally {
    await env.cleanup();
  }
});

test('command admission after soft idle within hard cutoff refreshes idle', async () => {
  const T0 = new Date('2026-11-28T12:00:00.000Z');
  const hard = new Date(T0.getTime() + 24 * 60 * 60_000);
  const clock = new ControllableClock(T0);
  const fence = new MemorySeriesFenceStore();
  const journal = new MemoryAdmissionJournal({ clock });
  await fence.put({
    seriesKey: 'idle-cmd',
    boardRevision: 14,
    writerGeneration: 1,
    status: 'ACTIVE',
    idleDeadlineAt: idleDeadlineFrom(T0, 300),
    hardCutoffAt: hard,
    score: 4800,
    resultsPublished: false,
    lastAppliedAdmissionId: null,
    thinkingExtensionConsumed: false,
  });
  const arbiter = new SeriesCommandArbiter(journal, fence, {
    clock,
    resolveMoveEffect: fixedMoveEffect(100),
  });
  clock.set(new Date(T0.getTime() + 60 * 60_000));
  const result = await arbiter.admitAndEvaluate({
    seriesKey: 'idle-cmd',
    playerId: '11111111-1111-4111-8111-111111111111',
    commandType: 'move',
    idempotencyKey: 'idle-move-1',
    payloadHash: 'a'.repeat(64),
    expectedBoardRevision: 14,
    writerGeneration: 1,
  });
  assert.equal(result.decision, 'apply', JSON.stringify(result));
  if (result.decision !== 'apply') return;
  assert.equal(result.state.score, 4900);
  assert.equal(result.state.boardRevision, 15);
  assert.ok(result.state.idleDeadlineAt.getTime() > clock.now().getTime());
});

test('inactivity forfeit does not fire while hard cutoff remains open', async () => {
  const T0 = new Date('2026-11-28T12:00:00.000Z');
  const hard = new Date(T0.getTime() + 24 * 60 * 60_000);
  const clock = new ControllableClock(new Date(T0.getTime() + 2 * 60 * 60_000));
  const fence = new MemorySeriesFenceStore();
  const journal = new MemoryAdmissionJournal({ clock });
  await fence.put({
    seriesKey: 'no-idle-forfeit',
    boardRevision: 14,
    writerGeneration: 1,
    status: 'ACTIVE',
    idleDeadlineAt: idleDeadlineFrom(T0, 300),
    hardCutoffAt: hard,
    score: 4800,
    resultsPublished: false,
    lastAppliedAdmissionId: null,
    thinkingExtensionConsumed: false,
  });
  const arbiter = new SeriesCommandArbiter(journal, fence, { clock });
  const attempt = await arbiter.tryForfeitForInactivity('no-idle-forfeit');
  assert.equal(attempt.ok, false);
  if (!attempt.ok) assert.equal(attempt.reason, 'NOT_EXPIRED');
  const after = await fence.get('no-idle-forfeit');
  assert.equal(after?.status, 'ACTIVE');
  assert.equal(after?.score, 4800);
});

test('hard cutoff forfeit still terminates unfinished series', async () => {
  const T0 = new Date('2026-11-28T12:00:00.000Z');
  const hard = new Date(T0.getTime() + 60_000);
  const clock = new ControllableClock(new Date(hard.getTime() + 1));
  const fence = new MemorySeriesFenceStore();
  const journal = new MemoryAdmissionJournal({ clock });
  await fence.put({
    seriesKey: 'hard-forfeit',
    boardRevision: 14,
    writerGeneration: 1,
    status: 'ACTIVE',
    idleDeadlineAt: idleDeadlineFrom(T0, 300),
    hardCutoffAt: hard,
    score: 4800,
    resultsPublished: false,
    lastAppliedAdmissionId: null,
    thinkingExtensionConsumed: false,
  });
  const arbiter = new SeriesCommandArbiter(journal, fence, { clock });
  const attempt = await arbiter.tryForfeitForInactivity('hard-forfeit');
  assert.equal(attempt.ok, true);
  if (!attempt.ok) return;
  assert.equal(attempt.state.status, 'FORFEITED');
  assert.equal(attempt.state.score, 4800);
});

test('same-session reclaim rejects revoked caller session under lock', async () => {
  const env = await setup(false);
  try {
    const session = await env.open('same-session-revoked');
    const seriesId = await claimUnanchored(env, session);
    await ageIdle(env.pool, seriesId, 60_000);
    await env.sessions.revokeSession(
      {
        issuer: 'https://test.example.org',
        subject: 'same-session-revoked',
        issuedAt: Math.floor(Date.now() / 1000) - 5,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        keyId: 'server-verified',
      },
      session.sessionSecret,
    );
    const denied = await env.reclaim.reclaim({ session, seriesId });
    assert.deepEqual(denied, { ok: false, reason: 'RECOVERY_NOT_ELIGIBLE' });
    const fence = await env.pool.query(
      `SELECT writer_generation, score, status FROM series_fence_state
       WHERE series_key = $1`,
      [seriesId],
    );
    assert.equal(Number(fence.rows[0].writer_generation), 1);
    assert.equal(Number(fence.rows[0].score), 4800);
    assert.equal(fence.rows[0].status, 'ACTIVE');
  } finally {
    await env.cleanup();
  }
});
