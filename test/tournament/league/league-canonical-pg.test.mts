/**
 * PZD-71 canonical F2-A/B schema integration.
 * Uses migrations/stage_f2/sql 0000-0009 plus unchanged 0018.
 * Fake on_time_awarded badge columns are not created.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  parseInitialGameState,
  replayCore001V3,
  stateHashV3,
  stateToJson,
} from '../../../src/engine/core001v3/index.mts';
import {
  digestManifestPayload,
  PinnedManifestRegistry,
  type PinnedDailyManifest,
} from '../../../src/tournament/claims/pinned-manifest-registry.mts';
import {
  bootstrapInitialLeagueSeason,
  reconcileCurrentWeekVerifiedScores,
} from '../../../src/tournament/league/league-activation.mts';
import {
  drainLeagueProjectionOutbox,
  drainLeagueProjectionOutboxUntilIdle,
  persistLeagueSettlement,
  settleLeagueAfterTrustedFinal,
  weekLeagueProjectionComplete,
  writeVerifiedLeagueProjection,
} from '../../../src/tournament/league/league-store.mts';
import { advanceLeagueCalendar } from '../../../src/tournament/league/league-lifecycle.mts';
import { F2BPublicationService } from '../../../src/tournament/results/f2b-publication.mts';
import { F2CRankingService } from '../../../src/tournament/results/f2c-rankings.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ADMIN_URL = process.env.PZD_TEST_DATABASE_URL ?? 'postgresql://pzd:pzd@127.0.0.1:55432/postgres';
const KEY = 'test-only-f2b-provenance-key-not-a-secret';
const STAGE_F2 = [
  '0000_schema_history.sql',
  '0001_stage_e_gameplay.sql',
  '0002_stage_f1_claim.sql',
  '0003_f2a_claim_identity.sql',
  '0004_f2a_publication.sql',
  '0005_f2a_publication_upgrade.sql',
  '0006_f2a_structural_view.sql',
  '0007_f2b_immutability.sql',
  '0008_journal_db_receipt.sql',
  '0009_f2c_final.sql',
] as const;

const scoringFixture = JSON.parse(
  readFileSync(join(root, 'docs/contracts/gameplay/v3/fixtures/V3-02-single-wave.json'), 'utf8'),
);
const zeroFixture = JSON.parse(
  readFileSync(join(root, 'docs/contracts/gameplay/v3/fixtures/V3-09-move-limit.json'), 'utf8'),
);
const scoringInitial = { ...scoringFixture.initialState, moveLimit: 1 };
const zeroInitial = zeroFixture.initialState;

type GamePlan = { readonly initial: unknown; readonly moves: readonly unknown[] };

function buildManifest(contentVersion: string, games: readonly GamePlan[]): PinnedDailyManifest {
  const subgames = games.map((game, index) => ({
    ordinal: index + 1,
    challengeId: `${contentVersion}-chal-${index + 1}`,
    generatorVersion: 'gen-001.v1-adapter-test',
    contentVersion: 'f2b-subgame',
    initialState: game.initial,
  }));
  return {
    digest: digestManifestPayload(contentVersion, subgames),
    contentVersion,
    subgames,
  };
}

const mixedGames: GamePlan[] = [0, 1, 2, 3, 4, 5].map((index) =>
  index % 2 === 0
    ? { initial: scoringInitial, moves: scoringFixture.moves }
    : { initial: zeroInitial, moves: zeroFixture.moves },
);
const mixedManifest = buildManifest('pzd71-canonical-mixed', mixedGames);
const manifests = new PinnedManifestRegistry([mixedManifest], mixedManifest.digest);

function isolatedLeagueSql(dbName: string): string {
  return readFileSync(join(root, 'migrations/staging/0018_adaptive_league_engine.sql'), 'utf8').replace(
    /current_database\(\) <> 'pzd_staging'/g,
    `current_database() <> '${dbName}'`,
  );
}

async function applyCanonicalSchema(pool: pg.Pool, dbName: string): Promise<void> {
  for (const file of STAGE_F2) {
    await pool.query(readFileSync(join(root, 'migrations/stage_f2/sql', file), 'utf8'));
  }
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pzd_app_runtime') THEN
        CREATE ROLE pzd_app_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
      END IF;
    END $$;
  `);
  await pool.query(isolatedLeagueSql(dbName));
  await pool.query('GRANT USAGE ON SCHEMA public TO pzd_app_runtime');
  await pool.query('GRANT SELECT ON ALL TABLES IN SCHEMA public TO pzd_app_runtime');
}

async function seedAndPublish(
  pool: pg.Pool,
  originalUtcDate: string,
): Promise<{ seriesId: string; playerId: string; all: number }> {
  const seriesId = randomUUID();
  const playerId = randomUUID();
  const sessionId = randomUUID();
  const deviceId = randomUUID();
  const startedAtMs = Date.parse(`${originalUtcDate}T12:00:00.000Z`);
  const h1ReceivedAtMs = startedAtMs + 60_000;
  await pool.query(
    `INSERT INTO tournament_daily_claim
       (series_id, player_id, original_utc_date, started_at_ms, manifest_digest, status)
     VALUES ($1,$2,$3::date,$4,$5,'ACTIVE')`,
    [seriesId, playerId, originalUtcDate, startedAtMs, mixedManifest.digest],
  );
  let running = 0;
  let h1AdmissionId = randomUUID();
  for (let index = 0; index < 6; index += 1) {
    const ordinal = index + 1;
    const game = mixedGames[index]!;
    const sub = mixedManifest.subgames[index]!;
    const initial = parseInitialGameState(game.initial);
    await pool.query(
      `INSERT INTO trusted_challenge_binding (
         series_key, player_id, subgame_ordinal, challenge_id, rules_version,
         generator_version, content_version, initial_state_digest, initial_state_json,
         assigned_at_ms
       ) VALUES ($1,$2,$3,$4,'core-001.v3',$5,$6,$7,$8::jsonb,$9)`,
      [
        seriesId,
        playerId,
        ordinal,
        sub.challengeId,
        sub.generatorVersion,
        sub.contentVersion,
        stateHashV3(initial),
        JSON.stringify(stateToJson(initial)),
        startedAtMs,
      ],
    );
    const replayed = replayCore001V3({ initialState: game.initial, moves: game.moves });
    if (!replayed.ok || replayed.finalState.status !== 'ended') {
      throw new Error(`fixture ordinal ${ordinal} did not end`);
    }
    const admissionId = randomUUID();
    if (ordinal === 6) h1AdmissionId = admissionId;
    const delta = replayed.applied.reduce((sum, item) => sum + item.scoreDelta, 0);
    running += delta;
    const move = game.moves[0] as { offerIndex: 0 | 1 | 2; tap: [number, number] };
    await pool.query(
      `INSERT INTO accepted_move_ledger (
         series_key, player_id, subgame_ordinal, challenge_id, admission_id, admission_seq,
         board_revision_after, move_json, score_delta, score_after, state_hash_before,
         state_hash_after, rules_version, trusted_received_at_ms, terminal_after, terminal_reason
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,'core-001.v3',$13,TRUE,$14)`,
      [
        seriesId,
        playerId,
        ordinal,
        sub.challengeId,
        admissionId,
        ordinal,
        ordinal,
        JSON.stringify({
          offerIndex: move.offerIndex,
          tap: { row: move.tap[0], column: move.tap[1] },
        }),
        delta,
        running,
        stateHashV3(initial),
        replayed.stateHash,
        ordinal === 6 ? h1ReceivedAtMs : startedAtMs + ordinal * 1000,
        replayed.finalState.terminalReason,
      ],
    );
    await pool.query(
      `INSERT INTO authoritative_game_snapshot (
         series_key, player_id, subgame_ordinal, challenge_id, board_revision, move_cursor,
         state_hash, score, status, terminal_reason, state_json, ledger_admission_seq,
         writer_generation, produced_by_admission_id
       ) VALUES ($1,$2,$3,$4,$5,1,$6,$7,'ended',$8,$9::jsonb,$10,1,$11)`,
      [
        seriesId,
        playerId,
        ordinal,
        sub.challengeId,
        ordinal,
        replayed.stateHash,
        running,
        replayed.finalState.terminalReason,
        JSON.stringify(stateToJson(replayed.finalState)),
        ordinal,
        admissionId,
      ],
    );
    const receivedMs = ordinal === 6 ? h1ReceivedAtMs : startedAtMs + ordinal * 1000;
    await pool.query(
      `INSERT INTO command_admission_journal (
         admission_id, series_key, player_id, command_type, idempotency_key, payload_hash,
         trusted_received_at_ms, db_trusted_received_at_ms, admission_seq, outcome,
         expected_board_revision, writer_generation, score_delta, completes_series
       ) VALUES ($1,$2,$3,'move',$4,$5,$6,$7,$8,'applied',$9,1,$10,TRUE)`,
      [
        admissionId,
        seriesId,
        playerId,
        `move-${ordinal}`,
        createHash('sha256').update(admissionId).digest('hex'),
        receivedMs,
        receivedMs,
        ordinal,
        ordinal - 1,
        delta,
      ],
    );
  }
  await pool.query(
    `INSERT INTO series_fence_state (
       series_key, board_revision, writer_generation, status, idle_deadline_at_ms,
       hard_cutoff_at_ms, score, results_published, last_applied_admission_id,
       thinking_extension_consumed
     ) VALUES ($1,6,1,'AWAIT_ADVANCE',$2,$3,$4,FALSE,$5,FALSE)`,
    [seriesId, h1ReceivedAtMs + 300_000, Date.parse('2099-01-01T00:00:00.000Z'), running, h1AdmissionId],
  );
  await pool.query(
    `INSERT INTO tournament_series_writer
       (series_key, player_id, session_id, device_id, writer_generation, updated_at_ms)
     VALUES ($1,$2,$3,$4,1,$5)`,
    [seriesId, playerId, sessionId, deviceId, startedAtMs],
  );
  const published = await new F2BPublicationService(pool, {
    provenanceKey: KEY,
    manifests,
  }).publish({
    seriesId,
    playerId,
    writerGeneration: 1,
    commandIdempotencyKey: `canon-${seriesId}`,
    event: 'h1_terminal_move',
  });
  assert.equal(published.outcome, 'published', JSON.stringify(published));
  if (published.outcome !== 'published') throw new Error('unreachable');
  return { seriesId, playerId, all: published.all };
}

test('canonical F2-B awarded schema, projection completeness and week-boundary outbox', async (t) => {
  const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
  const dbName = 'pzd_league_canonical_test';
  t.after(async () => {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
  } catch (error) {
    t.skip(`PostgreSQL unavailable: ${String(error)}`);
    return;
  }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  let pool = new pg.Pool({ connectionString: url.toString(), max: 6 });
  pool.on('error', () => undefined);
  t.after(async () => {
    await pool.end();
  });
  const previousKey = process.env.PZD_F2B_PROVENANCE_KEY;
  process.env.PZD_F2B_PROVENANCE_KEY = KEY;
  t.after(() => {
    if (previousKey === undefined) delete process.env.PZD_F2B_PROVENANCE_KEY;
    else process.env.PZD_F2B_PROVENANCE_KEY = previousKey;
  });

  await applyCanonicalSchema(pool, dbName);
  const badgeCols = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tournament_on_time_badge'
      ORDER BY column_name`,
  );
  const badgeNames = badgeCols.rows.map((row) => String(row.column_name));
  assert.equal(badgeNames.includes('awarded'), true);
  assert.equal(badgeNames.includes('on_time_awarded'), false);
  await assert.rejects(
    () => pool.query(`SELECT COALESCE(b.on_time_awarded, FALSE) FROM tournament_on_time_badge b`),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '42703',
  );

  const season = await bootstrapInitialLeagueSeason(pool, { weekStart: '2026-12-14', nowMs: 1 });
  const first = await seedAndPublish(pool, '2026-12-14');
  const badge = await pool.query(
    `SELECT awarded FROM tournament_on_time_badge WHERE series_id = $1::uuid`,
    [first.seriesId],
  );
  assert.equal(badge.rows.length, 1);
  assert.equal(await writeVerifiedLeagueProjection(pool, first.seriesId, 'short'), 'rejected');
  assert.equal(await writeVerifiedLeagueProjection(pool, first.seriesId, KEY), 'written');
  const projectedBadge = await pool.query(
    `SELECT on_time_awarded FROM league_verified_score_projection WHERE series_id = $1::uuid`,
    [first.seriesId],
  );
  assert.equal(projectedBadge.rows[0]?.on_time_awarded, badge.rows[0]?.awarded);
  const reconciled = await reconcileCurrentWeekVerifiedScores(pool, '2026-12-14', KEY);
  assert.equal(reconciled.scanned, 1);
  assert.equal(reconciled.duplicate, 1);
  assert.equal(reconciled.historicalWeeksTouched, 0);

  const runtime = await pool.connect();
  try {
    await runtime.query('SET ROLE pzd_app_runtime');
    const runtimeBadge = await runtime.query(
      `SELECT COALESCE(b.awarded, FALSE) AS on_time_awarded
         FROM tournament_on_time_badge b WHERE b.series_id = $1::uuid`,
      [first.seriesId],
    );
    assert.equal(runtimeBadge.rows.length, 1);
    assert.equal(
      await writeVerifiedLeagueProjection(runtime, first.seriesId, KEY),
      'duplicate',
    );
  } finally {
    await runtime.query('RESET ROLE');
    runtime.release();
  }

  const backlog: { seriesId: string; playerId: string }[] = [first];
  for (let i = 0; i < 26; i++) {
    backlog.push(await seedAndPublish(pool, '2026-12-14'));
  }
  const pendingBefore = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_score_projection_outbox`,
  );
  assert.equal(Number(pendingBefore.rows[0]?.n) >= 25, true);
  const firstBatch = await drainLeagueProjectionOutbox(pool, 25, KEY);
  assert.equal(firstBatch, 25);
  const stillPending = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_score_projection_outbox`,
  );
  assert.equal(Number(stillPending.rows[0]?.n) >= 1, true);
  assert.equal(await weekLeagueProjectionComplete(pool, '2026-12-14', KEY), false);

  const concurrent = await seedAndPublish(pool, '2026-12-15');
  const writerA = new pg.Pool({ connectionString: url.toString(), max: 1 });
  const writerB = new pg.Pool({ connectionString: url.toString(), max: 1 });
  try {
    const [left, right] = await Promise.all([
      writeVerifiedLeagueProjection(writerA, concurrent.seriesId, KEY),
      writeVerifiedLeagueProjection(writerB, concurrent.seriesId, KEY),
    ]);
    assert.equal(['written', 'duplicate'].includes(left), true);
    assert.equal(['written', 'duplicate'].includes(right), true);
    assert.equal(left === 'written' || right === 'written', true);
  } finally {
    await writerA.end();
    await writerB.end();
  }

  const nextWeek = await seedAndPublish(pool, '2026-12-21');
  assert.equal(await writeVerifiedLeagueProjection(pool, nextWeek.seriesId, KEY), 'deferred');
  const kept = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_score_projection_outbox WHERE series_id = $1::uuid`,
    [nextWeek.seriesId],
  );
  assert.equal(kept.rows[0]?.n, 1);
  const nextProjection = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_verified_score_projection WHERE series_id = $1::uuid`,
    [nextWeek.seriesId],
  );
  assert.equal(nextProjection.rows[0]?.n, 1);
  const nextSeasonMissing = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_season WHERE week_start = '2026-12-21'`,
  );
  assert.equal(nextSeasonMissing.rows[0]?.n, 0);

  await pool.query(
    `DELETE FROM league_weekly_score_projection WHERE season_id = $1 AND player_id = $2`,
    [season.seasonId, first.playerId],
  );
  await pool.query(
    `INSERT INTO league_score_projection_outbox (series_id, player_id, enqueued_at_ms)
     VALUES ($1::uuid,$2,1)
     ON CONFLICT (series_id) DO NOTHING`,
    [first.seriesId, first.playerId],
  );
  await pool.end();
  pool = new pg.Pool({ connectionString: url.toString(), max: 6 });
  pool.on('error', () => undefined);
  assert.equal(await writeVerifiedLeagueProjection(pool, first.seriesId, KEY), 'duplicate');
  const restored = await pool.query(
    `SELECT series_count FROM league_weekly_score_projection
      WHERE season_id = $1 AND player_id = $2`,
    [season.seasonId, first.playerId],
  );
  assert.equal(Number(restored.rows[0]?.series_count) >= 1, true);

  // A real projection outage after trusted F2-C COMMIT must leave the
  // league OPEN and recover without a switch that disables league.
  await pool.query(`
    CREATE FUNCTION pzd_test_reject_league_projection() RETURNS trigger
    LANGUAGE plpgsql AS $pzd_test$
    BEGIN
      RAISE EXCEPTION 'TEST_LEAGUE_PROJECTION_UNAVAILABLE';
    END;
    $pzd_test$;
    CREATE TRIGGER pzd_test_projection_outage
    BEFORE INSERT ON league_verified_score_projection
    FOR EACH ROW EXECUTE FUNCTION pzd_test_reject_league_projection();
  `);
  const rankings = new F2CRankingService(pool, { provenanceKey: KEY });
  try {
    await assert.rejects(() => rankings.finalizeWeek('2026-12-14'),
      /TEST_LEAGUE_PROJECTION_UNAVAILABLE/);
    // The lifecycle owns the post-commit continuation exactly once. Even
    // while projection is unavailable, deferral must return the trusted FINAL
    // and must not attempt the failing post-commit projection.
    const deferred = await rankings.finalizeWeek('2026-12-14', { deferLeagueSettlement: true });
    assert.equal(deferred.outcome, 'final');
    if (deferred.outcome === 'final') assert.equal(deferred.alreadyFinal, true);
  } finally {
    await pool.query('DROP TRIGGER pzd_test_projection_outage ON league_verified_score_projection');
    await pool.query('DROP FUNCTION pzd_test_reject_league_projection()');
  }
  const finalized = await pool.query(
    `SELECT state FROM tournament_f2c_settlement WHERE week_start = '2026-12-14'`,
  );
  assert.equal(finalized.rows[0]?.state, 'FINAL');
  await assert.rejects(
    () =>
      pool.query(
        `UPDATE tournament_f2c_settlement SET observed_at_ms = observed_at_ms + 1 WHERE week_start = '2026-12-14'`,
      ),
    /F2C_FINAL_IMMUTABLE|immutable|F2C/i,
  );
  assert.equal(await weekLeagueProjectionComplete(pool, '2026-12-14', KEY), false);
  await assert.rejects(
    () => persistLeagueSettlement(pool, season.seasonId, KEY),
    (error: unknown) =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === 'PROJECTION_PENDING',
  );
  const open = await pool.query(
    `SELECT state FROM league_season WHERE season_id = $1`,
    [season.seasonId],
  );
  assert.equal(open.rows[0]?.state, 'OPEN');
  const drained = await drainLeagueProjectionOutboxUntilIdle(pool, KEY);
  assert.equal(drained >= 1, true);
  const previousPending = await pool.query(
    `SELECT COUNT(*)::int AS n
       FROM league_score_projection_outbox o
       JOIN tournament_daily_claim c ON c.series_id = o.series_id
      WHERE c.original_utc_date >= '2026-12-14' AND c.original_utc_date < '2026-12-21'`,
  );
  assert.equal(previousPending.rows[0]?.n, 0);
  const keptAfterDrain = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_score_projection_outbox WHERE series_id = $1::uuid`,
    [nextWeek.seriesId],
  );
  assert.equal(keptAfterDrain.rows[0]?.n, 1);
  let finalCalls = 0;
  await advanceLeagueCalendar(pool, {
    async finalizeWeek(weekStart, options) {
      finalCalls++;
      assert.equal(weekStart, '2026-12-14');
      assert.equal(options?.deferLeagueSettlement, true);
      return rankings.finalizeWeek(weekStart, options);
    },
  }, Date.parse('2026-12-21T01:01:00Z'), KEY);
  assert.equal(finalCalls, 1);
  const settled = await settleLeagueAfterTrustedFinal(pool, '2026-12-14', KEY);
  assert.equal(settled, 'already_final');
  const nextSeason = await pool.query(
    `SELECT season_id FROM league_season WHERE week_start = '2026-12-21'`,
  );
  assert.equal(nextSeason.rows.length, 1);
  const nextOutbox = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_score_projection_outbox WHERE series_id = $1::uuid`,
    [nextWeek.seriesId],
  );
  assert.equal(nextOutbox.rows[0]?.n, 0);
  const nextMembership = await pool.query(
    `SELECT 1 FROM league_player_membership WHERE season_id = $1 AND player_id = $2`,
    [String(nextSeason.rows[0]?.season_id), nextWeek.playerId],
  );
  assert.equal(nextMembership.rows.length, 1);

  assert.equal(await writeVerifiedLeagueProjection(pool, first.seriesId, KEY), 'rejected');
  const lateMembership = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_player_membership
      WHERE season_id = $1 AND player_id = $2`,
    [season.seasonId, first.playerId],
  );
  assert.equal(lateMembership.rows[0]?.n, 1);
});
