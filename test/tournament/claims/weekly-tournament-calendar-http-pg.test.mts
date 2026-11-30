/**
 * PZD-55 authenticated GET /v1/tournament/calendar HTTP coverage against
 * migration-backed F2-A publication schema (not repository-only).
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, it } from 'node:test';
import pg from 'pg';
import { ControllableClock } from '../../../src/tournament/ingress/clock.mts';
import { PostgresAdmissionJournal } from '../../../src/tournament/ingress/postgres-journal.mts';
import { PostgresSeriesFenceStore } from '../../../src/tournament/ingress/series-fence.mts';
import { PinnedRs256JwtVerifier } from '../../../src/tournament/auth/pinned-jwt-verifier.mts';
import { PostgresVerifiedIdentitySessionStore } from '../../../src/tournament/auth/postgres-verified-sessions.mts';
import { PostgresSeriesWriterStore } from '../../../src/tournament/auth/series-writer-binding.mts';
import { createTournamentHttpHandler } from '../../../src/tournament/auth/tournament-http.mts';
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
import {
  F2A_PUBLICATION_DROP_DDL,
  migrateF2APublicationSchema,
} from '../../../src/tournament/results/f2a-publication-schema.mts';
import { TRUSTED_GAMEPLAY_DDL } from '../../../src/tournament/adjudication/postgres-stores.mts';
import { formatUtcDate } from '../../../src/tournament/results/f2c-rankings.mts';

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
    contentVersion: 'f1-calendar-http',
    initialState: fixture.initialState,
  }));
  const contentVersion = 'pzd55-calendar-http';
  const digest = digestManifestPayload(contentVersion, subgames);
  return {
    registry: new PinnedManifestRegistry([{ digest, contentVersion, subgames }], digest),
    digest,
  };
}

describe('PZD-55 authenticated calendar HTTP (publication schema)', () => {
  it('GET /v1/tournament/calendar returns HTTP 200 with published ALL score', async (t) => {
    if (!url) {
      t.skip('PZD_INGRESS_DATABASE_URL required — no mock acceptance');
      return;
    }
    const pool = new pg.Pool({ connectionString: url, max: 12 });
    const { registry, digest } = buildManifest();
    try {
      await pool.query(F2A_PUBLICATION_DROP_DDL);
      for (const sql of [
        'DROP TABLE IF EXISTS tournament_series_writer CASCADE',
        'DROP TABLE IF EXISTS authoritative_game_snapshot CASCADE',
        'DROP TABLE IF EXISTS accepted_move_ledger CASCADE',
        'DROP TABLE IF EXISTS trusted_challenge_binding CASCADE',
        'DROP TABLE IF EXISTS series_fence_state CASCADE',
        'DROP TABLE IF EXISTS tournament_daily_claim CASCADE',
        'DROP TABLE IF EXISTS command_admission_journal CASCADE',
        'DROP TABLE IF EXISTS tournament_auth_session CASCADE',
        'DROP TABLE IF EXISTS tournament_verified_identity CASCADE',
      ]) {
        await pool.query(sql);
      }

      const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const issuer = 'https://issuer.example.test';
      const audience = 'puzzle-duel-api';
      const verifier = new PinnedRs256JwtVerifier({
        issuer,
        audience,
        keys: [
          {
            keyId: 'calendar-http',
            rsaPublicKeyPem: pair.publicKey
              .export({ type: 'spki', format: 'pem' })
              .toString(),
          },
        ],
        maxTokenAgeSeconds: 900,
      });
      function bearer(sub: string) {
        const now = Math.floor(Date.now() / 1000);
        const head = Buffer.from(
          JSON.stringify({ alg: 'RS256', kid: 'calendar-http' }),
        ).toString('base64url');
        const body = Buffer.from(
          JSON.stringify({
            iss: issuer,
            aud: audience,
            sub,
            iat: now - 10,
            exp: now + 250,
          }),
        ).toString('base64url');
        const msg = head + '.' + body;
        return (
          'Bearer ' +
          msg +
          '.' +
          sign('RSA-SHA256', Buffer.from(msg), pair.privateKey).toString(
            'base64url',
          )
        );
      }

      const sessions = new PostgresVerifiedIdentitySessionStore(pool);
      await sessions.migrate();
      const claims = new AtomicDailyClaimBootstrap(pool, registry);
      await claims.migrate();
      await migrateF2APublicationSchema(pool);
      await pool.query(TRUSTED_GAMEPLAY_DDL);
      const writers = new PostgresSeriesWriterStore(pool);
      const fence = new PostgresSeriesFenceStore(pool);
      await fence.migrate();
      const clock = new ControllableClock(new Date());
      const journal = new PostgresAdmissionJournal(pool, clock);
      await journal.migrate();
      const uow = new PostgresTrustedUnitOfWork(pool);
      await uow.migrate();
      const handoffUow = new AtomicDeviceHandoffUnitOfWork(pool);
      const handler = createTournamentHttpHandler({
        verifier,
        sessions,
        claims,
        writers,
        fence,
        pool,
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
            deviceHandoffUow: handoffUow,
            resolveActiveOrdinal: (seriesKey, playerId) =>
              resolveActiveSubgameOrdinal(pool, seriesKey, playerId),
          }),
      });

      const server = createServer((req, res) => {
        void handler(req, res);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;

      try {
        const auth = bearer('calendar-http-verified');
        const opened = await fetch(`${base}/v1/tournament/session`, {
          method: 'POST',
          headers: { authorization: auth },
        });
        assert.equal(opened.status, 201);
        const sessionBody = (await opened.json()) as {
          playerId: string;
          sessionSecret: string;
        };

        const claimCountBefore = await pool.query(
          `SELECT count(*)::int AS n FROM tournament_daily_claim WHERE player_id = $1`,
          [sessionBody.playerId],
        );

        const emptyCalendar = await fetch(`${base}/v1/tournament/calendar`, {
          headers: { authorization: auth },
        });
        assert.equal(emptyCalendar.status, 200);
        const emptyBody = (await emptyCalendar.json()) as {
          accountScoped: boolean;
          days: Array<{ date: string; status: string; verifiedScore: number | null }>;
          currentTournamentDate: string;
        };
        assert.equal(emptyBody.accountScoped, true);
        assert.equal(emptyBody.days.length, 7);
        assert.ok(
          emptyBody.days.every((d) => d.verifiedScore === null),
          'empty calendar must not fabricate scores',
        );

        const claimCountAfterEmpty = await pool.query(
          `SELECT count(*)::int AS n FROM tournament_daily_claim WHERE player_id = $1`,
          [sessionBody.playerId],
        );
        assert.equal(
          claimCountAfterEmpty.rows[0].n,
          claimCountBefore.rows[0].n,
          'calendar GET must not create claims',
        );

        const today = emptyBody.currentTournamentDate;
        const httpClaim = await fetch(`${base}/v1/tournament/claims/daily`, {
          method: 'POST',
          headers: {
            authorization: auth,
            'x-pzd-session-secret': sessionBody.sessionSecret,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ originalUtcDate: today }),
        });
        assert.equal(httpClaim.status, 201);
        const claim = (await httpClaim.json()) as {
          seriesId: string;
          startedAtMs: number;
        };

        await pool.query(
          `UPDATE tournament_daily_claim SET status = 'COMPLETED' WHERE series_id = $1`,
          [claim.seriesId],
        );
        await pool.query(
          `INSERT INTO tournament_daily_series_completion (
             series_id, player_id, original_utc_date, claim_started_at_ms,
             completed_at_ms, manifest_digest, publication_idempotency_key, revision
           ) VALUES ($1,$2,$3::date,$4,$5,$6,$7,1)`,
          [
            claim.seriesId,
            sessionBody.playerId,
            today,
            claim.startedAtMs,
            claim.startedAtMs + 1,
            digest,
            `pub-http-${claim.seriesId}`,
          ],
        );
        for (const category of ['EASY', 'MEDIUM', 'HARD', 'ALL'] as const) {
          await pool.query(
            `INSERT INTO tournament_daily_result_category (series_id, category, score)
             VALUES ($1, $2, $3)`,
            [claim.seriesId, category, category === 'ALL' ? 12_345 : 100],
          );
        }
        await pool.query(
          `INSERT INTO tournament_on_time_badge (
             series_id, awarded, claim_started_at_ms, original_utc_date
           ) VALUES ($1,true,$2,$3::date)`,
          [claim.seriesId, claim.startedAtMs, today],
        );

        const published = await fetch(`${base}/v1/tournament/calendar`, {
          headers: { authorization: auth },
        });
        assert.equal(published.status, 200);
        const body = (await published.json()) as {
          days: Array<{
            date: string;
            status: string;
            verifiedScore: number | null;
            completionTiming: string | null;
            canStart: boolean;
          }>;
        };
        const todayDay = body.days.find((d) => d.date === today);
        assert.ok(todayDay);
        assert.equal(todayDay.status, 'COMPLETED');
        assert.equal(todayDay.verifiedScore, 12_345);
        assert.equal(todayDay.completionTiming, 'ON_TIME');
        assert.equal(todayDay.canStart, false);
        assert.equal(formatUtcDate(Date.parse(`${today}T00:00:00Z`)), today);
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        );
      }
    } finally {
      await pool.end();
    }
  });
});
