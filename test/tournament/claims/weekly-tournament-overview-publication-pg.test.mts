/**
 * PZD-55 calendar 503 hotfix — fail-first against canonical F2-A publication schema.
 *
 * Proves SQLSTATE 42703 for the old `comp.all_score` reference, then verifies
 * loadWeeklyTournamentOverview reads published ALL category BIGINT scores,
 * on-time/late badges, in-progress board counts, guest privacy, and no claim
 * mutation. Requires real PostgreSQL (PZD_INGRESS_DATABASE_URL); no mock path.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
  BROKEN_WEEKLY_OVERVIEW_ALL_SCORE_SQL,
  loadWeeklyTournamentOverview,
} from '../../../src/tournament/claims/weekly-tournament-overview.mts';
import {
  digestManifestPayload,
  PinnedManifestRegistry,
} from '../../../src/tournament/claims/pinned-manifest-registry.mts';
import { formatUtcDate } from '../../../src/tournament/results/f2c-rankings.mts';
import { utcWeekMondayMs } from '../../../src/tournament/claims/hard-cutoff.mts';
import {
  F2A_PUBLICATION_DDL,
  F2A_PUBLICATION_DROP_DDL,
  migrateF2APublicationSchema,
} from '../../../src/tournament/results/f2a-publication-schema.mts';
import { TRUSTED_GAMEPLAY_DDL } from '../../../src/tournament/adjudication/postgres-stores.mts';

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
  const contentVersion = 'pzd55-calendar-publication';
  const digest = digestManifestPayload(contentVersion, subgames);
  return {
    registry: new PinnedManifestRegistry([{ digest, contentVersion, subgames }], digest),
    digest,
  };
}

async function assertSqlState42703(
  pool: pg.Pool,
  sql: string,
  params: unknown[],
): Promise<void> {
  await assert.rejects(
    () => pool.query(sql, params),
    (error: unknown) => {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code: unknown }).code)
          : '';
      assert.equal(code, '42703', `expected SQLSTATE 42703, got ${code}`);
      return true;
    },
  );
}

describe('PZD-55 weekly overview publication schema (PostgreSQL)', () => {
  it('fail-first: old all_score column fails; fixed query returns published ALL scores', async (t) => {
    if (!url) {
      t.skip('PZD_INGRESS_DATABASE_URL required — no mock acceptance');
      return;
    }
    const pool = new pg.Pool({ connectionString: url, max: 8 });
    const { registry, digest } = buildManifest();
    try {
      await pool.query(F2A_PUBLICATION_DROP_DDL);
      await pool.query('DROP TABLE IF EXISTS authoritative_game_snapshot CASCADE');
      await pool.query('DROP TABLE IF EXISTS accepted_move_ledger CASCADE');
      await pool.query('DROP TABLE IF EXISTS trusted_challenge_binding CASCADE');
      await pool.query('DROP TABLE IF EXISTS series_fence_state CASCADE');
      await pool.query('DROP TABLE IF EXISTS tournament_series_writer CASCADE');
      await pool.query('DROP TABLE IF EXISTS tournament_daily_claim CASCADE');
      await pool.query('DROP TABLE IF EXISTS tournament_auth_session CASCADE');
      await pool.query('DROP TABLE IF EXISTS tournament_verified_identity CASCADE');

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
      const claims = new AtomicDailyClaimBootstrap(pool, registry);
      await claims.migrate();
      await migrateF2APublicationSchema(pool);
      await pool.query(TRUSTED_GAMEPLAY_DDL);

      // Canonical migration must not invent all_score on completion.
      const cols = await pool.query(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'tournament_daily_series_completion'`,
      );
      assert.equal(
        cols.rows.some((r) => r.column_name === 'all_score'),
        false,
        'completion table must not have all_score',
      );
      assert.ok(
        F2A_PUBLICATION_DDL.includes('tournament_daily_result_category'),
        'fixture must exercise result_category relation',
      );

      const opened = await sessions.openAfterVerifiedJwt(
        identity('calendar-publication-player'),
      );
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
      const weekStartMs = utcWeekMondayMs(todayMs);
      const today = formatUtcDate(todayMs);
      const monday = formatUtcDate(weekStartMs);
      const tuesday = formatUtcDate(weekStartMs + 86_400_000);
      const wednesday = formatUtcDate(weekStartMs + 2 * 86_400_000);

      if (today <= wednesday) {
        t.skip(`active week too early for publication fixture (today=${today})`);
        return;
      }

      async function completeDay(args: {
        date: string;
        allScore: number;
        onTime: boolean;
      }): Promise<string> {
        const claimed = await claims.claimAndBootstrap({
          session,
          originalUtcDate: args.date,
        });
        assert.equal(claimed.ok, true, `claim ${args.date}`);
        if (!claimed.ok) throw new Error('claim failed');
        const seriesId = claimed.claim.seriesId;
        await pool.query(
          `UPDATE tournament_daily_claim SET status = 'COMPLETED' WHERE series_id = $1`,
          [seriesId],
        );
        await pool.query(
          `INSERT INTO tournament_daily_series_completion (
             series_id, player_id, original_utc_date, claim_started_at_ms,
             completed_at_ms, manifest_digest, publication_idempotency_key, revision
           ) VALUES ($1,$2,$3::date,$4,$5,$6,$7,1)`,
          [
            seriesId,
            session.playerId,
            args.date,
            claimed.claim.startedAtMs,
            claimed.claim.startedAtMs + 1,
            digest,
            `pub-${seriesId}`,
          ],
        );
        for (const category of ['EASY', 'MEDIUM', 'HARD', 'ALL'] as const) {
          const score =
            category === 'ALL'
              ? args.allScore
              : category === 'EASY'
                ? 1000
                : category === 'MEDIUM'
                  ? 2000
                  : 3000;
          await pool.query(
            `INSERT INTO tournament_daily_result_category (series_id, category, score)
             VALUES ($1, $2, $3)`,
            [seriesId, category, score],
          );
        }
        await pool.query(
          `INSERT INTO tournament_on_time_badge (
             series_id, awarded, claim_started_at_ms, original_utc_date
           ) VALUES ($1,$2,$3,$4::date)`,
          [seriesId, args.onTime, claimed.claim.startedAtMs, args.date],
        );
        return seriesId;
      }

      const wedScore = 10_600;
      await completeDay({ date: wednesday, allScore: wedScore, onTime: true });
      // Late completed Tuesday with distinct ALL score.
      if (tuesday < today) {
        await completeDay({ date: tuesday, allScore: 8_000, onTime: false });
      }

      // In-progress Monday: 3 ended boards owned by this player.
      let mondaySeries: string | null = null;
      if (monday < today) {
        const mon = await claims.claimAndBootstrap({
          session,
          originalUtcDate: monday,
        });
        assert.equal(mon.ok, true);
        if (!mon.ok) return;
        mondaySeries = mon.claim.seriesId;
        // Claim bootstrap may already seed snapshots — mark three as ended.
        await pool.query(
          `DELETE FROM authoritative_game_snapshot
           WHERE series_key = $1 AND player_id = $2`,
          [mondaySeries, session.playerId],
        );
        for (const ordinal of [1, 2, 3]) {
          await pool.query(
            `INSERT INTO authoritative_game_snapshot (
               series_key, player_id, subgame_ordinal, challenge_id,
               board_revision, move_cursor, state_hash, score, status,
               terminal_reason, state_json, ledger_admission_seq, writer_generation
             ) VALUES ($1,$2,$3,$4,1,1,$5,10,'ended','cleared','{}'::jsonb,1,1)`,
            [
              mondaySeries,
              session.playerId,
              ordinal,
              `chal-${ordinal}`,
              'a'.repeat(64),
            ],
          );
        }
        // Foreign-player snapshot must not inflate board count.
        await pool.query(
          `INSERT INTO authoritative_game_snapshot (
             series_key, player_id, subgame_ordinal, challenge_id,
             board_revision, move_cursor, state_hash, score, status,
             terminal_reason, state_json, ledger_admission_seq, writer_generation
           ) VALUES ($1,$2,4,$3,1,1,$4,10,'ended','cleared','{}'::jsonb,1,1)
           ON CONFLICT DO NOTHING`,
          [mondaySeries, 'other-player', 'chal-4', 'b'.repeat(64)],
        );
      }

      // 1) Old query reproduces incompatible-schema failure.
      await assertSqlState42703(pool, BROKEN_WEEKLY_OVERVIEW_ALL_SCORE_SQL, [
        session.playerId,
        monday,
        today,
      ]);

      const claimCountBefore = await pool.query(
        `SELECT count(*)::int AS n FROM tournament_daily_claim WHERE player_id = $1`,
        [session.playerId],
      );

      // 2–8) Fixed overview against full publication schema.
      const overview = await loadWeeklyTournamentOverview(pool, {
        playerId: session.playerId,
        accountScoped: true,
      });
      assert.equal(overview.days.length, 7);
      assert.equal(overview.accountScoped, true);

      const byDate = Object.fromEntries(overview.days.map((d) => [d.date, d]));
      const wed = byDate[wednesday];
      assert.ok(wed);
      assert.equal(wed.status, 'COMPLETED');
      assert.equal(wed.verifiedScore, wedScore);
      assert.equal(wed.completionTiming, 'ON_TIME');
      assert.equal(wed.canViewResults, true);
      assert.equal(wed.canStart, false);

      if (tuesday < today) {
        const tue = byDate[tuesday];
        assert.ok(tue);
        assert.equal(tue.status, 'COMPLETED');
        assert.equal(tue.verifiedScore, 8_000);
        assert.equal(tue.completionTiming, 'LATE');
      }

      // Unplayed past day remains startable (Thu if before today and unclaimed).
      const thursday = formatUtcDate(weekStartMs + 3 * 86_400_000);
      if (thursday < today && !byDate[thursday]?.seriesId) {
        assert.equal(byDate[thursday]?.status, 'AVAILABLE_PAST');
        assert.equal(byDate[thursday]?.canStart, true);
        assert.equal(byDate[thursday]?.verifiedScore, null);
      }

      if (mondaySeries) {
        const monDay = byDate[monday];
        assert.ok(monDay);
        assert.equal(monDay.status, 'IN_PROGRESS');
        assert.equal(monDay.canResume, true);
        assert.equal(monDay.completedBoardCount, 3);
        assert.equal(monDay.verifiedScore, null);
      }

      const guest = await loadWeeklyTournamentOverview(pool, {
        accountScoped: false,
      });
      assert.equal(guest.accountScoped, false);
      assert.ok(
        guest.days.every(
          (d) =>
            d.canStart === false &&
            d.canResume === false &&
            d.seriesId === null &&
            d.verifiedScore === null &&
            d.completionTiming === null,
        ),
      );

      const claimCountAfter = await pool.query(
        `SELECT count(*)::int AS n FROM tournament_daily_claim WHERE player_id = $1`,
        [session.playerId],
      );
      assert.equal(
        claimCountAfter.rows[0].n,
        claimCountBefore.rows[0].n,
        'calendar overview must not create claims',
      );

      // BIGINT-safe published score survives pg string decoding.
      assert.equal(typeof wed.verifiedScore, 'number');
      assert.ok(Number.isSafeInteger(wed.verifiedScore!));
      assert.notEqual(randomUUID(), ''); // keep crypto import exercised for uniqueness helpers
    } finally {
      await pool.end();
    }
  });
});
