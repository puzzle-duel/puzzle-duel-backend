/**
 * PZD-55 calendar 503 hotfix — fail-first against canonical F2-A publication schema.
 *
 * Proves SQLSTATE 42703 for the old `comp.all_score` reference, then verifies
 * loadWeeklyTournamentOverview under the pzd_app_runtime role reads published
 * ALL category BIGINT scores, on-time/late badges, in-progress board counts,
 * guest privacy, and no claim mutation.
 *
 * Requires real PostgreSQL (PZD_INGRESS_DATABASE_URL); no mock path.
 * Intentionally broken SQL lives only in this test file.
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
import { loadWeeklyTournamentOverview } from '../../../src/tournament/claims/weekly-tournament-overview.mts';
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
const ROLE_PASSWORD = 'pzd55-calendar-runtime-test';
const fixture = JSON.parse(
  readFileSync(
    join(
      __dirname,
      '../../../docs/contracts/gameplay/v3/fixtures/V3-01-legal-placement.json',
    ),
    'utf8',
  ),
);

/** Staging defect shape — never import from production modules. */
const BROKEN_WEEKLY_OVERVIEW_ALL_SCORE_SQL = `
SELECT
  c.series_id::text AS series_id,
  to_char(c.original_utc_date, 'YYYY-MM-DD') AS original_utc_date,
  comp.all_score
FROM tournament_daily_claim c
LEFT JOIN tournament_daily_series_completion comp ON comp.series_id = c.series_id
WHERE c.player_id = $1
  AND c.original_utc_date >= $2::date
  AND c.original_utc_date <= $3::date
`;

function roleUrl(role: string): string {
  const parsed = new URL(url!);
  parsed.username = role;
  parsed.password = ROLE_PASSWORD;
  return parsed.toString();
}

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
  it('fail-first: old all_score column fails; runtime role returns published ALL scores', async (t) => {
    if (!url) {
      t.skip('PZD_INGRESS_DATABASE_URL required — no mock acceptance');
      return;
    }
    const adminPool = new pg.Pool({ connectionString: url, max: 8 });
    const { registry, digest } = buildManifest();
    let runtimePool: pg.Pool | null = null;
    try {
      await adminPool.query(F2A_PUBLICATION_DROP_DDL);
      await adminPool.query('DROP TABLE IF EXISTS authoritative_game_snapshot CASCADE');
      await adminPool.query('DROP TABLE IF EXISTS accepted_move_ledger CASCADE');
      await adminPool.query('DROP TABLE IF EXISTS trusted_challenge_binding CASCADE');
      await adminPool.query('DROP TABLE IF EXISTS series_fence_state CASCADE');
      await adminPool.query('DROP TABLE IF EXISTS tournament_series_writer CASCADE');
      await adminPool.query('DROP TABLE IF EXISTS tournament_daily_claim CASCADE');
      await adminPool.query('DROP TABLE IF EXISTS tournament_auth_session CASCADE');
      await adminPool.query('DROP TABLE IF EXISTS tournament_verified_identity CASCADE');
      await adminPool.query(`
        DO $$ BEGIN
          CREATE ROLE pzd_app_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
        EXCEPTION WHEN duplicate_object THEN NULL;
        END $$;
      `);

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

      const sessions = new PostgresVerifiedIdentitySessionStore(adminPool);
      await sessions.migrate();
      const claims = new AtomicDailyClaimBootstrap(adminPool, registry);
      await claims.migrate();
      await migrateF2APublicationSchema(adminPool);
      await adminPool.query(TRUSTED_GAMEPLAY_DDL);

      // Canonical migration must not invent all_score on completion.
      const cols = await adminPool.query(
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

      await adminPool.query('GRANT USAGE ON SCHEMA public TO pzd_app_runtime');
      for (const table of [
        'tournament_daily_claim',
        'tournament_auth_session',
        'tournament_verified_identity',
        'tournament_daily_series_completion',
        'tournament_daily_result_category',
        'tournament_on_time_badge',
        'authoritative_game_snapshot',
      ]) {
        await adminPool.query(
          `GRANT SELECT ON public.${table} TO pzd_app_runtime`,
        );
      }
      await adminPool.query(
        `ALTER ROLE pzd_app_runtime LOGIN PASSWORD '${ROLE_PASSWORD}'`,
      );
      runtimePool = new pg.Pool({
        connectionString: roleUrl('pzd_app_runtime'),
        max: 4,
      });

      const opened = await sessions.openAfterVerifiedJwt(
        identity('calendar-publication-player'),
      );
      const session = {
        playerId: opened.playerId,
        sessionId: opened.sessionId,
        deviceId: opened.deviceId,
        expiresAtMs: opened.expiresAtMs,
      };

      const nowRes = await adminPool.query(
        `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
      );
      const nowMs = Number(nowRes.rows[0].ms);
      const todayMs = Math.floor(nowMs / 86_400_000) * 86_400_000;
      const weekStartMs = utcWeekMondayMs(todayMs);
      const today = formatUtcDate(todayMs);
      const monday = formatUtcDate(weekStartMs);
      // Relative offsets within the active UTC week — never weekday-gated skips.
      const pastDates: string[] = [];
      for (let i = 0; i < 7; i++) {
        const d = formatUtcDate(weekStartMs + i * 86_400_000);
        if (d < today) pastDates.push(d);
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
        await adminPool.query(
          `UPDATE tournament_daily_claim SET status = 'COMPLETED' WHERE series_id = $1`,
          [seriesId],
        );
        await adminPool.query(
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
          await adminPool.query(
            `INSERT INTO tournament_daily_result_category (series_id, category, score)
             VALUES ($1, $2, $3)`,
            [seriesId, category, score],
          );
        }
        await adminPool.query(
          `INSERT INTO tournament_on_time_badge (
             series_id, awarded, claim_started_at_ms, original_utc_date
           ) VALUES ($1,$2,$3,$4::date)`,
          [seriesId, args.onTime, claimed.claim.startedAtMs, args.date],
        );
        return seriesId;
      }

      const todayScore = 10_600;
      await completeDay({ date: today, allScore: todayScore, onTime: true });

      // Late completion on the most recent past day when the week has one.
      if (pastDates.length >= 1) {
        await completeDay({
          date: pastDates[pastDates.length - 1]!,
          allScore: 8_000,
          onTime: false,
        });
      }

      // In-progress on an earlier past day (or leave unplayed when only one past).
      let progressDate: string | null = null;
      let progressSeries: string | null = null;
      if (pastDates.length >= 2) {
        progressDate = pastDates[0]!;
        const prog = await claims.claimAndBootstrap({
          session,
          originalUtcDate: progressDate,
        });
        assert.equal(prog.ok, true);
        if (!prog.ok) throw new Error('progress claim failed');
        progressSeries = prog.claim.seriesId;
        await adminPool.query(
          `DELETE FROM authoritative_game_snapshot
           WHERE series_key = $1 AND player_id = $2`,
          [progressSeries, session.playerId],
        );
        for (const ordinal of [1, 2, 3]) {
          await adminPool.query(
            `INSERT INTO authoritative_game_snapshot (
               series_key, player_id, subgame_ordinal, challenge_id,
               board_revision, move_cursor, state_hash, score, status,
               terminal_reason, state_json, ledger_admission_seq, writer_generation
             ) VALUES ($1,$2,$3,$4,1,1,$5,10,'ended','cleared','{}'::jsonb,1,1)`,
            [
              progressSeries,
              session.playerId,
              ordinal,
              `chal-${ordinal}`,
              'a'.repeat(64),
            ],
          );
        }
        // Foreign-player snapshot must not inflate board count.
        await adminPool.query(
          `INSERT INTO authoritative_game_snapshot (
             series_key, player_id, subgame_ordinal, challenge_id,
             board_revision, move_cursor, state_hash, score, status,
             terminal_reason, state_json, ledger_admission_seq, writer_generation
           ) VALUES ($1,$2,4,$3,1,1,$4,10,'ended','cleared','{}'::jsonb,1,1)
           ON CONFLICT DO NOTHING`,
          [progressSeries, 'other-player', 'chal-4', 'b'.repeat(64)],
        );
      }

      // Leave one past day unclaimed when the week has room.
      const claimedPast = new Set(
        [
          pastDates.length >= 1 ? pastDates[pastDates.length - 1] : null,
          progressDate,
        ].filter(Boolean),
      );
      const unplayedPast = pastDates.find((d) => !claimedPast.has(d)) ?? null;

      // 1) Old query reproduces incompatible-schema failure (never skipped).
      await assertSqlState42703(runtimePool, BROKEN_WEEKLY_OVERVIEW_ALL_SCORE_SQL, [
        session.playerId,
        monday,
        today,
      ]);

      const claimCountBefore = await adminPool.query(
        `SELECT count(*)::int AS n FROM tournament_daily_claim WHERE player_id = $1`,
        [session.playerId],
      );

      // 2–8) Fixed overview under runtime role against full publication schema.
      const overview = await loadWeeklyTournamentOverview(runtimePool, {
        playerId: session.playerId,
        accountScoped: true,
      });
      assert.equal(overview.days.length, 7);
      assert.equal(overview.accountScoped, true);

      const byDate = Object.fromEntries(overview.days.map((d) => [d.date, d]));
      const todayDay = byDate[today];
      assert.ok(todayDay);
      assert.equal(todayDay.status, 'COMPLETED');
      assert.equal(todayDay.verifiedScore, todayScore);
      assert.equal(todayDay.completionTiming, 'ON_TIME');
      assert.equal(todayDay.canViewResults, true);
      assert.equal(todayDay.canStart, false);

      if (pastDates.length >= 1) {
        const lateDate = pastDates[pastDates.length - 1]!;
        const lateDay = byDate[lateDate];
        assert.ok(lateDay);
        assert.equal(lateDay.status, 'COMPLETED');
        assert.equal(lateDay.verifiedScore, 8_000);
        assert.equal(lateDay.completionTiming, 'LATE');
      }

      if (unplayedPast) {
        assert.equal(byDate[unplayedPast]?.status, 'AVAILABLE_PAST');
        assert.equal(byDate[unplayedPast]?.canStart, true);
        assert.equal(byDate[unplayedPast]?.verifiedScore, null);
      }

      if (progressSeries && progressDate) {
        const progressDay = byDate[progressDate];
        assert.ok(progressDay);
        assert.equal(progressDay.status, 'IN_PROGRESS');
        assert.equal(progressDay.canResume, true);
        assert.equal(progressDay.completedBoardCount, 3);
        assert.equal(progressDay.verifiedScore, null);
      }

      const guest = await loadWeeklyTournamentOverview(runtimePool, {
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

      const claimCountAfter = await adminPool.query(
        `SELECT count(*)::int AS n FROM tournament_daily_claim WHERE player_id = $1`,
        [session.playerId],
      );
      assert.equal(
        claimCountAfter.rows[0].n,
        claimCountBefore.rows[0].n,
        'calendar overview must not create claims',
      );

      assert.equal(typeof todayDay.verifiedScore, 'number');
      assert.ok(Number.isSafeInteger(todayDay.verifiedScore!));
      assert.notEqual(randomUUID(), '');
    } finally {
      if (runtimePool) await runtimePool.end();
      try {
        await adminPool.query(
          'ALTER ROLE pzd_app_runtime NOLOGIN PASSWORD NULL',
        );
      } catch {
        // Role may be absent on skip path.
      }
      await adminPool.end();
    }
  });
});
