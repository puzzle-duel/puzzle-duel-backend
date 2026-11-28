/**
 * PZD-55 — verified unanchored writer reclaim regressions.
 * Never backfills device anchors; preserves score/board/progress.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import pg from 'pg';

import { PostgresVerifiedIdentitySessionStore } from '../../../src/tournament/auth/postgres-verified-sessions.mts';
import { AtomicDailyClaimBootstrap } from '../../../src/tournament/claims/atomic-claim-bootstrap.mts';
import { PostgresSameDeviceRecovery } from '../../../src/tournament/auth/postgres-same-device-recovery.mts';
import { PostgresUnanchoredWriterReclaim } from '../../../src/tournament/auth/unanchored-writer-reclaim.mts';
import {
  PinnedManifestRegistry, digestManifestPayload,
} from '../../../src/tournament/claims/pinned-manifest-registry.mts';

const url = process.env.PZD_INGRESS_DATABASE_URL;
assert.ok(url, 'PostgreSQL 18 required; never skip reclaim tests');

function manifest() {
  const fixture = JSON.parse(readFileSync(
    'docs/contracts/gameplay/v3/fixtures/V3-01-legal-placement.json', 'utf8',
  )) as {initialState: unknown};
  const subgames = [1,2,3,4,5,6].map(ordinal => ({
    ordinal, challengeId: `reclaim-${ordinal}`,
    generatorVersion: 'gen-001.v1-adapter-test',
    contentVersion: 'reclaim-test',
    initialState: fixture.initialState,
  }));
  const contentVersion = 'reclaim-test-manifest';
  const digest = digestManifestPayload(contentVersion, subgames);
  return new PinnedManifestRegistry([{digest, contentVersion, subgames}], digest);
}

async function setup() {
  const pool = new pg.Pool({connectionString:url, max:12});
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
  const sessions = new PostgresVerifiedIdentitySessionStore(pool);
  await sessions.migrate();
  // Unanchored reclaim path: claims without device anchoring.
  const claims = new AtomicDailyClaimBootstrap(pool, manifest(), {
    anchorOriginalDevice: false,
  });
  await claims.migrate();
  const recovery = new PostgresSameDeviceRecovery(pool);
  await recovery.migrate();
  const reclaim = new PostgresUnanchoredWriterReclaim(pool);
  async function open(sub: string) {
    return sessions.openAfterVerifiedJwt({
      issuer:'https://test.example.org', subject:sub,
      issuedAt:Math.floor(Date.now()/1000)-5,
      expiresAt:Math.floor(Date.now()/1000)+300,
      keyId:'server-verified',
    });
  }
  async function cleanup() {
    for (const sql of [
      'DROP TABLE IF EXISTS tournament_writer_recovery_challenge',
      'ALTER TABLE IF EXISTS tournament_series_writer DROP COLUMN IF EXISTS original_device_credential_id',
      'ALTER TABLE IF EXISTS tournament_auth_session DROP COLUMN IF EXISTS device_credential_id',
      'DROP TABLE IF EXISTS tournament_device_credential',
    ]) await pool.query(sql);
    await pool.end();
  }
  return {pool, sessions, claims, reclaim, open, cleanup};
}

async function claimSeries(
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

test('unanchored logout/login reclaim preserves score board generation fence', async () => {
  const env = await setup();
  try {
    const original = await env.open('player-reclaim-a');
    const seriesId = await claimSeries(env, original);
    await env.pool.query(
      `UPDATE series_fence_state SET score = 4800, board_revision = 14
       WHERE series_key = $1`,
      [seriesId],
    );
    await env.pool.query(
      `UPDATE authoritative_game_snapshot SET score = 4800, board_revision = 14
       WHERE series_key = $1`,
      [seriesId],
    );
    const anchor = await env.pool.query(
      `SELECT original_device_credential_id FROM tournament_series_writer
       WHERE series_key = $1`,
      [seriesId],
    );
    assert.equal(anchor.rows[0].original_device_credential_id, null);

    // Logout: revoke prior writer session (client must DELETE before clearing).
    await env.sessions.revokeSession(
      {
        issuer: 'https://test.example.org',
        subject: 'player-reclaim-a',
        issuedAt: Math.floor(Date.now() / 1000) - 5,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        keyId: 'server-verified',
      },
      original.sessionSecret,
    );
    const next = await env.open('player-reclaim-a');
    assert.equal(next.playerId, original.playerId);

    const recovered = await env.reclaim.reclaim({
      session: next, seriesId,
    });
    // Prior writer revoked — reclaim must succeed without device proof.
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    if (!recovered.ok) return;
    assert.equal(recovered.data.writerGeneration, 2);
    assert.equal(recovered.data.boardRevision, 14);

    const writer = await env.pool.query(
      `SELECT session_id, writer_generation, original_device_credential_id
       FROM tournament_series_writer WHERE series_key = $1`,
      [seriesId],
    );
    assert.equal(writer.rows[0].session_id, next.sessionId);
    assert.equal(Number(writer.rows[0].writer_generation), 2);
    assert.equal(writer.rows[0].original_device_credential_id, null);

    const fence = await env.pool.query(
      `SELECT score, board_revision, writer_generation FROM series_fence_state
       WHERE series_key = $1`,
      [seriesId],
    );
    assert.equal(Number(fence.rows[0].score), 4800);
    assert.equal(Number(fence.rows[0].board_revision), 14);
    assert.equal(Number(fence.rows[0].writer_generation), 2);
  } finally {
    await env.cleanup();
  }
});

test('concurrent active writer is rejected without mutation', async () => {
  const env = await setup();
  try {
    const original = await env.open('player-reclaim-b');
    const seriesId = await claimSeries(env, original);
    const next = await env.open('player-reclaim-b');
    const denied = await env.reclaim.reclaim({ session: next, seriesId });
    assert.deepEqual(denied, { ok: false, reason: 'WRITER_STILL_ACTIVE' });
    const writer = await env.pool.query(
      `SELECT writer_generation, session_id FROM tournament_series_writer
       WHERE series_key = $1`,
      [seriesId],
    );
    assert.equal(Number(writer.rows[0].writer_generation), 1);
    assert.equal(writer.rows[0].session_id, original.sessionId);
  } finally {
    await env.cleanup();
  }
});

test('anchored claim cannot use unanchored reclaim', async () => {
  const env = await setup();
  try {
    const original = await env.open('player-reclaim-c');
    const seriesId = await claimSeries(env, original);
    // Mark as device-anchored without going through crypto registration.
    await env.pool.query(
      `INSERT INTO tournament_device_credential
         (credential_id, player_id, key_sha256, public_key_spki, created_at_ms)
       VALUES (
         'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', $1, 'deadbeef',
         decode('00', 'hex'), 1
       )`,
      [original.playerId],
    );
    await env.pool.query(
      `UPDATE tournament_series_writer
       SET original_device_credential_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
       WHERE series_key = $1`,
      [seriesId],
    );
    await env.pool.query(
      `UPDATE tournament_auth_session SET expires_at_ms = 1 WHERE session_id = $1`,
      [original.sessionId],
    );
    const next = await env.open('player-reclaim-c');
    const denied = await env.reclaim.reclaim({ session: next, seriesId });
    assert.deepEqual(denied, { ok: false, reason: 'RECOVERY_NOT_ELIGIBLE' });
  } finally {
    await env.cleanup();
  }
});

test('cross-account reclaim is rejected', async () => {
  const env = await setup();
  try {
    const original = await env.open('player-reclaim-d');
    const seriesId = await claimSeries(env, original);
    await env.pool.query(
      `UPDATE tournament_auth_session SET expires_at_ms = 1 WHERE session_id = $1`,
      [original.sessionId],
    );
    const other = await env.open('player-reclaim-e');
    const denied = await env.reclaim.reclaim({ session: other, seriesId });
    assert.deepEqual(denied, { ok: false, reason: 'SERIES_NOT_OWNED' });
  } finally {
    await env.cleanup();
  }
});

test('concurrent revoke of new session races fail closed without orphan writer', async () => {
  const env = await setup();
  try {
    const original = await env.open('player-reclaim-race');
    const seriesId = await claimSeries(env, original);
    await env.sessions.revokeSession(
      {
        issuer: 'https://test.example.org',
        subject: 'player-reclaim-race',
        issuedAt: Math.floor(Date.now() / 1000) - 5,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        keyId: 'server-verified',
      },
      original.sessionSecret,
    );
    const next = await env.open('player-reclaim-race');
    const identity = {
      issuer: 'https://test.example.org',
      subject: 'player-reclaim-race',
      issuedAt: Math.floor(Date.now() / 1000) - 5,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      keyId: 'server-verified',
    };
    const [reclaimed, revoked] = await Promise.all([
      env.reclaim.reclaim({ session: next, seriesId }),
      env.sessions.revokeSession(identity, next.sessionSecret),
    ]);
    const writer = await env.pool.query(
      `SELECT session_id, writer_generation FROM tournament_series_writer
       WHERE series_key = $1`,
      [seriesId],
    );
    const bound = await env.pool.query(
      `SELECT revoked_at_ms, expires_at_ms FROM tournament_auth_session
       WHERE session_id = $1`,
      [writer.rows[0].session_id],
    );
    if (reclaimed.ok) {
      assert.equal(writer.rows[0].session_id, next.sessionId);
      assert.equal(Number(writer.rows[0].writer_generation), 2);
      // Reclaim held FOR UPDATE; revoke may complete after commit.
      assert.equal(typeof revoked, 'boolean');
    } else {
      assert.equal(reclaimed.reason, 'RECOVERY_NOT_ELIGIBLE');
      assert.equal(writer.rows[0].session_id, original.sessionId);
      assert.equal(Number(writer.rows[0].writer_generation), 1);
    }
    // Never leave a successful reclaim bound to a session that was already
    // revoked before the reclaim transaction observed it.
    if (reclaimed.ok && bound.rows[0].revoked_at_ms !== null) {
      assert.ok(revoked === true);
    }
  } finally {
    await env.cleanup();
  }
});
