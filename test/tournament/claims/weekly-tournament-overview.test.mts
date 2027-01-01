import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign } from 'node:crypto';
import pg from 'pg';
import { PinnedRs256JwtVerifier } from '../../../src/tournament/auth/pinned-jwt-verifier.mts';
import { PostgresVerifiedIdentitySessionStore } from '../../../src/tournament/auth/postgres-verified-sessions.mts';
import { AtomicDailyClaimBootstrap } from '../../../src/tournament/claims/atomic-claim-bootstrap.mts';
import {
  buildWeeklyTournamentOverview,
  loadWeeklyTournamentOverview,
} from '../../../src/tournament/claims/weekly-tournament-overview.mts';
import {
  digestManifestPayload,
  PinnedManifestRegistry,
} from '../../../src/tournament/claims/pinned-manifest-registry.mts';
import { claimWindowClosed } from '../../../src/tournament/claims/atomic-claim-bootstrap.mts';
import { diagnosticRoute } from '../../../src/diagnostics/http-correlation.mts';
import { formatUtcDate } from '../../../src/tournament/results/f2c-rankings.mts';
import { utcWeekMondayMs as weekMondayFromHardCutoff } from '../../../src/tournament/claims/hard-cutoff.mts';

const url = process.env.PZD_INGRESS_DATABASE_URL;

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(
    join(
      __dirname,
      '../../../docs/contracts/gameplay/v3/fixtures/V3-01-legal-placement.json',
    ),
    'utf8',
  ),
);

function buildManifest() {
  const subgames = [1, 2, 3, 4, 5, 6].map((ordinal) => ({
    ordinal,
    challengeId: `chal-${ordinal}`,
    generatorVersion: 'gen-001.v1-adapter-test',
    contentVersion: 'f1-test',
    initialState: fixture.initialState,
  }));
  const contentVersion = 'f1-test-manifest';
  const digest = digestManifestPayload(contentVersion, subgames);
  return new PinnedManifestRegistry(
    [{ digest, contentVersion, subgames }],
    digest,
  );
}

describe('PZD-55 weekly overview pure helpers', () => {
  it('keeps Mon/Tue playable on Saturday after later days completed (fixture week)', () => {
    const saturday = Date.parse('2026-11-28T15:00:00.000Z');
    assert.equal(claimWindowClosed(saturday, '2026-11-23'), false);
    assert.equal(claimWindowClosed(saturday, '2026-11-24'), false);
    assert.equal(claimWindowClosed(saturday, '2026-11-29'), true);

    const overview = buildWeeklyTournamentOverview({
      serverNowMs: saturday,
      accountScoped: true,
      claimsByDate: new Map([
        [
          '2026-11-25',
          {
            seriesId: '11111111-1111-4111-8111-111111111111',
            originalUtcDate: '2026-11-25',
            status: 'COMPLETED',
            startedAtMs: Date.parse('2026-11-25T12:00:00.000Z'),
            manifestDigest: 'a'.repeat(64),
            verifiedScore: 1000,
            onTimeAwarded: true,
            completedBoards: 6,
          },
        ],
        [
          '2026-11-26',
          {
            seriesId: '22222222-2222-4222-8222-222222222222',
            originalUtcDate: '2026-11-26',
            status: 'COMPLETED',
            startedAtMs: Date.parse('2026-11-26T12:00:00.000Z'),
            manifestDigest: 'b'.repeat(64),
            verifiedScore: 2000,
            onTimeAwarded: true,
            completedBoards: 6,
          },
        ],
        [
          '2026-11-27',
          {
            seriesId: '33333333-3333-4333-8333-333333333333',
            originalUtcDate: '2026-11-27',
            status: 'COMPLETED',
            startedAtMs: Date.parse('2026-11-27T12:00:00.000Z'),
            manifestDigest: 'c'.repeat(64),
            verifiedScore: 3000,
            onTimeAwarded: true,
            completedBoards: 6,
          },
        ],
      ]),
    });

    assert.equal(overview.weekStartUtc, '2026-11-23');
    assert.equal(overview.weekEndUtc, '2026-11-29');
    assert.equal(overview.currentTournamentDate, '2026-11-28');
    assert.equal(overview.completedDayCount, 3);
    assert.equal(overview.playablePastDayCount, 2);

    const byDate = Object.fromEntries(overview.days.map((d) => [d.date, d]));
    assert.equal(byDate['2026-11-23']?.status, 'AVAILABLE_PAST');
    assert.equal(byDate['2026-11-23']?.canStart, true);
    assert.equal(byDate['2026-11-24']?.status, 'AVAILABLE_PAST');
    assert.equal(byDate['2026-11-24']?.canStart, true);
    assert.equal(byDate['2026-11-25']?.status, 'COMPLETED');
    assert.equal(byDate['2026-11-28']?.status, 'AVAILABLE_TODAY');
    assert.equal(byDate['2026-11-28']?.canStart, true);
    assert.equal(byDate['2026-11-29']?.status, 'LOCKED_FUTURE');
    assert.equal(byDate['2026-11-29']?.canStart, false);
  });

  it('guest/public overview never claims personal start/resume rights', () => {
    const saturday = Date.parse('2026-11-28T15:00:00.000Z');
    const overview = buildWeeklyTournamentOverview({
      serverNowMs: saturday,
      accountScoped: false,
    });
    assert.equal(overview.accountScoped, false);
    assert.equal(overview.completedDayCount, 0);
    assert.ok(overview.days.every((d) => d.canStart === false && d.canResume === false));
    assert.ok(overview.days.every((d) => d.seriesId === null && d.verifiedScore === null));
  });

  it('correlates calendar and daily claim separately from the unclassified tournament fallback', () => {
    assert.equal(diagnosticRoute('/v1/tournament/calendar'), 'tournament_calendar');
    assert.equal(diagnosticRoute('/v1/tournament/claims/daily'), 'tournament_claim');
    assert.equal(diagnosticRoute('/v1/tournament/unknown-operation'), 'tournament_other');
  });
});

describe('PZD-55 active-week catch-up claim (PostgreSQL)', () => {
  it('allows Monday/Tuesday claim after Wed/Thu/Fri completions in the same UTC week', async (t) => {
    if (!url) {
      t.skip('PZD_INGRESS_DATABASE_URL required');
      return;
    }
    const pool = new pg.Pool({ connectionString: url, max: 8 });
    try {
      await pool.query('DROP TABLE IF EXISTS tournament_series_writer');
      await pool.query('DROP TABLE IF EXISTS authoritative_game_snapshot');
      await pool.query('DROP TABLE IF EXISTS accepted_move_ledger');
      await pool.query('DROP TABLE IF EXISTS trusted_challenge_binding');
      await pool.query('DROP TABLE IF EXISTS series_fence_state');
      await pool.query('DROP TABLE IF EXISTS tournament_daily_claim CASCADE');
      await pool.query('DROP TABLE IF EXISTS tournament_auth_session');
      await pool.query('DROP TABLE IF EXISTS tournament_verified_identity');

      const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const issuer = 'https://issuer.example.test';
      const audience = 'puzzle-duel-api';
      const verifier = new PinnedRs256JwtVerifier({
        issuer,
        audience,
        keys: [
          {
            keyId: 'k1',
            rsaPublicKeyPem: pair.publicKey
              .export({ type: 'spki', format: 'pem' })
              .toString(),
          },
        ],
        maxTokenAgeSeconds: 900,
      });
      function identity(sub: string) {
        const now = Math.floor(Date.now() / 1000);
        const head = Buffer.from(
          JSON.stringify({ alg: 'RS256', kid: 'k1' }),
        ).toString('base64url');
        const body = Buffer.from(
          JSON.stringify({
            iss: issuer,
            aud: audience,
            sub,
            iat: now - 5,
            exp: now + 300,
          }),
        ).toString('base64url');
        const msg = head + '.' + body;
        return verifier.verifyAuthorizationHeader(
          'Bearer ' +
            msg +
            '.' +
            sign('RSA-SHA256', Buffer.from(msg), pair.privateKey).toString(
              'base64url',
            ),
        );
      }

      const sessions = new PostgresVerifiedIdentitySessionStore(pool);
      await sessions.migrate();
      const claims = new AtomicDailyClaimBootstrap(pool, buildManifest());
      await claims.migrate();

      const opened = await sessions.openAfterVerifiedJwt(identity('catchup-player'));
      const session = {
        playerId: opened.playerId,
        sessionId: opened.sessionId,
        deviceId: opened.deviceId,
        expiresAtMs: opened.expiresAtMs,
      };

      const nowRes = await pool.query(
        `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
      );
      const nowMs = Number(nowRes.rows[0].ms);
      const todayMs = Math.floor(nowMs / 86_400_000) * 86_400_000;
      const weekStartMs = weekMondayFromHardCutoff(todayMs);
      const today = formatUtcDate(todayMs);
      const monday = formatUtcDate(weekStartMs);
      const tuesday = formatUtcDate(weekStartMs + 86_400_000);
      const wednesday = formatUtcDate(weekStartMs + 2 * 86_400_000);
      const thursday = formatUtcDate(weekStartMs + 3 * 86_400_000);
      const friday = formatUtcDate(weekStartMs + 4 * 86_400_000);

      // Need at least Wednesday in the past relative to "today" for the owner scenario.
      if (today <= wednesday) {
        t.skip(`active week too early for Wed→Mon catch-up fixture (today=${today})`);
        return;
      }

      for (const date of [wednesday, thursday, friday].filter((d) => d <= today)) {
        const claimed = await claims.claimAndBootstrap({
          session,
          originalUtcDate: date,
        });
        assert.equal(claimed.ok, true, `claim ${date}`);
        if (!claimed.ok) return;
        await pool.query(
          `UPDATE tournament_daily_claim SET status = 'COMPLETED' WHERE series_id = $1`,
          [claimed.claim.seriesId],
        );
      }

      if (monday < today) {
        const mon = await claims.claimAndBootstrap({
          session,
          originalUtcDate: monday,
        });
        assert.equal(mon.ok, true, 'B02/B03 Monday must remain claimable');
        if (!mon.ok) return;
        assert.equal(mon.original, true);
        assert.equal(mon.claim.originalUtcDate, monday);
      }

      if (tuesday < today) {
        const tue = await claims.claimAndBootstrap({
          session,
          originalUtcDate: tuesday,
        });
        assert.equal(tue.ok, true, 'B03 Tuesday must remain claimable after later completions');
        if (!tue.ok) return;
        assert.equal(tue.original, true);
      }

      const before = await pool.query(
        `SELECT count(*)::int AS n FROM tournament_daily_claim WHERE player_id = $1`,
        [session.playerId],
      );
      const overview = await loadWeeklyTournamentOverview(pool, {
        playerId: session.playerId,
        accountScoped: true,
      });
      const after = await pool.query(
        `SELECT count(*)::int AS n FROM tournament_daily_claim WHERE player_id = $1`,
        [session.playerId],
      );
      assert.equal(after.rows[0].n, before.rows[0].n, 'B29 overview must not create claims');
      assert.equal(overview.days.length, 7);
      assert.equal(overview.accountScoped, true);
      if (monday < today) {
        const monDay = overview.days.find((d) => d.date === monday);
        assert.ok(monDay);
        assert.ok(
          monDay!.status === 'IN_PROGRESS' || monDay!.status === 'COMPLETED',
        );
      }
      assert.equal(
        overview.days.find((d) => d.date === today)?.isToday,
        true,
      );
      // Future Sunday (or any future day) locked.
      const future = overview.days.find((d) => d.date > today);
      if (future) {
        assert.equal(future.status, 'LOCKED_FUTURE');
        assert.equal(future.canStart, false);
      }
    } finally {
      await pool.end();
    }
  });
});
