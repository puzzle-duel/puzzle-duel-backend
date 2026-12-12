/**
 * PZD-41 F2-B — PostgreSQL 18 atomic six-game publication.
 * Proves persisted rows, rollback, concurrency and seal authorization.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  MemoryVerifiedAuthorizationGateway,
  PostgresAcceptedMoveLedger,
  PostgresAuthoritativeSnapshotStore,
  PostgresTrustedChallengeStore,
  PostgresTrustedUnitOfWork,
  TrustedGameplayService,
} from '../../../src/tournament/adjudication/index.mts';
import { makeAuth } from '../adjudication/helpers.mts';
import { ControllableClock } from '../../../src/tournament/ingress/clock.mts';
import {
  ADMISSION_JOURNAL_DDL,
  PostgresAdmissionJournal,
} from '../../../src/tournament/ingress/postgres-journal.mts';
import {
  lockSeriesForTransaction,
  PostgresSeriesFenceStore,
  SERIES_FENCE_DDL,
  seriesAdvisoryKeys,
} from '../../../src/tournament/ingress/series-fence.mts';
import { TRUSTED_GAMEPLAY_DDL } from '../../../src/tournament/adjudication/postgres-stores.mts';
import { DAILY_CLAIM_DDL } from '../../../src/tournament/claims/postgres-daily-claim.mts';
import {
  digestManifestPayload,
  PinnedManifestRegistry,
  type PinnedDailyManifest,
} from '../../../src/tournament/claims/pinned-manifest-registry.mts';
import { SERIES_WRITER_DDL } from '../../../src/tournament/auth/series-writer-binding.mts';
import {
  parseInitialGameState,
  replayCore001V3,
  stateHashV3,
  stateToJson,
} from '../../../src/engine/core001v3/index.mts';
import { computeFourCategoryScores } from '../../../src/tournament/results/four-category-scores.mts';
import {
  applyRankedMove,
  DYNAMIC_FUN_RANKED_RULES,
  parseRankedInitial,
  rankedHash,
  rankedToJson,
  type RankedRuntime,
} from '../../../src/tournament/ruleset/ranked-ruleset.mts';
import { generateUtcDailyDynamicFunManifest } from '../../../src/tournament/uat/utc-daily-dynamic-fun-manifest.mts';
import {
  F2A_PUBLICATION_DROP_DDL,
  evaluateLeaderboardReadEligibility,
  evaluateStructuralReadiness,
  rejectInMemoryProvenanceAttestation,
} from '../../../src/tournament/results/f2a-publication-schema.mts';
import {
  F2B_FAULT_POINTS,
  F2BPublicationService,
  type F2BPublishResult,
} from '../../../src/tournament/results/f2b-publication.mts';

const url =
  process.env.PZD_INGRESS_DATABASE_URL ??
  'postgresql://pzd:pzd@127.0.0.1:55432/pzd_ingress';
const KEY = 'test-only-f2b-provenance-key-not-a-secret';
const __dirname = dirname(fileURLToPath(import.meta.url));

const scoringFixture = JSON.parse(
  readFileSync(
    join(__dirname, '../../../docs/contracts/gameplay/v3/fixtures/V3-02-single-wave.json'),
    'utf8',
  ),
);
const zeroFixture = JSON.parse(
  readFileSync(
    join(__dirname, '../../../docs/contracts/gameplay/v3/fixtures/V3-09-move-limit.json'),
    'utf8',
  ),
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
const zeroGames: GamePlan[] = [0, 1, 2, 3, 4, 5].map(() => ({
  initial: zeroInitial,
  moves: zeroFixture.moves,
}));
const mixedManifest = buildManifest('f2b-mixed', mixedGames);
const zeroManifest = buildManifest('f2b-zero', zeroGames);
const dynamicFunDaily = generateUtcDailyDynamicFunManifest('2026-12-14');
const dynamicFunManifest: PinnedDailyManifest = {
  digest: digestManifestPayload(dynamicFunDaily.contentVersion, dynamicFunDaily.subgames),
  contentVersion: dynamicFunDaily.contentVersion,
  subgames: dynamicFunDaily.subgames,
};
const manifests = new PinnedManifestRegistry(
  [mixedManifest, zeroManifest, dynamicFunManifest],
  mixedManifest.digest,
);
const plans = new Map<string, readonly GamePlan[]>([
  [mixedManifest.digest, mixedGames],
  [zeroManifest.digest, zeroGames],
]);

let pool: pg.Pool;

before(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 });
  const version = await pool.query('SHOW server_version_num');
  const num = Number(version.rows[0].server_version_num);
  assert.ok(num >= 180000 && num < 190000, `PostgreSQL 18 required, got ${num}`);
  await pool.query(F2A_PUBLICATION_DROP_DDL);
  await pool.query('DROP TABLE IF EXISTS authoritative_game_snapshot');
  await pool.query('DROP TABLE IF EXISTS accepted_move_ledger');
  await pool.query('DROP TABLE IF EXISTS trusted_challenge_binding');
  await pool.query('DROP TABLE IF EXISTS tournament_series_writer');
  await pool.query('DROP TABLE IF EXISTS series_fence_state');
  await pool.query('DROP TABLE IF EXISTS command_admission_journal');
  await pool.query('DROP TABLE IF EXISTS tournament_daily_claim CASCADE');
  await pool.query(DAILY_CLAIM_DDL);
  await pool.query(SERIES_FENCE_DDL);
  await pool.query(TRUSTED_GAMEPLAY_DDL);
  await pool.query(ADMISSION_JOURNAL_DDL);
  await pool.query(SERIES_WRITER_DDL);
  await new F2BPublicationService(pool, { provenanceKey: KEY, manifests }).migrate();
});

after(async () => {
  await pool.query(F2A_PUBLICATION_DROP_DDL);
  await pool.end();
});

function service(hooks?: ConstructorParameters<typeof F2BPublicationService>[1]['hooks']) {
  return new F2BPublicationService(pool, { provenanceKey: KEY, manifests, hooks });
}

async function counts(seriesId: string) {
  const n = async (sql: string) =>
    Number((await pool.query(sql, [seriesId])).rows[0].n);
  return {
    completion: await n(
      'SELECT count(*)::int AS n FROM tournament_daily_series_completion WHERE series_id=$1',
    ),
    scores: await n(
      'SELECT count(*)::int AS n FROM tournament_verified_subgame_score WHERE series_id=$1',
    ),
    categories: await n(
      'SELECT count(*)::int AS n FROM tournament_daily_result_category WHERE series_id=$1',
    ),
    badge: await n('SELECT count(*)::int AS n FROM tournament_on_time_badge WHERE series_id=$1'),
    provenance: await n(
      'SELECT count(*)::int AS n FROM tournament_f2b_trusted_provenance WHERE series_id=$1',
    ),
  };
}

type SeedMode = 'complete' | 'five' | 'h1_open';

async function seed(args?: {
  manifest?: PinnedDailyManifest;
  mode?: SeedMode;
  startedAtMs?: number;
  originalUtcDate?: string;
  h1ReceivedAtMs?: number;
  fenceStatus?: 'ACTIVE' | 'AWAIT_ADVANCE' | 'COMPLETED' | 'FORFEITED';
  claimStatus?: 'ACTIVE' | 'AWAIT_ADVANCE' | 'COMPLETED' | 'FORFEITED';
  writerGeneration?: number;
  fenceScore?: 'sum' | 'wrong';
  manifestDigest?: string;
  completesSeries?: boolean;
  hardCutoffAtMs?: number | null;
  h1JournalOutcome?: 'applied' | 'pending';
}) {
  const manifest = args?.manifest ?? mixedManifest;
  const plan = plans.get(manifest.digest);
  if (!plan) throw new Error('missing plan');
  const mode = args?.mode ?? 'complete';
  const seriesId = randomUUID();
  const playerId = randomUUID();
  const sessionId = randomUUID();
  const deviceId = randomUUID();
  const writerGeneration = args?.writerGeneration ?? 1;
  const originalUtcDate = args?.originalUtcDate ?? '2026-11-17';
  const startedAtMs = args?.startedAtMs ?? Date.parse('2026-11-17T12:00:00.000Z');
  const h1ReceivedAtMs = args?.h1ReceivedAtMs ?? startedAtMs + 60_000;
  const claimStatus = args?.claimStatus ?? 'ACTIVE';
  const fenceStatus =
    args?.fenceStatus ?? (mode === 'h1_open' ? 'ACTIVE' : mode === 'complete' ? 'AWAIT_ADVANCE' : 'ACTIVE');

  await pool.query(
    `INSERT INTO tournament_daily_claim
       (series_id, player_id, original_utc_date, started_at_ms, manifest_digest, status)
     VALUES ($1,$2,$3::date,$4,$5,$6)`,
    [
      seriesId,
      playerId,
      originalUtcDate,
      startedAtMs,
      args?.manifestDigest ?? manifest.digest,
      claimStatus,
    ],
  );

  const played: { ordinal: number; score: number; admissionId: string }[] = [];
  let running = 0;
  let h1AdmissionId = randomUUID();
  for (let index = 0; index < 6; index += 1) {
    const ordinal = index + 1;
    const game = plan[index]!;
    const sub = manifest.subgames[index]!;
    const initial = parseInitialGameState(game.initial);
    const initialJson = stateToJson(initial);
    const initialDigest = stateHashV3(initial);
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
        initialDigest,
        JSON.stringify(initialJson),
        startedAtMs,
      ],
    );

    const includeTerminal = mode === 'complete' || (mode === 'five' && ordinal <= 5) || (mode === 'h1_open' && ordinal <= 5);
    if (!includeTerminal) {
      if (mode === 'h1_open' && ordinal === 6) {
        await pool.query(
          `INSERT INTO authoritative_game_snapshot (
             series_key, player_id, subgame_ordinal, challenge_id, board_revision,
             move_cursor, state_hash, score, status, terminal_reason, state_json,
             ledger_admission_seq, writer_generation, produced_by_admission_id
           ) VALUES ($1,$2,6,$3,0,0,$4,0,'in_progress',NULL,$5::jsonb,0,$6,NULL)`,
          [
            seriesId,
            playerId,
            sub.challengeId,
            initialDigest,
            JSON.stringify(initialJson),
            writerGeneration,
          ],
        );
      }
      continue;
    }

    const replayed = replayCore001V3({ initialState: game.initial, moves: game.moves });
    if (!replayed.ok || replayed.finalState.status !== 'ended') {
      throw new Error(`fixture ordinal ${ordinal} did not end`);
    }
    const admissionId = randomUUID();
    if (ordinal === 6) h1AdmissionId = admissionId;
    const seq = ordinal;
    const revision = ordinal;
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
        seq,
        revision,
        JSON.stringify({
          offerIndex: move.offerIndex,
          tap: { row: move.tap[0], column: move.tap[1] },
        }),
        delta,
        running,
        initialDigest,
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
       ) VALUES ($1,$2,$3,$4,$5,1,$6,$7,'ended',$8,$9::jsonb,$10,$11,$12)`,
      [
        seriesId,
        playerId,
        ordinal,
        sub.challengeId,
        revision,
        replayed.stateHash,
        running,
        replayed.finalState.terminalReason,
        JSON.stringify(stateToJson(replayed.finalState)),
        seq,
        writerGeneration,
        admissionId,
      ],
    );
    const journalOutcome = ordinal === 6 ? (args?.h1JournalOutcome ?? 'applied') : 'applied';
    const receivedMs = ordinal === 6 ? h1ReceivedAtMs : startedAtMs + ordinal * 1000;
    await pool.query(
      `INSERT INTO command_admission_journal (
         admission_id, series_key, player_id, command_type, idempotency_key, payload_hash,
         trusted_received_at_ms, db_trusted_received_at_ms, admission_seq, outcome,
         expected_board_revision, writer_generation, score_delta, completes_series
       ) VALUES ($1,$2,$3,'move',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        admissionId,
        seriesId,
        playerId,
        `move-${ordinal}`,
        createHash('sha256').update(admissionId).digest('hex'),
        receivedMs,
        receivedMs,
        seq,
        journalOutcome,
        revision - 1,
        writerGeneration,
        args?.completesSeries ? 999_999 : null,
        args?.completesSeries === true,
      ],
    );
    played.push({ ordinal, score: replayed.finalState.score, admissionId });
  }

  const fenceScore = args?.fenceScore === 'wrong' ? running + 50 : running;
  const boardRevision = mode === 'h1_open' ? 5 : played.length;
  await pool.query(
    `INSERT INTO series_fence_state (
       series_key, board_revision, writer_generation, status, idle_deadline_at_ms,
       hard_cutoff_at_ms, score, results_published, last_applied_admission_id,
       thinking_extension_consumed
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE,$8,FALSE)`,
    [
      seriesId,
      boardRevision,
      writerGeneration,
      fenceStatus,
      h1ReceivedAtMs + 300_000,
      args?.hardCutoffAtMs === undefined
        ? Date.parse('2099-01-01T00:00:00.000Z')
        : args.hardCutoffAtMs,
      fenceScore,
      mode === 'complete' ? h1AdmissionId : null,
    ],
  );
  await pool.query(
    `INSERT INTO tournament_series_writer
       (series_key, player_id, session_id, device_id, writer_generation, updated_at_ms)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [seriesId, playerId, sessionId, deviceId, writerGeneration, startedAtMs],
  );

  if (mode === 'h1_open') {
    h1AdmissionId = randomUUID();
    await pool.query(
      `INSERT INTO command_admission_journal (
         admission_id, series_key, player_id, command_type, idempotency_key, payload_hash,
         trusted_received_at_ms, db_trusted_received_at_ms, admission_seq, outcome,
         expected_board_revision, writer_generation, score_delta, completes_series
       ) VALUES ($1,$2,$3,'move',$4,$5,$6,$7,6,'pending',5,$8,NULL,FALSE)`,
      [
        h1AdmissionId,
        seriesId,
        playerId,
        'move-h1-open',
        createHash('sha256').update(h1AdmissionId).digest('hex'),
        h1ReceivedAtMs,
        h1ReceivedAtMs,
        writerGeneration,
      ],
    );
  }

  return {
    seriesId,
    playerId,
    writerGeneration,
    h1AdmissionId,
    h1ReceivedAtMs,
    startedAtMs,
    played,
    running,
    manifest,
  };
}

function advanceHarness(row: {
  seriesId: string;
  playerId: string;
  writerGeneration: number;
  h1ReceivedAtMs: number;
  ordinal: number;
}) {
  const clock = new ControllableClock(new Date(row.h1ReceivedAtMs + 1_000));
  const authGw = new MemoryVerifiedAuthorizationGateway();
  authGw.register(
    makeAuth({
      seriesKey: row.seriesId,
      playerId: row.playerId,
      writerGeneration: row.writerGeneration,
      ordinal: row.ordinal,
      status: 'AWAIT_ADVANCE',
    }),
  );
  const uow = new PostgresTrustedUnitOfWork(pool);
  const gameplay = new TrustedGameplayService({
    journal: new PostgresAdmissionJournal(pool, clock),
    fence: new PostgresSeriesFenceStore(pool),
    challenges: new PostgresTrustedChallengeStore(pool),
    ledger: new PostgresAcceptedMoveLedger(pool),
    snapshots: new PostgresAuthoritativeSnapshotStore(pool),
    clock,
    authorization: authGw,
    postgresUow: uow,
  });
  return {
    gameplay,
    uow,
    hints: {
      seriesKeyHint: row.seriesId,
      playerIdHint: row.playerId,
      writerGenerationHint: row.writerGeneration,
    },
  };
}

function h1Move(open: {
  seriesId: string;
  playerId: string;
  h1AdmissionId: string;
  h1ReceivedAtMs: number;
}) {
  return {
    seriesKey: open.seriesId,
    playerId: open.playerId,
    subgameOrdinal: 6,
    admissionId: open.h1AdmissionId,
    admissionSeq: 6,
    trustedReceivedAt: new Date(open.h1ReceivedAtMs),
    move: {
      offerIndex: 0 as const,
      tap: [0, 0] as [number, number],
      expectedBoardRevision: 5,
      writerGeneration: 1,
    },
  };
}

async function assertH1StayedPending(seriesId: string, admissionId: string) {
  assert.deepEqual(await counts(seriesId), {
    completion: 0,
    scores: 0,
    categories: 0,
    badge: 0,
    provenance: 0,
  });
  const journal = await pool.query(
    `SELECT outcome FROM command_admission_journal WHERE admission_id=$1`,
    [admissionId],
  );
  assert.equal(journal.rows[0].outcome, 'pending');
  const snap = await pool.query(
    `SELECT status, board_revision FROM authoritative_game_snapshot
     WHERE series_key=$1 AND subgame_ordinal=6`,
    [seriesId],
  );
  assert.equal(snap.rows[0].status, 'in_progress');
  assert.equal(Number(snap.rows[0].board_revision), 0);
  const ledger = await pool.query(
    `SELECT count(*)::int AS n FROM accepted_move_ledger
     WHERE series_key=$1 AND subgame_ordinal=6`,
    [seriesId],
  );
  assert.equal(ledger.rows[0].n, 0);
  const fence = await pool.query(
    `SELECT status, results_published, board_revision
     FROM series_fence_state WHERE series_key=$1`,
    [seriesId],
  );
  assert.equal(fence.rows[0].status, 'ACTIVE');
  assert.equal(fence.rows[0].results_published, false);
  assert.equal(Number(fence.rows[0].board_revision), 5);
}

function publishedScores(result: F2BPublishResult) {
  assert.equal(result.outcome === 'rejected', false, JSON.stringify(result));
  if (result.outcome === 'rejected') throw new Error('unreachable');
  return result;
}

describe('PZD-41 F2-B atomic six-game publication', () => {
  it('publishes six replay-derived scores, four categories, badge and seal once', async () => {
    const row = await seed({ completesSeries: true });
    let lockHeld = false;
    const keys = seriesAdvisoryKeys(row.seriesId);
    const result = publishedScores(
      await service({
        observe: async (point, client) => {
          if (point !== 'after_lock') return;
          const locks = await client.query(
            `SELECT classid::int4 AS classid, objid::int4 AS objid
             FROM pg_locks
             WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted`,
          );
          lockHeld = locks.rows.some(
            (held) => Number(held.classid) === keys[0] && Number(held.objid) === keys[1],
          );
        },
      }).publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: row.writerGeneration,
        commandIdempotencyKey: 'cmd-original',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(lockHeld, true);
    assert.equal(result.outcome, 'published');
    assert.equal(result.revision, 1);
    assert.deepEqual(
      result.subgameScores.map((game) => game.score),
      row.played.map((game) => game.score),
    );
    assert.ok(result.subgameScores.every((game) => game.score !== result.all));
    const categories = computeFourCategoryScores(
      row.played.map((game) => ({ ordinal: game.ordinal, score: game.score })),
    );
    assert.equal(result.easy, categories.easy);
    assert.equal(result.medium, categories.medium);
    assert.equal(result.hard, categories.hard);
    assert.equal(result.all, categories.all);
    assert.equal(result.onTimeAwarded, true);
    assert.equal(result.commandIdempotencyKey, 'cmd-original');
    assert.deepEqual(await counts(row.seriesId), {
      completion: 1,
      scores: 6,
      categories: 4,
      badge: 1,
      provenance: 1,
    });
    const stored = await pool.query(
      `SELECT score FROM tournament_verified_subgame_score
       WHERE series_id=$1 ORDER BY subgame_ordinal`,
      [row.seriesId],
    );
    assert.deepEqual(
      stored.rows.map((item) => Number(item.score)),
      row.played.map((game) => game.score),
    );
    const fence = await pool.query(
      `SELECT status, results_published FROM series_fence_state WHERE series_key=$1`,
      [row.seriesId],
    );
    assert.equal(fence.rows[0].status, 'COMPLETED');
    assert.equal(fence.rows[0].results_published, true);
    const claim = await pool.query(
      `SELECT status FROM tournament_daily_claim WHERE series_id=$1`,
      [row.seriesId],
    );
    assert.equal(claim.rows[0].status, 'COMPLETED');
    const structural = await evaluateStructuralReadiness(pool, row.seriesId);
    assert.equal(structural.structurallyComplete, true);
    const flags = await pool.query(
      `SELECT publication_authorized, replay_verified
       FROM tournament_f2a_structural_readiness WHERE series_id=$1`,
      [row.seriesId],
    );
    assert.equal(flags.rows[0].publication_authorized, false);
    assert.equal(flags.rows[0].replay_verified, false);
    const closed = await evaluateLeaderboardReadEligibility(pool, row.seriesId);
    assert.deepEqual(closed, {
      authorized: false,
      reason: 'F2B_PROVENANCE_SEAL_UNVERIFIED',
    });
    const open = await evaluateLeaderboardReadEligibility(pool, row.seriesId, {
      provenanceKey: KEY,
    });
    assert.equal(open.authorized, true);
    if (open.authorized) {
      assert.equal(open.easy, categories.easy);
      assert.equal(open.all, categories.all);
      assert.equal(open.onTimeAwarded, true);
    }
  });

  it('publishes a completed series whose six games all scored zero', async () => {
    const row = await seed({ manifest: zeroManifest });
    const result = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'zero',
        event: 'h1_terminal_move',
      }),
    );
    assert.deepEqual(
      result.subgameScores.map((game) => game.score),
      [0, 0, 0, 0, 0, 0],
    );
    assert.equal(result.easy, 0);
    assert.equal(result.medium, 0);
    assert.equal(result.hard, 0);
    assert.equal(result.all, 0);
    assert.equal((await counts(row.seriesId)).completion, 1);
  });

  it('does not publish five games', async () => {
    const row = await seed({ mode: 'five' });
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'five',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    if (result.outcome === 'rejected') {
      assert.equal(result.reason, 'MISSING_OR_DUPLICATE_ORDINAL');
    }
    assert.deepEqual(await counts(row.seriesId), {
      completion: 0,
      scores: 0,
      categories: 0,
      badge: 0,
      provenance: 0,
    });
  });

  it('rejects a missing ordinal and a duplicate terminal ledger row', async () => {
    const dup = await seed();
    await pool.query(
      `INSERT INTO accepted_move_ledger (
         series_key, player_id, subgame_ordinal, challenge_id, admission_id, admission_seq,
         board_revision_after, move_json, score_delta, score_after, state_hash_before,
         state_hash_after, rules_version, trusted_received_at_ms, terminal_after, terminal_reason
       )
       SELECT series_key, player_id, subgame_ordinal, challenge_id, $2, admission_seq + 10,
              board_revision_after + 10, move_json, score_delta, score_after, state_hash_before,
              state_hash_after, rules_version, trusted_received_at_ms, TRUE, terminal_reason
       FROM accepted_move_ledger
       WHERE series_key=$1 AND subgame_ordinal=3`,
      [dup.seriesId, randomUUID()],
    );
    const rejected = await service().publish({
      seriesId: dup.seriesId,
      playerId: dup.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'dup-ordinal',
      event: 'h1_terminal_move',
    });
    assert.equal(rejected.outcome, 'rejected');
    if (rejected.outcome === 'rejected') {
      assert.equal(rejected.reason, 'MISSING_OR_DUPLICATE_ORDINAL');
    }
    assert.equal((await counts(dup.seriesId)).completion, 0);

    const row = await seed();
    const snap = await pool.query(
      `SELECT * FROM authoritative_game_snapshot WHERE series_key=$1 AND subgame_ordinal=1`,
      [row.seriesId],
    );
    const existing = snap.rows[0];
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO authoritative_game_snapshot (
             series_key, player_id, subgame_ordinal, challenge_id, board_revision, move_cursor,
             state_hash, score, status, terminal_reason, state_json, ledger_admission_seq,
             writer_generation, produced_by_admission_id
           ) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13)`,
          [
            existing.series_key,
            existing.player_id,
            existing.challenge_id,
            existing.board_revision,
            existing.move_cursor,
            existing.state_hash,
            existing.score,
            existing.status,
            existing.terminal_reason,
            JSON.stringify(existing.state_json),
            existing.ledger_admission_seq,
            existing.writer_generation,
            existing.produced_by_admission_id,
          ],
        ),
      /duplicate|unique/i,
    );
  });

  it('rejects a forged challenge digest', async () => {
    const row = await seed();
    await pool.query(
      `UPDATE trusted_challenge_binding
       SET initial_state_digest=$2
       WHERE series_key=$1 AND subgame_ordinal=2`,
      [row.seriesId, 'ab'.repeat(32)],
    );
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'forged-digest',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    if (result.outcome === 'rejected') assert.equal(result.reason, 'CHALLENGE_DIGEST_MISMATCH');
    assert.equal((await counts(row.seriesId)).completion, 0);
  });

  it('rejects an unpinned manifest digest', async () => {
    const row = await seed({ manifestDigest: 'cd'.repeat(32) });
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'forged-manifest',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    if (result.outcome === 'rejected') assert.equal(result.reason, 'MANIFEST_UNPINNED');
    assert.equal((await counts(row.seriesId)).completion, 0);
  });

  it('rejects a forged terminal state hash', async () => {
    const row = await seed();
    await pool.query(
      `UPDATE authoritative_game_snapshot SET state_hash=$2
       WHERE series_key=$1 AND subgame_ordinal=6`,
      [row.seriesId, 'ef'.repeat(32)],
    );
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'forged-hash',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    if (result.outcome === 'rejected') assert.equal(result.reason, 'REPLAY_MISMATCH');
    assert.equal((await counts(row.seriesId)).scores, 0);
  });

  it('rejects a ledger/snapshot score mismatch', async () => {
    const row = await seed();
    await pool.query(
      `UPDATE authoritative_game_snapshot SET score = score + 1
       WHERE series_key=$1 AND subgame_ordinal=4`,
      [row.seriesId],
    );
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'forged-score',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    if (result.outcome === 'rejected') {
      assert.equal(result.reason, 'LEDGER_SNAPSHOT_SCORE_MISMATCH');
    }
    assert.equal((await counts(row.seriesId)).categories, 0);
  });

  it('rejects in-memory provenance and a caller verified flag', async () => {
    assert.throws(
      () =>
        rejectInMemoryProvenanceAttestation({
          verified: true,
          provenanceSeal: 'a'.repeat(64),
        }),
      /IN_MEMORY_PROVENANCE_FORBIDDEN/,
    );
    const row = await seed();
    await assert.rejects(
      () =>
        service().publish({
          seriesId: row.seriesId,
          playerId: row.playerId,
          writerGeneration: 1,
          commandIdempotencyKey: 'mint',
          event: 'h1_terminal_move',
          verified: true,
        } as never),
      /CLIENT_AUTHORITY_FORBIDDEN/,
    );
    assert.equal((await counts(row.seriesId)).completion, 0);
  });

  it('rejects a forged provenance row and keeps the structural view unauthorized', async () => {
    const row = await seed();
    const published = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'seal',
        event: 'h1_terminal_move',
      }),
    );
    await assert.rejects(
      () =>
        pool.query(
          `UPDATE tournament_f2b_trusted_provenance SET provenance_seal=$2 WHERE series_id=$1`,
          [row.seriesId, 'd'.repeat(64)],
        ),
      /F2B_PUBLICATION_IMMUTABLE|integrity/i,
    );
    const still = await evaluateLeaderboardReadEligibility(pool, row.seriesId, {
      provenanceKey: KEY,
    });
    assert.equal(still.authorized, true);

    const synthetic = randomUUID();
    const started = Date.parse('2026-11-17T08:00:00.000Z');
    await pool.query(
      `INSERT INTO tournament_daily_claim
         (series_id, player_id, original_utc_date, started_at_ms, manifest_digest, status)
       VALUES ($1,$2,'2026-11-17',$3,$4,'COMPLETED')`,
      [synthetic, 'synthetic-player', started, 'a'.repeat(64)],
    );
    await pool.query(
      `INSERT INTO tournament_daily_series_completion (
         series_id, player_id, original_utc_date, claim_started_at_ms, completed_at_ms,
         manifest_digest, publication_idempotency_key, revision
       ) VALUES ($1,$2,'2026-11-17',$3,$4,$5,$6,1)`,
      [
        synthetic,
        'synthetic-player',
        started,
        started + 1000,
        'a'.repeat(64),
        `f2-publish:${synthetic}`,
      ],
    );
    for (let ordinal = 1; ordinal <= 6; ordinal += 1) {
      await pool.query(
        `INSERT INTO tournament_verified_subgame_score
           (series_id, subgame_ordinal, challenge_id, state_hash, score, ledger_admission_seq)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [synthetic, ordinal, `c-${ordinal}`, 'c'.repeat(64), ordinal * 10, ordinal],
      );
    }
    const cats = computeFourCategoryScores(
      [1, 2, 3, 4, 5, 6].map((ordinal) => ({ ordinal, score: ordinal * 10 })),
    );
    for (const [category, score] of [
      ['EASY', cats.easy],
      ['MEDIUM', cats.medium],
      ['HARD', cats.hard],
      ['ALL', cats.all],
    ] as const) {
      await pool.query(
        `INSERT INTO tournament_daily_result_category (series_id, category, score)
         VALUES ($1,$2,$3)`,
        [synthetic, category, score],
      );
    }
    await pool.query(
      `INSERT INTO tournament_on_time_badge
         (series_id, awarded, claim_started_at_ms, original_utc_date)
       VALUES ($1,TRUE,$2,'2026-11-17')`,
      [synthetic, started],
    );
    await pool.query(
      `INSERT INTO tournament_f2b_trusted_provenance
         (series_id, revision, verified_at_ms, provenance_seal)
       VALUES ($1,1,$2,$3)`,
      [synthetic, started, 'd'.repeat(64)],
    );
    const forged = await evaluateLeaderboardReadEligibility(pool, synthetic, {
      provenanceKey: KEY,
    });
    assert.equal(forged.authorized, false);
    assert.equal(forged.reason, 'F2B_PROVENANCE_SEAL_UNVERIFIED');
    assert.notEqual(published.provenanceSeal, 'd'.repeat(64));
  });

  it('serializes two connections onto one publication', async () => {
    const row = await seed();
    const input = {
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'race',
      event: 'h1_terminal_move' as const,
    };
    const [a, b] = await Promise.all([service().publish(input), service().publish(input)]);
    const outcomes = [a.outcome, b.outcome].sort();
    assert.deepEqual(outcomes, ['duplicate', 'published']);
    assert.equal((await counts(row.seriesId)).completion, 1);
    assert.equal((await counts(row.seriesId)).scores, 6);
    if (a.outcome !== 'rejected' && b.outcome !== 'rejected') {
      assert.equal(a.provenanceSeal, b.provenanceSeal);
      assert.equal(a.revision, 1);
      assert.equal(b.revision, 1);
    }
  });

  it('returns the original result for the same key and for a different key', async () => {
    const row = await seed();
    const first = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'same-key',
        event: 'h1_terminal_move',
      }),
    );
    const same = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'same-key',
        event: 'h1_terminal_move',
      }),
    );
    const other = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 2,
        commandIdempotencyKey: 'different-key',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(same.outcome, 'duplicate');
    assert.equal(other.outcome, 'duplicate');
    assert.equal(same.provenanceSeal, first.provenanceSeal);
    assert.equal(other.provenanceSeal, first.provenanceSeal);
    assert.equal(same.commandIdempotencyKey, 'same-key');
    assert.equal(other.commandIdempotencyKey, 'same-key');
    assert.equal((await counts(row.seriesId)).completion, 1);
    assert.equal((await counts(row.seriesId)).provenance, 1);
    const storedKey = await pool.query(
      `SELECT source_command_idempotency_key, revision
       FROM tournament_daily_series_completion WHERE series_id=$1`,
      [row.seriesId],
    );
    assert.equal(storedKey.rows[0].source_command_idempotency_key, 'same-key');
    assert.equal(Number(storedKey.rows[0].revision), 1);
  });

  it('rejects a stale writer before any publication row exists', async () => {
    const row = await seed({ writerGeneration: 2 });
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'stale',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    if (result.outcome === 'rejected') assert.equal(result.reason, 'STALE_WRITER');
    assert.equal((await counts(row.seriesId)).completion, 0);
  });

  it('does not publish a forfeited series', async () => {
    const row = await seed({ claimStatus: 'FORFEITED', fenceStatus: 'FORFEITED' });
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'forfeit',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    if (result.outcome === 'rejected') assert.equal(result.reason, 'FORFEITED_SERIES');
    assert.equal((await counts(row.seriesId)).completion, 0);
  });

  it('does not publish a nonterminal H1 or a between-game Advance', async () => {
    const open = await seed({ mode: 'h1_open' });
    const early = await service().publish({
      seriesId: open.seriesId,
      playerId: open.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'early-h1',
      event: 'h1_terminal_move',
    });
    assert.equal(early.outcome, 'rejected');
    if (early.outcome === 'rejected') assert.equal(early.reason, 'H1_NOT_TERMINAL');
    assert.equal((await counts(open.seriesId)).completion, 0);

    const ready = await seed();
    const advance = await service().publish({
      seriesId: ready.seriesId,
      playerId: ready.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'advance',
      event: 'between_game_advance',
    });
    assert.equal(advance.outcome, 'rejected');
    if (advance.outcome === 'rejected') {
      assert.equal(advance.reason, 'COMPLETION_EVENT_BLOCKED');
    }
    assert.equal((await counts(ready.seriesId)).completion, 0);
  });

  it('awards On-Time from the claim start across UTC midnight, not the finish time', async () => {
    const beforeMidnight = Date.parse('2026-11-17T23:59:59.999Z');
    const afterMidnight = Date.parse('2026-11-18T00:05:00.000Z');
    const onTime = await seed({
      manifest: zeroManifest,
      startedAtMs: beforeMidnight,
      h1ReceivedAtMs: afterMidnight,
    });
    const onResult = publishedScores(
      await service().publish({
        seriesId: onTime.seriesId,
        playerId: onTime.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'badge-on',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(onResult.onTimeAwarded, true);
    assert.equal(onResult.completedAtMs, afterMidnight);

    const lateStart = Date.parse('2026-11-18T00:00:00.000Z');
    const late = await seed({
      manifest: zeroManifest,
      startedAtMs: lateStart,
      h1ReceivedAtMs: lateStart + 60_000,
    });
    const lateResult = publishedScores(
      await service().publish({
        seriesId: late.seriesId,
        playerId: late.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'badge-off',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(lateResult.onTimeAwarded, false);
  });

  it('publishes a timely terminal H1 whose hard cutoff is already in the past', async () => {
    const started = Date.parse('2026-11-17T12:00:00.000Z');
    const received = started + 10_000;
    const row = await seed({
      startedAtMs: started,
      h1ReceivedAtMs: received,
      hardCutoffAtMs: received - 1,
    });
    const result = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'after-cutoff-processing',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(result.completedAtMs, received);
    assert.equal((await counts(row.seriesId)).completion, 1);
  });

  it('hides partial rows until commit and leaves nothing after rollback', async () => {
    const hidden = await seed();
    let visibleDuring = -1;
    await service({
      observe: async (point) => {
        if (point !== 'after_category_ALL') return;
        visibleDuring = Number(
          (
            await pool.query(
              `SELECT count(*)::int AS n FROM tournament_daily_result_category WHERE series_id=$1`,
              [hidden.seriesId],
            )
          ).rows[0].n,
        );
      },
    }).publish({
      seriesId: hidden.seriesId,
      playerId: hidden.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'visible',
      event: 'h1_terminal_move',
    });
    assert.equal(visibleDuring, 0);
    assert.equal((await counts(hidden.seriesId)).categories, 4);

    const rolled = await seed();
    await assert.rejects(
      () =>
        service({
          inject: (point) => {
            if (point === 'before_commit') throw new Error('FAULT:before_commit');
          },
        }).publish({
          seriesId: rolled.seriesId,
          playerId: rolled.playerId,
          writerGeneration: 1,
          commandIdempotencyKey: 'rollback',
          event: 'h1_terminal_move',
        }),
      /FAULT:before_commit/,
    );
    assert.deepEqual(await counts(rolled.seriesId), {
      completion: 0,
      scores: 0,
      categories: 0,
      badge: 0,
      provenance: 0,
    });
    const again = publishedScores(
      await service().publish({
        seriesId: rolled.seriesId,
        playerId: rolled.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'rollback',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(again.outcome, 'published');
    assert.equal((await counts(rolled.seriesId)).categories, 4);
  });

  for (const point of F2B_FAULT_POINTS) {
    it(`rolls back every publication row when ${point} faults`, async () => {
      const row = await seed();
      await assert.rejects(
        () =>
          service({
            inject: (current) => {
              if (current === point) throw new Error(`FAULT:${point}`);
            },
          }).publish({
            seriesId: row.seriesId,
            playerId: row.playerId,
            writerGeneration: 1,
            commandIdempotencyKey: `fault-${point}`,
            event: 'h1_terminal_move',
          }),
        new RegExp(`FAULT:${point}`),
      );
      assert.deepEqual(await counts(row.seriesId), {
        completion: 0,
        scores: 0,
        categories: 0,
        badge: 0,
        provenance: 0,
      });
      const fence = await pool.query(
        `SELECT results_published, status FROM series_fence_state WHERE series_key=$1`,
        [row.seriesId],
      );
      assert.equal(fence.rows[0].results_published, false);
      assert.notEqual(fence.rows[0].status, 'COMPLETED');
    });
  }

  it('PZD-66 releases the publication client before post-commit pool work', async () => {
    const row = await seed();
    const single = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 3000 });
    try {
      let hookRan = false;
      const publisher = new F2BPublicationService(single, {
        provenanceKey: KEY,
        manifests,
        hooks: {
          afterCommit: async () => {
            assert.equal(single.totalCount - single.idleCount, 0);
            const visible = await single.query(
              'SELECT 1 FROM tournament_daily_series_completion WHERE series_id=$1',
              [row.seriesId],
            );
            assert.equal(visible.rowCount, 1);
            hookRan = true;
          },
        },
      });
      const result = publishedScores(await publisher.publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'pool-release-publication',
        event: 'h1_terminal_move',
      }));
      assert.equal(result.outcome, 'published');
      assert.equal(hookRan, true);
      assert.equal(single.waitingCount, 0);
      assert.equal((await counts(row.seriesId)).completion, 1);
    } finally {
      await single.end();
    }
  });

  it('PZD-66 releases the H1 adjudication client before post-commit pool work', async () => {
    const open = await seed({ mode: 'h1_open' });
    const single = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 3000 });
    try {
      const uow = new PostgresTrustedUnitOfWork(single);
      uow.setSixGamePublisher(new F2BPublicationService(single, { provenanceKey: KEY, manifests }));
      let hookRan = false;
      uow.setFaultHooks({
        afterCommitBeforeResponse: async () => {
          assert.equal(single.totalCount - single.idleCount, 0);
          const visible = await single.query(
            'SELECT 1 FROM tournament_daily_series_completion WHERE series_id=$1',
            [open.seriesId],
          );
          assert.equal(visible.rowCount, 1);
          hookRan = true;
        },
      });
      const result = await uow.adjudicateAcceptedMove({
        seriesKey: open.seriesId,
        playerId: open.playerId,
        subgameOrdinal: 6,
        admissionId: open.h1AdmissionId,
        admissionSeq: 6,
        trustedReceivedAt: new Date(open.h1ReceivedAtMs),
        move: { offerIndex: 0, tap: [0, 0], expectedBoardRevision: 5, writerGeneration: 1 },
      });
      assert.equal(result.decision, 'apply');
      assert.equal(hookRan, true);
      assert.equal(single.waitingCount, 0);
      assert.equal((await counts(open.seriesId)).completion, 1);
    } finally {
      await single.end();
    }
  });

  it('reconciles the original publication after the response is lost', async () => {
    const row = await seed();
    await assert.rejects(
      () =>
        service({
          afterCommit: () => {
            throw new Error('LOST_RESPONSE');
          },
        }).publish({
          seriesId: row.seriesId,
          playerId: row.playerId,
          writerGeneration: 1,
          commandIdempotencyKey: 'lost',
          event: 'h1_terminal_move',
        }),
      /LOST_RESPONSE/,
    );
    assert.equal((await counts(row.seriesId)).completion, 1);
    const replay = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'lost',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(replay.outcome, 'duplicate');
    assert.equal((await counts(row.seriesId)).scores, 6);
    assert.equal((await counts(row.seriesId)).categories, 4);
  });

  it('publishes inside the terminal H1 move transaction and rolls it back together', async () => {
    const uow = new PostgresTrustedUnitOfWork(pool);
    const open = await seed({ mode: 'h1_open' });
    uow.setSixGamePublisher(service());
    const applied = await uow.adjudicateAcceptedMove({
      seriesKey: open.seriesId,
      playerId: open.playerId,
      subgameOrdinal: 6,
      admissionId: open.h1AdmissionId,
      admissionSeq: 6,
      trustedReceivedAt: new Date(open.h1ReceivedAtMs),
      move: {
        offerIndex: 0,
        tap: [0, 0],
        expectedBoardRevision: 5,
        writerGeneration: 1,
      },
    });
    assert.equal(applied.decision, 'apply');
    if (applied.decision === 'apply') {
      assert.equal(applied.fence.status, 'COMPLETED');
      assert.equal(applied.fence.resultsPublished, true);
      assert.equal(applied.result.awaitAdvance, false);
    }
    const persisted = await pool.query(
      `SELECT score FROM tournament_verified_subgame_score
       WHERE series_id=$1 AND subgame_ordinal=6`,
      [open.seriesId],
    );
    assert.equal(Number(persisted.rows[0].score), 0);
    assert.notEqual(Number(persisted.rows[0].score), open.running);
    assert.equal((await counts(open.seriesId)).scores, 6);

    const again = await uow.adjudicateAcceptedMove({
      seriesKey: open.seriesId,
      playerId: open.playerId,
      subgameOrdinal: 6,
      admissionId: open.h1AdmissionId,
      admissionSeq: 6,
      trustedReceivedAt: new Date(open.h1ReceivedAtMs),
      move: {
        offerIndex: 0,
        tap: [0, 0],
        expectedBoardRevision: 5,
        writerGeneration: 1,
      },
    });
    assert.equal(again.decision, 'apply');
    if (again.decision === 'apply') assert.equal(again.duplicateReplay, true);
    assert.equal((await counts(open.seriesId)).completion, 1);

    const crashed = await seed({ mode: 'h1_open' });
    uow.setSixGamePublisher(
      service({
        inject: (point) => {
          if (point === 'after_completion') throw new Error('FAULT:move-tx');
        },
      }),
    );
    await assert.rejects(
      () =>
        uow.adjudicateAcceptedMove({
          seriesKey: crashed.seriesId,
          playerId: crashed.playerId,
          subgameOrdinal: 6,
          admissionId: crashed.h1AdmissionId,
          admissionSeq: 6,
          trustedReceivedAt: new Date(crashed.h1ReceivedAtMs),
          move: {
            offerIndex: 0,
            tap: [0, 0],
            expectedBoardRevision: 5,
            writerGeneration: 1,
          },
        }),
      /FAULT:move-tx/,
    );
    assert.equal((await counts(crashed.seriesId)).completion, 0);
    const ledger = await pool.query(
      `SELECT count(*)::int AS n FROM accepted_move_ledger
       WHERE series_key=$1 AND subgame_ordinal=6`,
      [crashed.seriesId],
    );
    assert.equal(ledger.rows[0].n, 0);
    const pending = await pool.query(
      `SELECT outcome FROM command_admission_journal WHERE admission_id=$1`,
      [crashed.h1AdmissionId],
    );
    assert.equal(pending.rows[0].outcome, 'pending');
    uow.setSixGamePublisher(service());
    const recovered = await uow.adjudicateAcceptedMove({
      seriesKey: crashed.seriesId,
      playerId: crashed.playerId,
      subgameOrdinal: 6,
      admissionId: crashed.h1AdmissionId,
      admissionSeq: 6,
      trustedReceivedAt: new Date(crashed.h1ReceivedAtMs),
      move: {
        offerIndex: 0,
        tap: [0, 0],
        expectedBoardRevision: 5,
        writerGeneration: 1,
      },
    });
    assert.equal(recovered.decision, 'apply');
    assert.equal((await counts(crashed.seriesId)).categories, 4);
  });

  it('rejects ordinal-6 advance without a publication-less COMPLETED fence', async () => {
    const row = await seed();
    const { gameplay, hints } = advanceHarness({ ...row, ordinal: 6 });
    const forged = await gameplay.handleClientCommand(
      {
        commandType: 'advance',
        idempotencyKey: 'forged-ordinal',
        completesSeries: true,
        subgameOrdinal: 6,
      },
      hints,
    );
    assert.equal(forged.decision, 'reject');
    if (forged.decision === 'reject') {
      assert.equal(forged.reason, 'FORBIDDEN_AUTHORITY_FIELD');
    }
    const before = await pool.query(
      `SELECT count(*)::int AS n FROM command_admission_journal
       WHERE series_key=$1 AND command_type='advance'`,
      [row.seriesId],
    );
    assert.equal(before.rows[0].n, 0);

    const adv = await gameplay.handleClientCommand(
      { commandType: 'advance', idempotencyKey: 'h1-advance' },
      hints,
    );
    assert.equal(adv.decision, 'reject');
    if (adv.decision === 'reject') assert.equal(adv.reason, 'NO_NEXT_ORDINAL');
    const again = await gameplay.handleClientCommand(
      { commandType: 'advance', idempotencyKey: 'h1-advance' },
      hints,
    );
    assert.equal(again.decision, 'reject');
    if (again.decision === 'reject') {
      assert.equal(again.reason, 'NO_NEXT_ORDINAL');
      assert.equal(again.admissionResult?.decision, 'reject');
    }
    const other = await gameplay.handleClientCommand(
      { commandType: 'advance', idempotencyKey: 'h1-advance-other' },
      hints,
    );
    assert.equal(other.decision, 'reject');
    if (other.decision === 'reject') assert.equal(other.reason, 'NO_NEXT_ORDINAL');

    const fence = await pool.query(
      `SELECT status, results_published, writer_generation
       FROM series_fence_state WHERE series_key=$1`,
      [row.seriesId],
    );
    assert.equal(fence.rows[0].status, 'AWAIT_ADVANCE');
    assert.equal(fence.rows[0].results_published, false);
    assert.equal(Number(fence.rows[0].writer_generation), 1);
    assert.deepEqual(await counts(row.seriesId), {
      completion: 0,
      scores: 0,
      categories: 0,
      badge: 0,
      provenance: 0,
    });
    const published = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: 1,
        commandIdempotencyKey: 'after-rejected-advance',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(published.outcome, 'published');
    assert.equal((await counts(row.seriesId)).categories, 4);
  });

  it('rejects a stale writer on ordinal-6 advance without fence or publication writes', async () => {
    const row = await seed();
    await pool.query(
      `UPDATE series_fence_state SET writer_generation=2 WHERE series_key=$1`,
      [row.seriesId],
    );
    const { gameplay, hints } = advanceHarness({ ...row, writerGeneration: 1, ordinal: 6 });
    const adv = await gameplay.handleClientCommand(
      { commandType: 'advance', idempotencyKey: 'stale-h1-advance' },
      hints,
    );
    assert.equal(adv.decision, 'reject');
    if (adv.decision === 'reject') assert.equal(adv.reason, 'STALE_WRITER');
    const fence = await pool.query(
      `SELECT status, results_published, writer_generation, last_applied_admission_id
       FROM series_fence_state WHERE series_key=$1`,
      [row.seriesId],
    );
    assert.equal(fence.rows[0].status, 'AWAIT_ADVANCE');
    assert.equal(fence.rows[0].results_published, false);
    assert.equal(Number(fence.rows[0].writer_generation), 2);
    assert.equal((await counts(row.seriesId)).completion, 0);
  });

  it('serializes a terminal H1 move against a concurrent ordinal-6 advance', async () => {
    const open = await seed({ mode: 'h1_open' });
    const { gameplay, uow, hints } = advanceHarness({ ...open, ordinal: 6 });
    uow.setSixGamePublisher(service());
    const [moved, advanced] = await Promise.all([
      uow.adjudicateAcceptedMove({
        seriesKey: open.seriesId,
        playerId: open.playerId,
        subgameOrdinal: 6,
        admissionId: open.h1AdmissionId,
        admissionSeq: 6,
        trustedReceivedAt: new Date(open.h1ReceivedAtMs),
        move: {
          offerIndex: 0,
          tap: [0, 0],
          expectedBoardRevision: 5,
          writerGeneration: 1,
        },
      }),
      gameplay.handleClientCommand(
        { commandType: 'advance', idempotencyKey: 'concurrent-h1-advance' },
        hints,
      ),
    ]);
    assert.equal(moved.decision, 'apply');
    if (moved.decision === 'apply') {
      assert.equal(moved.fence.status, 'COMPLETED');
      assert.equal(moved.fence.resultsPublished, true);
    }
    assert.equal(advanced.decision, 'reject');
    if (advanced.decision === 'reject') {
      assert.ok(
        advanced.reason === 'NO_NEXT_ORDINAL' || advanced.reason === 'SERIES_TERMINAL',
        advanced.reason,
      );
    }
    assert.equal((await counts(open.seriesId)).completion, 1);
    assert.equal((await counts(open.seriesId)).scores, 6);
    assert.equal((await counts(open.seriesId)).categories, 4);
    const fence = await pool.query(
      `SELECT status, results_published FROM series_fence_state WHERE series_key=$1`,
      [open.seriesId],
    );
    assert.equal(fence.rows[0].status, 'COMPLETED');
    assert.equal(fence.rows[0].results_published, true);
  });

  it('rolls back an uncommitted COMPLETED fence and a failed next-ordinal advance', async () => {
    const held = await seed();
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await lockSeriesForTransaction(holder, held.seriesId);
      await holder.query(
        `UPDATE series_fence_state
         SET status='COMPLETED', results_published=FALSE
         WHERE series_key=$1`,
        [held.seriesId],
      );
      const visible = await pool.query(
        `SELECT status FROM series_fence_state WHERE series_key=$1`,
        [held.seriesId],
      );
      assert.equal(visible.rows[0].status, 'AWAIT_ADVANCE');
      await holder.query('ROLLBACK');
    } finally {
      holder.release();
    }
    const after = await pool.query(
      `SELECT status, results_published FROM series_fence_state WHERE series_key=$1`,
      [held.seriesId],
    );
    assert.equal(after.rows[0].status, 'AWAIT_ADVANCE');
    assert.equal(after.rows[0].results_published, false);
    assert.equal((await counts(held.seriesId)).categories, 0);

    const broken = await seed({ mode: 'five', fenceStatus: 'AWAIT_ADVANCE' });
    await pool.query(
      `DELETE FROM trusted_challenge_binding
       WHERE series_key=$1 AND subgame_ordinal=6`,
      [broken.seriesId],
    );
    const { gameplay, hints } = advanceHarness({ ...broken, ordinal: 5 });
    const failed = await gameplay.handleClientCommand(
      { commandType: 'advance', idempotencyKey: 'advance-missing-next' },
      hints,
    );
    assert.equal(failed.decision, 'unavailable');
    const fence = await pool.query(
      `SELECT status, results_published, last_applied_admission_id
       FROM series_fence_state WHERE series_key=$1`,
      [broken.seriesId],
    );
    assert.equal(fence.rows[0].status, 'AWAIT_ADVANCE');
    assert.equal(fence.rows[0].results_published, false);
    assert.equal(fence.rows[0].last_applied_admission_id, null);
    const snap = await pool.query(
      `SELECT count(*)::int AS n FROM authoritative_game_snapshot
       WHERE series_key=$1 AND subgame_ordinal=6`,
      [broken.seriesId],
    );
    assert.equal(snap.rows[0].n, 0);
    assert.equal((await counts(broken.seriesId)).completion, 0);
  });

  it('still publishes a verified terminal H1 through the F2-B transaction', async () => {
    const row = await seed();
    const result = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: row.writerGeneration,
        commandIdempotencyKey: 'phase-a-isolation-h1',
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(result.outcome, 'published');
    assert.equal(result.revision, 1);
    assert.equal((await counts(row.seriesId)).completion, 1);
    assert.equal((await counts(row.seriesId)).scores, 6);
    assert.equal((await counts(row.seriesId)).categories, 4);
    assert.equal((await counts(row.seriesId)).provenance, 1);
    const fence = await pool.query(
      `SELECT status, results_published FROM series_fence_state WHERE series_key=$1`,
      [row.seriesId],
    );
    assert.equal(fence.rows[0].status, 'COMPLETED');
    assert.equal(fence.rows[0].results_published, true);
  });

  it('rolls back a rejected H1 publication and retries the same pending command', async () => {
    const uow = new PostgresTrustedUnitOfWork(pool);
    const injected = await seed({ mode: 'h1_open' });
    uow.setSixGamePublisher({
      async publishOnOpenTransaction() {
        return { outcome: 'rejected', reason: 'REPLAY_MISMATCH' };
      },
    });
    await assert.rejects(() => uow.adjudicateAcceptedMove(h1Move(injected)), /F2B_PUBLICATION_REJECTED:REPLAY_MISMATCH/);
    await assertH1StayedPending(injected.seriesId, injected.h1AdmissionId);
    uow.setSixGamePublisher(service());
    const recovered = await uow.adjudicateAcceptedMove(h1Move(injected));
    assert.equal(recovered.decision, 'apply');
    if (recovered.decision === 'apply') {
      assert.equal(recovered.fence.status, 'COMPLETED');
      assert.equal(recovered.fence.resultsPublished, true);
    }
    assert.equal((await counts(injected.seriesId)).categories, 4);
    const applied = await pool.query(
      `SELECT outcome FROM command_admission_journal WHERE admission_id=$1`,
      [injected.h1AdmissionId],
    );
    assert.equal(applied.rows[0].outcome, 'applied');

    const unpinned = await seed({ mode: 'h1_open' });
    const wrongRegistry = new PinnedManifestRegistry([zeroManifest], zeroManifest.digest);
    uow.setSixGamePublisher(
      new F2BPublicationService(pool, { provenanceKey: KEY, manifests: wrongRegistry }),
    );
    await assert.rejects(
      () => uow.adjudicateAcceptedMove(h1Move(unpinned)),
      /F2B_PUBLICATION_REJECTED:MANIFEST_UNPINNED/,
    );
    await assertH1StayedPending(unpinned.seriesId, unpinned.h1AdmissionId);

    const mismatched = await seed({ mode: 'h1_open' });
    const original = await pool.query(
      `SELECT state_hash FROM authoritative_game_snapshot
       WHERE series_key=$1 AND subgame_ordinal=1`,
      [mismatched.seriesId],
    );
    await pool.query(
      `UPDATE authoritative_game_snapshot SET state_hash=$2
       WHERE series_key=$1 AND subgame_ordinal=1`,
      [mismatched.seriesId, 'ab'.repeat(32)],
    );
    uow.setSixGamePublisher(service());
    await assert.rejects(
      () => uow.adjudicateAcceptedMove(h1Move(mismatched)),
      /F2B_PUBLICATION_REJECTED:REPLAY_MISMATCH/,
    );
    await assertH1StayedPending(mismatched.seriesId, mismatched.h1AdmissionId);
    await pool.query(
      `UPDATE authoritative_game_snapshot SET state_hash=$2
       WHERE series_key=$1 AND subgame_ordinal=1`,
      [mismatched.seriesId, original.rows[0].state_hash],
    );
    const fixed = await uow.adjudicateAcceptedMove(h1Move(mismatched));
    assert.equal(fixed.decision, 'apply');
    assert.equal((await counts(mismatched.seriesId)).provenance, 1);
    const sealed = await evaluateLeaderboardReadEligibility(pool, mismatched.seriesId, {
      provenanceKey: KEY,
    });
    assert.equal(sealed.authorized, true);
  });

  it('does not rank-complete a terminal H1 when publication is not attached', async () => {
    const uow = new PostgresTrustedUnitOfWork(pool);
    uow.setSixGamePublisher(null);
    const open = await seed({ mode: 'h1_open' });
    const applied = await uow.adjudicateAcceptedMove(h1Move(open));
    assert.equal(applied.decision, 'apply');
    if (applied.decision === 'apply') {
      assert.equal(applied.fence.status, 'AWAIT_ADVANCE');
      assert.equal(applied.fence.resultsPublished, false);
      assert.equal(applied.result.awaitAdvance, true);
    }
    assert.equal((await counts(open.seriesId)).completion, 0);
    const fence = await pool.query(
      `SELECT status, results_published FROM series_fence_state WHERE series_key=$1`,
      [open.seriesId],
    );
    assert.equal(fence.rows[0].status, 'AWAIT_ADVANCE');
    assert.equal(fence.rows[0].results_published, false);
    assert.notEqual(fence.rows[0].status, 'COMPLETED');
  });
});

describe('PZD-63 XP on trusted F2-B publication', () => {
  const progressionRoot = join(__dirname, '../../..');

  async function ensureProgressionSchema(): Promise<void> {
    const db = await pool.query<{ current_database: string }>('SELECT current_database()');
    const dbName = db.rows[0]!.current_database;
    const escaped = dbName.replace(/'/g, "''");
    const sql = readFileSync(
      join(progressionRoot, 'migrations/staging/0014_player_progression.sql'),
      'utf8',
    ).replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${escaped}'`);
    const ddlOnly = sql.replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
    await pool.query(ddlOnly);
  }

  async function outboxCount(seriesId: string): Promise<number> {
    const r = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM player_progression_live_recovery WHERE series_id=$1::uuid`,
      [seriesId],
    );
    return Number(r.rows[0]?.n ?? 0);
  }

  async function xpOf(playerId: string): Promise<number> {
    const r = await pool.query<{ xp: string }>(
      `SELECT xp::text FROM player_progression WHERE player_id=$1`,
      [playerId],
    );
    return Number(r.rows[0]?.xp ?? 0);
  }

  async function liveEnvForSeries(seriesId: string): Promise<NodeJS.ProcessEnv> {
    const completed = await pool.query<{ completed_at_ms: string | number }>(
      `SELECT completed_at_ms FROM tournament_daily_series_completion WHERE series_id=$1::uuid`,
      [seriesId],
    );
    const completedAtMs = Number(completed.rows[0]?.completed_at_ms);
    assert.ok(Number.isSafeInteger(completedAtMs) && completedAtMs > 0);
    // Fence at this completion only — never LIVE_SINCE=0 (that sweeps sibling F2 fixtures).
    return {
      ...process.env,
      PZD_PLAYER_PROGRESSION_ENABLED: 'true',
      PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: String(completedAtMs),
    };
  }

  it('commits publication-linked outbox in TX; post-commit crash recovers exactly-once +100', async () => {
    const { progressionAwardWireForOfficialSeries } = await import(
      '../../../src/tournament/progression/progression-awards.mts'
    );
    const { runOfficialSeriesLiveRecoveryBatch } = await import(
      '../../../src/tournament/progression/progression-live-recovery.mts'
    );
    await ensureProgressionSchema();
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';

    const row = await seed({ completesSeries: true });
    let outboxInTx = false;
    // suppressPostCommitXp models process crash after COMMIT before award.
    // Outbox must already be durable from the publication TX (no manual insert).
    const published = publishedScores(
      await service({
        suppressPostCommitXp: true,
        observe: async (point, client) => {
          if (point !== 'before_commit') return;
          const r = await client.query(
            `SELECT 1 FROM player_progression_live_recovery WHERE series_id=$1::uuid`,
            [row.seriesId],
          );
          outboxInTx = (r.rowCount ?? 0) === 1;
        },
      }).publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: row.writerGeneration,
        commandIdempotencyKey: `cmd-xp-crash-${row.seriesId}`,
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(published.outcome, 'published');
    assert.equal(outboxInTx, true);
    assert.equal(await outboxCount(row.seriesId), 1);
    assert.equal(await xpOf(row.playerId), 0);

    const envOn = await liveEnvForSeries(row.seriesId);
    process.env.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS = envOn.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS;

    // Runtime restart → automatic recovery drain (outbox already durable; no manual insert).
    const recovered = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: KEY,
      env: envOn,
    });
    assert.ok(recovered.granted >= 1, JSON.stringify(recovered));
    assert.equal(await xpOf(row.playerId), 100);
    assert.equal(await outboxCount(row.seriesId), 0);

    const again = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: KEY,
      env: envOn,
    });
    assert.equal(again.granted, 0);
    assert.equal(await xpOf(row.playerId), 100);

    const receipt = await progressionAwardWireForOfficialSeries(
      pool,
      row.playerId,
      row.seriesId,
      envOn,
    );
    assert.equal(receipt?.xpDelta, 100);
    assert.equal(receipt?.awardedTotalXP, 100);
  });

  it('recovers when in-TX outbox enqueue fails via activation-fenced reconcile', async () => {
    const { runOfficialSeriesLiveRecoveryBatch } = await import(
      '../../../src/tournament/progression/progression-live-recovery.mts'
    );
    await ensureProgressionSchema();
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';

    // Force outbox insert failure inside publication TX (savepoint) by renaming table.
    await pool.query(
      `ALTER TABLE player_progression_live_recovery RENAME TO player_progression_live_recovery_hidden`,
    );
    const row = await seed({ completesSeries: true });
    const published = publishedScores(
      await service({
        // Also skip post-commit award so only fenced recovery can grant.
        suppressPostCommitXp: true,
      }).publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: row.writerGeneration,
        commandIdempotencyKey: `cmd-xp-enqfail-${row.seriesId}`,
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(published.outcome, 'published');
    assert.equal((await counts(row.seriesId)).completion, 1);
    assert.equal(await xpOf(row.playerId), 0);
    await pool.query(
      `ALTER TABLE player_progression_live_recovery_hidden RENAME TO player_progression_live_recovery`,
    );

    // Fence at this series' completed_at_ms so sibling F2 fixtures are not swept.
    const envOn = await liveEnvForSeries(row.seriesId);
    process.env.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS = envOn.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS;

    // Activation-fenced reconcile enqueues + drains in one batch (no manual queue insert).
    const recovered = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: KEY,
      env: envOn,
    });
    assert.ok(recovered.enqueuedFromFence >= 1, JSON.stringify(recovered));
    assert.ok(recovered.granted + recovered.duplicates >= 1, JSON.stringify(recovered));
    assert.equal(await xpOf(row.playerId), 100);
    assert.equal(await outboxCount(row.seriesId), 0);

    const again = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: KEY,
      env: envOn,
    });
    assert.equal(again.granted, 0);
    assert.equal(await xpOf(row.playerId), 100);
  });

  it('flag OFF completion then flag ON does not auto-grant historical XP', async () => {
    const { runOfficialSeriesLiveRecoveryBatch } = await import(
      '../../../src/tournament/progression/progression-live-recovery.mts'
    );
    await ensureProgressionSchema();
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'false';
    delete process.env.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS;

    const row = await seed({ completesSeries: true });
    const published = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: row.writerGeneration,
        commandIdempotencyKey: `cmd-xp-flagoff-${row.seriesId}`,
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(published.outcome, 'published');
    assert.equal(await outboxCount(row.seriesId), 0);
    assert.equal(await xpOf(row.playerId), 0);

    // Activate later with LIVE_SINCE after this completion → no unauthorized historical grant.
    const envOn = {
      ...process.env,
      PZD_PLAYER_PROGRESSION_ENABLED: 'true',
      PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: String(Date.now() + 60_000),
    };
    const recovered = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: KEY,
      env: envOn,
    });
    assert.equal(recovered.granted, 0);
    assert.equal(recovered.enqueuedFromFence, 0);
    assert.equal(await xpOf(row.playerId), 0);
  });

  it('preserves already-queued outbox across OFF→ON with advanced LIVE_SINCE', async () => {
    const { runOfficialSeriesLiveRecoveryBatch } = await import(
      '../../../src/tournament/progression/progression-live-recovery.mts'
    );
    await ensureProgressionSchema();
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';

    const row = await seed({ completesSeries: true });
    const published = publishedScores(
      await service({
        suppressPostCommitXp: true,
      }).publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: row.writerGeneration,
        commandIdempotencyKey: `cmd-xp-pending-${row.seriesId}`,
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(published.outcome, 'published');
    assert.equal(await outboxCount(row.seriesId), 1);
    assert.equal(await xpOf(row.playerId), 0);

    // Disable runtime (outbox must remain).
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'false';
    assert.equal(await outboxCount(row.seriesId), 1);

    // Re-enable with LIVE_SINCE after this completion: sweep must not grant
    // OFF-window history, but the already-qualified pending outbox must drain.
    const envOn = {
      ...process.env,
      PZD_PLAYER_PROGRESSION_ENABLED: 'true',
      PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS: String(Date.now() + 60_000),
    };
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    process.env.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS = envOn.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS;

    const recovered = await runOfficialSeriesLiveRecoveryBatch(pool, {
      provenanceKey: KEY,
      env: envOn,
    });
    assert.equal(recovered.enqueuedFromFence, 0);
    assert.ok(recovered.granted >= 1, JSON.stringify(recovered));
    assert.equal(await xpOf(row.playerId), 100);
    assert.equal(await outboxCount(row.seriesId), 0);
  });

  it('does not fail F2-B publication when XP path errors', async () => {
    await ensureProgressionSchema();
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    await pool.query('DROP TABLE IF EXISTS public.player_progression_award CASCADE');
    const row = await seed({ completesSeries: true });
    const published = publishedScores(
      await service().publish({
        seriesId: row.seriesId,
        playerId: row.playerId,
        writerGeneration: row.writerGeneration,
        commandIdempotencyKey: `cmd-xp-failsoft-${row.seriesId}`,
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(published.outcome, 'published');
    assert.equal((await counts(row.seriesId)).completion, 1);
    await ensureProgressionSchema();
  });

  it('PZD-64: trusted publish +100 once for mixed and zero scores; replay immutable', async () => {
    const { progressionAwardWireForOfficialSeries } = await import(
      '../../../src/tournament/progression/progression-awards.mts'
    );
    await ensureProgressionSchema();
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    delete process.env.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS;

    // Real trusted F2-B path (no alreadyTrustedPublication bypass).
    // LIVE_SINCE is set after publish (completion row exists then) for receipt reads only;
    // post-commit award itself is gated by the feature flag, not LIVE_SINCE.
    const mixed = await seed({ completesSeries: true });
    const mixedPublished = publishedScores(
      await service().publish({
        seriesId: mixed.seriesId,
        playerId: mixed.playerId,
        writerGeneration: mixed.writerGeneration,
        commandIdempotencyKey: `cmd-pzd64-mixed-${mixed.seriesId}`,
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(mixedPublished.outcome, 'published');
    assert.ok(mixedPublished.all > 0, 'mixed fixture must produce nonzero all-score');
    assert.equal(await xpOf(mixed.playerId), 100);
    const mixedScores = (
      await pool.query<{ score: string }>(
        `SELECT score::text FROM tournament_verified_subgame_score
         WHERE series_id=$1 ORDER BY subgame_ordinal`,
        [mixed.seriesId],
      )
    ).rows.map((r) => Number(r.score));
    assert.equal(mixedScores.length, 6);
    assert.ok(mixedScores.some((s) => s > 0), 'mixed scores must vary / be nonzero');

    const mixedLive = await liveEnvForSeries(mixed.seriesId);
    process.env.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS =
      mixedLive.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS;
    const receipt1 = await progressionAwardWireForOfficialSeries(
      pool,
      mixed.playerId,
      mixed.seriesId,
      mixedLive,
    );
    assert.equal(receipt1?.xpDelta, 100);
    assert.equal(receipt1?.awardedTotalXP, 100);
    assert.ok((receipt1?.revision ?? 0) >= 1);
    const revision1 = receipt1!.revision;

    // Replay publication — scores and XP must not mutate.
    const replay = await service().publish({
      seriesId: mixed.seriesId,
      playerId: mixed.playerId,
      writerGeneration: mixed.writerGeneration,
      commandIdempotencyKey: `cmd-pzd64-mixed-replay-${mixed.seriesId}`,
      event: 'h1_terminal_move',
    });
    assert.notEqual(replay.outcome, 'rejected');
    assert.equal(await xpOf(mixed.playerId), 100);
    const mixedScoresAfter = (
      await pool.query<{ score: string }>(
        `SELECT score::text FROM tournament_verified_subgame_score
         WHERE series_id=$1 ORDER BY subgame_ordinal`,
        [mixed.seriesId],
      )
    ).rows.map((r) => Number(r.score));
    assert.deepEqual(mixedScoresAfter, mixedScores);
    const receiptReplay = await progressionAwardWireForOfficialSeries(
      pool,
      mixed.playerId,
      mixed.seriesId,
      mixedLive,
    );
    assert.equal(receiptReplay?.revision, revision1);
    assert.equal(receiptReplay?.awardedTotalXP, 100);
    assert.equal(receiptReplay?.xpDelta, 100);

    // Zero-scoring eligible series still awards exactly +100 (score-independent).
    const zero = await seed({ completesSeries: true, manifest: zeroManifest });
    const zeroPublished = publishedScores(
      await service().publish({
        seriesId: zero.seriesId,
        playerId: zero.playerId,
        writerGeneration: zero.writerGeneration,
        commandIdempotencyKey: `cmd-pzd64-zero-${zero.seriesId}`,
        event: 'h1_terminal_move',
      }),
    );
    assert.equal(zeroPublished.outcome, 'published');
    assert.equal(zeroPublished.all, 0);
    assert.equal(await xpOf(zero.playerId), 100);
    const zeroLive = await liveEnvForSeries(zero.seriesId);
    const zeroReceipt = await progressionAwardWireForOfficialSeries(
      pool,
      zero.playerId,
      zero.seriesId,
      zeroLive,
    );
    assert.equal(zeroReceipt?.xpDelta, 100);
    assert.equal(zeroReceipt?.awardedTotalXP, 100);
  });
});

type DfdStep = {
  move: { offerIndex: 0 | 1 | 2; tap: { row: number; column: number } };
  scoreDelta: number;
  beforeHash: string;
  afterHash: string;
};

/** Deterministic full play-through of a Dynamic Fun subgame to its terminal state. */
function playDynamicFunToEnd(initialRaw: unknown, salt: number) {
  let state: RankedRuntime = parseRankedInitial(DYNAMIC_FUN_RANKED_RULES, initialRaw);
  const steps: DfdStep[] = [];
  let i = 0;
  while (state.board.status === 'in_progress') {
    const b = state.board;
    const legal: DfdStep['move'][] = [];
    for (let o = 0; o < 3; o++) {
      if (b.offers[o]!.kind !== 'piece') continue;
      for (let r = 0; r < b.boardSize; r++) {
        for (let c = 0; c < b.boardSize; c++) {
          if (b.cells[r]![c] !== null || b.blocked.some((x) => x.row === r && x.column === c)) continue;
          legal.push({ offerIndex: o as 0 | 1 | 2, tap: { row: r, column: c } });
        }
      }
    }
    const move = legal[(i * 7 + salt) % legal.length]!;
    const before = rankedHash(state);
    const r = applyRankedMove(state, move);
    if (r.kind !== 'applied') throw new Error('generated move must apply');
    steps.push({ move, scoreDelta: r.applied.scoreDelta, beforeHash: before, afterHash: rankedHash(r.next) });
    state = r.next;
    i += 1;
  }
  return { steps, final: state };
}

async function seedDynamicFun(mutate?: { mixedRulesOrdinal?: number }) {
  const seriesId = randomUUID();
  const playerId = randomUUID();
  const startedAtMs = Date.parse('2026-12-14T12:00:00.000Z');
  await pool.query(
    `INSERT INTO tournament_daily_claim
       (series_id, player_id, original_utc_date, started_at_ms, manifest_digest, status)
     VALUES ($1,$2,'2026-12-14'::date,$3,$4,'ACTIVE')`,
    [seriesId, playerId, startedAtMs, dynamicFunManifest.digest],
  );
  let seq = 0;
  let running = 0;
  let lastAdmission = '';
  let lastReceived = startedAtMs;
  const played: { ordinal: number; score: number; moves: number }[] = [];
  for (let index = 0; index < 6; index += 1) {
    const ordinal = index + 1;
    const sub = dynamicFunManifest.subgames[index]!;
    const initial = parseRankedInitial(DYNAMIC_FUN_RANKED_RULES, sub.initialState);
    const rules = mutate?.mixedRulesOrdinal === ordinal ? 'core-001.v3' : DYNAMIC_FUN_RANKED_RULES;
    await pool.query(
      `INSERT INTO trusted_challenge_binding (
         series_key, player_id, subgame_ordinal, challenge_id, rules_version,
         generator_version, content_version, initial_state_digest, initial_state_json,
         assigned_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
      [
        seriesId, playerId, ordinal, sub.challengeId, rules, sub.generatorVersion,
        sub.contentVersion, rankedHash(initial), JSON.stringify(rankedToJson(initial)), startedAtMs,
      ],
    );
    const game = playDynamicFunToEnd(sub.initialState, ordinal);
    let ordinalScore = 0;
    for (let m = 0; m < game.steps.length; m += 1) {
      const step = game.steps[m]!;
      seq += 1;
      running += step.scoreDelta;
      ordinalScore += step.scoreDelta;
      const admissionId = randomUUID();
      const receivedMs = startedAtMs + seq * 1000;
      const terminal = m === game.steps.length - 1;
      await pool.query(
        `INSERT INTO accepted_move_ledger (
           series_key, player_id, subgame_ordinal, challenge_id, admission_id, admission_seq,
           board_revision_after, move_json, score_delta, score_after, state_hash_before,
           state_hash_after, rules_version, trusted_received_at_ms, terminal_after, terminal_reason
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          seriesId, playerId, ordinal, sub.challengeId, admissionId, seq, seq,
          JSON.stringify(step.move), step.scoreDelta, running, step.beforeHash, step.afterHash,
          rules, receivedMs, terminal, terminal ? game.final.board.terminalReason : null,
        ],
      );
      await pool.query(
        `INSERT INTO command_admission_journal (
           admission_id, series_key, player_id, command_type, idempotency_key, payload_hash,
           trusted_received_at_ms, db_trusted_received_at_ms, admission_seq, outcome,
           expected_board_revision, writer_generation, score_delta, completes_series
         ) VALUES ($1,$2,$3,'move',$4,$5,$6,$7,$8,'applied',$9,1,NULL,FALSE)`,
        [
          admissionId, seriesId, playerId, `dfd-move-${seq}`,
          createHash('sha256').update(admissionId).digest('hex'), receivedMs, receivedMs, seq, seq - 1,
        ],
      );
      lastAdmission = admissionId;
      lastReceived = receivedMs;
    }
    await pool.query(
      `INSERT INTO authoritative_game_snapshot (
         series_key, player_id, subgame_ordinal, challenge_id, board_revision, move_cursor,
         state_hash, score, status, terminal_reason, state_json, ledger_admission_seq,
         writer_generation, produced_by_admission_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ended',$9,$10::jsonb,$11,1,$12)`,
      [
        seriesId, playerId, ordinal, sub.challengeId, seq, game.steps.length,
        rankedHash(game.final), running, game.final.board.terminalReason,
        JSON.stringify(rankedToJson(game.final)), seq, lastAdmission,
      ],
    );
    played.push({ ordinal, score: ordinalScore, moves: game.steps.length });
  }
  await pool.query(
    `INSERT INTO series_fence_state (
       series_key, board_revision, writer_generation, status, idle_deadline_at_ms,
       hard_cutoff_at_ms, score, results_published, last_applied_admission_id,
       thinking_extension_consumed
     ) VALUES ($1,$2,1,'AWAIT_ADVANCE',$3,$4,$5,FALSE,$6,FALSE)`,
    [seriesId, seq, lastReceived + 300_000, Date.parse('2099-01-01T00:00:00.000Z'), running, lastAdmission],
  );
  await pool.query(
    `INSERT INTO tournament_series_writer
       (series_key, player_id, session_id, device_id, writer_generation, updated_at_ms)
     VALUES ($1,$2,$3,$4,1,$5)`,
    [seriesId, playerId, randomUUID(), randomUUID(), startedAtMs],
  );
  return { seriesId, playerId, played, running };
}

describe('PZD-64 1C Dynamic Fun publication (full replay, score epoch)', () => {
  it('publishes a real multi-move Dynamic Fun series after full authoritative replay', async () => {
    const row = await seedDynamicFun();
    assert.equal(row.played.reduce((n, g) => n + g.moves, 0) > 6, true);
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'dfd-publish',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'published', JSON.stringify(result));
    if (result.outcome !== 'published') return;
    assert.deepEqual(
      result.subgameScores.map((g) => g.score),
      row.played.map((g) => g.score),
    );
    const pb = await pool.query(
      `SELECT DISTINCT rules_version FROM player_personal_best WHERE player_id=$1`,
      [row.playerId],
    ).catch(() => ({ rows: [] as { rules_version: string }[] }));
    for (const r of pb.rows) assert.equal(r.rules_version, DYNAMIC_FUN_RANKED_RULES);
  });

  it('rejects a series that mixes rulesets (rules never switch mid-series)', async () => {
    const row = await seedDynamicFun({ mixedRulesOrdinal: 4 });
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'dfd-mixed',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    assert.equal((await counts(row.seriesId)).completion, 0);
  });

  it('rejects a forged adaptive supply in the terminal envelope', async () => {
    const row = await seedDynamicFun();
    await pool.query(
      `UPDATE authoritative_game_snapshot
         SET state_json = jsonb_set(state_json, '{supply,recentShapes}', '[]'::jsonb)
       WHERE series_key=$1 AND subgame_ordinal=6`,
      [row.seriesId],
    );
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'dfd-forged',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    if (result.outcome === 'rejected') assert.equal(result.reason, 'REPLAY_MISMATCH');
    assert.equal((await counts(row.seriesId)).scores, 0);
  });

  it('rejects a forged move score delta (server recomputes from replay)', async () => {
    const row = await seedDynamicFun();
    await pool.query(
      `UPDATE accepted_move_ledger SET score_delta = score_delta + 100, score_after = score_after + 100
       WHERE series_key=$1 AND subgame_ordinal=1
         AND admission_seq = (SELECT max(admission_seq) FROM accepted_move_ledger WHERE series_key=$1 AND subgame_ordinal=1)`,
      [row.seriesId],
    );
    const result = await service().publish({
      seriesId: row.seriesId,
      playerId: row.playerId,
      writerGeneration: 1,
      commandIdempotencyKey: 'dfd-score',
      event: 'h1_terminal_move',
    });
    assert.equal(result.outcome, 'rejected');
    assert.equal((await counts(row.seriesId)).completion, 0);
  });
});
