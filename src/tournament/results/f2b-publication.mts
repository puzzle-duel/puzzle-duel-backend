/**
 * PZD-41 Stage F2-B — atomic six-game publication.
 *
 * Authority:
 * - Only this service, running inside the series advisory transaction, may
 *   insert publication rows and the provenance seal.
 * - The seal is HMAC-SHA256 over the replay-derived proof, keyed by a server
 *   secret that is never taken from a request. A hex string, a table row, or
 *   a TypeScript object is not authorization by itself.
 * - Scores come from core-001.v3 replay of the accepted move ledger. The
 *   series fence score is a cumulative consistency check, not the six scores.
 * - Client score, completion flag, ordinal proof and client time are ignored.
 *
 * Completion event (Q13, Q07, TD-06, TD-12, T-02):
 * - The verified terminal H1 move is the publication event.
 * - Between-game Advance applies only when a next ordinal exists. Passing
 *   event `between_game_advance` is rejected and writes nothing.
 * - A nonterminal H1 move does not publish.
 * - Ordinal-6 Advance is rejected by the gameplay writer (`NO_NEXT_ORDINAL`)
 *   and cannot mark the fence COMPLETED. Publication still happens only on
 *   `h1_terminal_move` when H1 is replay-terminal and no completion row exists.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { CertificateKeyPolicy, type CertificateKeyConfig } from './certificate-key-policy.mts';
import { timeAsync } from '../../diagnostics/request-performance.mts';
import {
  DYNAMIC_FUN_RANKED_RULES,
  isCelestialRankedRules,
  isRankedRulesVersion,
  parseRankedInitial,
  parseRankedState,
  rankedHash,
  replayRanked,
  type RankedRulesVersion,
} from '../ruleset/ranked-ruleset.mts';
import { lockSeriesForTransaction, lockWeeklySettlement } from '../ingress/series-fence.mts';
import type { PinnedManifestRegistry } from '../claims/pinned-manifest-registry.mts';
import type { PinnedDailyManifest } from '../claims/pinned-manifest-registry.mts';
import { verifyCelestialProofEngine } from '../adjudication/celestial-plan-binding.mts';
import { loadCelestialEnginesForProof } from '../uat/celestial-manifest-store.mts';
import type { BoundCelestialRankedEngine } from '../../engine/dynamic-fun/celestial-ranked.mts';
import { findUtcDailyManifestByDigest } from '../uat/postgres-utc-daily-manifests.mts';
import { computeFourCategoryScores } from './four-category-scores.mts';
import {
  migrateF2APublicationSchema,
  evaluateStructuralReadiness,
  onTimeBadgeFromClaim,
  publicationIdempotencyKey,
  type LeaderboardReadEligibility,
} from './f2a-publication-schema.mts';
import {
  projectTournamentBoardPersonalBestIsolated,
  TOURNAMENT_GENERATOR_VERSION,
  TOURNAMENT_RULES_VERSION,
} from './player-personal-records.mts';
import { onTournamentSeriesCompleted } from '../badges/badge-evaluators.mts';
import { awardOfficialSeriesXp } from '../progression/progression-awards.mts';
import { enqueueOfficialSeriesLiveRecoveryInTx } from '../progression/progression-live-recovery.mts';
import { enqueueLeagueProjectionInTx } from '../league/league-store.mts';
import { assertCommittedEvidenceMatches, readCommittedVerificationEvidence } from '../verification/committed-evidence.mts';
import { markVerificationPublished, renewVerification, type VerificationLease } from '../verification/verification-queue.mts';
import { readOwnedVerificationProtocol } from '../verification/claim-verification-protocol.mts';
import { StagingVerificationWorkerAuthority } from '../verification/staging-verification-authority.mts';

export const F2B_PROVENANCE_KEY_MIN_LENGTH = 32;

export const F2B_REJECT_REASONS = [
  'CLIENT_AUTHORITY_FORBIDDEN',
  'COMPLETION_EVENT_BLOCKED',
  'INVALID_SERIES_ID',
  'INVALID_COMMAND_KEY',
  'NOT_OWNER',
  'WRITER_UNBOUND',
  'STALE_WRITER',
  'CLAIM_NOT_FOUND',
  'SERIES_FENCE_MISSING',
  'FORFEITED_SERIES',
  'MANIFEST_UNPINNED',
  'CHALLENGE_DIGEST_MISMATCH',
  'MISSING_OR_DUPLICATE_ORDINAL',
  'H1_NOT_TERMINAL',
  'REPLAY_MISMATCH',
  'LEDGER_SNAPSHOT_SCORE_MISMATCH',
  'ADMISSION_ORDER_INVALID',
  'JOURNAL_NOT_ACCEPTED',
  'PROGRESSION_INVALID',
  'FENCE_SCORE_MISMATCH',
  'PUBLICATION_CORRUPT',
  'PERIOD_CLOSED',
] as const;

export type F2BRejectReason = (typeof F2B_REJECT_REASONS)[number];

export const F2B_FAULT_POINTS = [
  'after_lock',
  'after_completion',
  'after_subgame_1',
  'after_subgame_2',
  'after_subgame_3',
  'after_subgame_4',
  'after_subgame_5',
  'after_subgame_6',
  'after_category_EASY',
  'after_category_MEDIUM',
  'after_category_HARD',
  'after_category_ALL',
  'after_badge',
  'after_provenance',
  'after_fence',
  'after_claim',
  'before_commit',
] as const;

export type F2BFaultPoint = (typeof F2B_FAULT_POINTS)[number];

export interface F2BHooks {
  inject?: (point: F2BFaultPoint) => Promise<void> | void;
  observe?: (point: F2BFaultPoint, client: pg.PoolClient) => Promise<void> | void;
  afterCommit?: () => Promise<void> | void;
  /**
   * Test/fault seam: skip post-commit XP award while leaving the in-TX outbox
   * durable — models process crash after COMMIT before award.
   */
  suppressPostCommitXp?: boolean;
}

export interface F2BPublishInput {
  readonly seriesId: string;
  readonly playerId: string;
  readonly writerGeneration: number;
  readonly commandIdempotencyKey: string;
  readonly event: 'h1_terminal_move' | 'between_game_advance';
}

export interface F2BPublishedBody {
  readonly seriesId: string;
  readonly playerId: string;
  readonly originalUtcDate: string;
  readonly revision: number;
  readonly completedAtMs: number;
  readonly commandIdempotencyKey: string;
  readonly h1AdmissionId: string;
  readonly subgameScores: readonly { readonly ordinal: number; readonly score: number }[];
  readonly easy: number;
  readonly medium: number;
  readonly hard: number;
  readonly all: number;
  readonly onTimeAwarded: boolean;
  readonly provenanceSeal: string;
  readonly fenceStatus: 'COMPLETED';
  readonly resultsPublished: true;
}

export type F2BPublishResult =
  | (F2BPublishedBody & { readonly outcome: 'published' | 'duplicate' })
  | { readonly outcome: 'rejected'; readonly reason: F2BRejectReason };

const FORBIDDEN_INPUT_KEYS = [
  'verified',
  'provenance',
  'provenanceSeal',
  'authorized',
  'score',
  'scores',
  'completesSeries',
  'completed',
  'onTimeAwarded',
  'clientTimestamp',
  'terminal',
] as const;

const ORDINAL_LABELS = ['E1', 'E2', 'E3', 'M1', 'M2', 'H1'] as const;

export const F2B_PUBLICATION_HARDENING_DDL = `
ALTER TABLE tournament_daily_series_completion
  ADD COLUMN IF NOT EXISTS source_command_idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS h1_admission_id UUID;

CREATE OR REPLACE FUNCTION tournament_f2b_reject_publication_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'F2B_PUBLICATION_IMMUTABLE'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'tournament_daily_series_completion',
    'tournament_verified_subgame_score',
    'tournament_daily_result_category',
    'tournament_on_time_badge',
    'tournament_f2b_trusted_provenance'
  ]
  LOOP
    IF to_regclass('public.' || tbl) IS NULL THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'trg_f2b_immutable_' || tbl
        AND tgrelid = tbl::regclass
        AND NOT tgisinternal
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION tournament_f2b_reject_publication_mutation()',
        'trg_f2b_immutable_' || tbl,
        tbl
      );
    END IF;
  END LOOP;
END $$;
`;

class PublicationRejection extends Error {
  readonly reason: F2BRejectReason;
  constructor(reason: F2BRejectReason) {
    super(reason);
    this.name = 'PublicationRejection';
    this.reason = reason;
  }
}

function fail(reason: F2BRejectReason): never {
  throw new PublicationRejection(reason);
}

interface SubgameProof {
  readonly ordinal: number;
  readonly challengeId: string;
  readonly initialStateDigest: string;
  readonly stateHash: string;
  readonly score: number;
  readonly ledgerAdmissionSeq: number;
  readonly admissionId: string;
  readonly rulesVersion: RankedRulesVersion;
  readonly generatorVersion: string;
}

interface SeriesProof {
  readonly seriesId: string;
  readonly playerId: string;
  readonly originalUtcDate: string;
  readonly claimStartedAtMs: number;
  readonly manifestDigest: string;
  readonly completedAtMs: number;
  readonly h1AdmissionId: string;
  readonly subgames: readonly SubgameProof[];
  readonly easy: number;
  readonly medium: number;
  readonly hard: number;
  readonly all: number;
  readonly onTimeAwarded: boolean;
}

type Db = {
  query: (
    text: string,
    params?: readonly unknown[],
  ) => Promise<{ rows: unknown[] }>;
};

function rowsOf(result: { rows: unknown[] }): Record<string, unknown>[] {
  return result.rows as Record<string, unknown>[];
}

function intOf(value: unknown, reason: F2BRejectReason): number {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(0)) fail(reason);
    return Number(value);
  }
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isSafeInteger(n)) fail(reason);
  return n;
}

function addExact(a: number, b: number): number {
  const total = a + b;
  if (!Number.isSafeInteger(total)) fail('REPLAY_MISMATCH');
  return total;
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('PUBLICATION_CORRUPT');
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
      .join(',')}}`;
  }
  fail('PUBLICATION_CORRUPT');
}

function sealProof(key: string, proof: SeriesProof, revision: number, commandKey: string): string {
  const material = canonicalJson({
    v: 1,
    seriesId: proof.seriesId,
    playerId: proof.playerId,
    originalUtcDate: proof.originalUtcDate,
    claimStartedAtMs: proof.claimStartedAtMs,
    manifestDigest: proof.manifestDigest,
    revision,
    completedAtMs: proof.completedAtMs,
    commandIdempotencyKey: commandKey,
    h1AdmissionId: proof.h1AdmissionId,
    subgames: proof.subgames.map((game) => ({
      ordinal: game.ordinal,
      challengeId: game.challengeId,
      initialStateDigest: game.initialStateDigest,
      stateHash: game.stateHash,
      score: game.score,
      ledgerAdmissionSeq: game.ledgerAdmissionSeq,
      admissionId: game.admissionId,
    })),
    categories: {
      ALL: proof.all,
      EASY: proof.easy,
      HARD: proof.hard,
      MEDIUM: proof.medium,
    },
    onTimeAwarded: proof.onTimeAwarded,
  });
  return createHmac('sha256', key).update(material, 'utf8').digest('hex');
}

function sealsEqual(left: string, right: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function assertNoClientAuthority(input: object): void {
  for (const key of FORBIDDEN_INPUT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      throw new Error('CLIENT_AUTHORITY_FORBIDDEN');
    }
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  );
}

async function loadProof(
  db: Db,
  seriesId: string,
  manifests: PinnedManifestRegistry | null,
  expectations?: { readonly playerId: string; readonly writerGeneration: number },
  enableUtcDailyManifests = false,
): Promise<SeriesProof> {
  const claimRes = await db.query(
    `SELECT player_id,
            to_char(original_utc_date, 'YYYY-MM-DD') AS original_utc_date,
            started_at_ms, manifest_digest, status
     FROM tournament_daily_claim
     WHERE series_id = $1`,
    [seriesId],
  );
  const claimRows = rowsOf(claimRes);
  if (claimRows.length !== 1) fail('CLAIM_NOT_FOUND');
  const claim = claimRows[0]!;
  const playerId = String(claim.player_id);
  const status = String(claim.status);
  if (status === 'FORFEITED') fail('FORFEITED_SERIES');
  if (expectations && playerId !== expectations.playerId) fail('NOT_OWNER');
  const originalUtcDate = String(claim.original_utc_date);
  const claimStartedAtMs = intOf(claim.started_at_ms, 'CLAIM_NOT_FOUND');
  const manifestDigest = String(claim.manifest_digest);

  const fenceRes = await db.query(
    `SELECT status, writer_generation, score, results_published
     FROM series_fence_state WHERE series_key = $1`,
    [seriesId],
  );
  const fenceRows = rowsOf(fenceRes);
  if (fenceRows.length !== 1) fail('SERIES_FENCE_MISSING');
  const fence = fenceRows[0]!;
  const fenceStatus = String(fence.status);
  if (fenceStatus === 'FORFEITED') fail('FORFEITED_SERIES');
  if (fenceStatus !== 'ACTIVE' && fenceStatus !== 'AWAIT_ADVANCE' && fenceStatus !== 'COMPLETED') {
    fail('PROGRESSION_INVALID');
  }
  const fenceGeneration = intOf(fence.writer_generation, 'STALE_WRITER');
  const fenceScore = intOf(fence.score, 'FENCE_SCORE_MISMATCH');

  if (expectations) {
    if (
      !Number.isSafeInteger(expectations.writerGeneration) ||
      expectations.writerGeneration < 1 ||
      expectations.writerGeneration !== fenceGeneration
    ) {
      fail('STALE_WRITER');
    }
    const writerRes = await db.query(
      `SELECT player_id, writer_generation
       FROM tournament_series_writer WHERE series_key = $1`,
      [seriesId],
    );
    const writerRows = rowsOf(writerRes);
    if (writerRows.length !== 1) fail('WRITER_UNBOUND');
    const writer = writerRows[0]!;
    if (String(writer.player_id) !== expectations.playerId) fail('NOT_OWNER');
    if (intOf(writer.writer_generation, 'STALE_WRITER') !== expectations.writerGeneration) {
      fail('STALE_WRITER');
    }
  }

  let verifiedPinned: PinnedDailyManifest | null = null;
  // Only a manifest actually fetched from durable storage may be reused for Celestial proof binding.
  let celestialManifest: PinnedDailyManifest | null = null;
  if (manifests) {
    verifiedPinned = manifests.get(manifestDigest);
    if (!verifiedPinned && enableUtcDailyManifests) {
      verifiedPinned = await findUtcDailyManifestByDigest(db as pg.PoolClient, manifestDigest);
      celestialManifest = verifiedPinned;
    }
    if (!verifiedPinned || verifiedPinned.subgames.length !== 6) fail('MANIFEST_UNPINNED');
  }

  const bindingRes = await db.query(
    `SELECT subgame_ordinal, challenge_id, rules_version, generator_version,
            content_version, initial_state_digest, initial_state_json
     FROM trusted_challenge_binding
     WHERE series_key = $1 AND player_id = $2
     ORDER BY subgame_ordinal`,
    [seriesId, playerId],
  );
  const bindings = rowsOf(bindingRes);
  if (bindings.length !== 6) fail('MISSING_OR_DUPLICATE_ORDINAL');

  const snapRes = await db.query(
    `SELECT subgame_ordinal, challenge_id, state_hash, score, status,
            terminal_reason, state_json, ledger_admission_seq, writer_generation,
            produced_by_admission_id, move_cursor
     FROM authoritative_game_snapshot
     WHERE series_key = $1 AND player_id = $2
     ORDER BY subgame_ordinal`,
    [seriesId, playerId],
  );
  const snapshots = rowsOf(snapRes);
  const ordinals = snapshots.map((row) => intOf(row.subgame_ordinal, 'MISSING_OR_DUPLICATE_ORDINAL'));
  if (ordinals.length !== 6 || ordinals.some((ordinal, index) => ordinal !== index + 1)) {
    fail('MISSING_OR_DUPLICATE_ORDINAL');
  }

  const ledgerRes = await db.query(
    `SELECT subgame_ordinal, challenge_id, admission_id, admission_seq,
            board_revision_after, move_json, score_delta, score_after,
            state_hash_before, state_hash_after, rules_version,
            terminal_after, terminal_reason
     FROM accepted_move_ledger
     WHERE series_key = $1 AND player_id = $2
     ORDER BY subgame_ordinal, admission_seq`,
    [seriesId, playerId],
  );
  const ledger = rowsOf(ledgerRes);
  const admissionIds = ledger.map((row) => String(row.admission_id));
  if (admissionIds.length < 6) fail('H1_NOT_TERMINAL');
  const journalRes = await db.query(
    `SELECT admission_id, outcome, command_type, admission_seq, player_id, series_key,
            trusted_received_at_ms
     FROM command_admission_journal
     WHERE series_key = $1 AND admission_id = ANY($2::uuid[])`,
    [seriesId, admissionIds],
  );
  const journals = new Map(
    rowsOf(journalRes).map((row) => [String(row.admission_id), row]),
  );

  let maxSeq = -1;
  for (const row of ledger) {
    maxSeq = Math.max(maxSeq, intOf(row.admission_seq, 'ADMISSION_ORDER_INVALID'));
  }

  const subgames: SubgameProof[] = [];
  let running = 0;
  let previousOrdinalMaxSeq = -1;
  const seenSeq = new Set<number>();
  // One ruleset per series: rules never switch between subgames.
  let seriesRules: RankedRulesVersion | null = null;
  // Proof-local only: the owned claim above already pins this manifest. Read
  // the durable manifest once, not once per ordinal. Never cache across proofs.
  let celestialEngines: readonly BoundCelestialRankedEngine[] | null = null;

  for (let index = 0; index < 6; index += 1) {
    const ordinal = index + 1;
    const label = ORDINAL_LABELS[index]!;
    const binding = bindings[index]!;
    const snapshot = snapshots[index]!;
    if (intOf(binding.subgame_ordinal, 'MISSING_OR_DUPLICATE_ORDINAL') !== ordinal) {
      fail('MISSING_OR_DUPLICATE_ORDINAL');
    }
    const bindingRules = String(binding.rules_version);
    if (!isRankedRulesVersion(bindingRules)) fail('REPLAY_MISMATCH');
    const rules: RankedRulesVersion = bindingRules as RankedRulesVersion;
    if (seriesRules !== null && seriesRules !== rules) fail('REPLAY_MISMATCH');
    seriesRules = rules;
    const initialJson =
      typeof binding.initial_state_json === 'string'
        ? JSON.parse(binding.initial_state_json)
        : binding.initial_state_json;
    let initialState;
    try {
      initialState = parseRankedInitial(rules, initialJson);
    } catch {
      fail('CHALLENGE_DIGEST_MISMATCH');
    }
    const initialDigest = rankedHash(initialState);
    if (String(binding.initial_state_digest) !== initialDigest) {
      fail('CHALLENGE_DIGEST_MISMATCH');
    }
    if (manifests) {
      const pinned = verifiedPinned;
      const pinnedGame = pinned?.subgames[index];
      if (!pinned || !pinnedGame || pinnedGame.ordinal !== ordinal) fail('MANIFEST_UNPINNED');
      if (
        pinnedGame.challengeId !== String(binding.challenge_id) ||
        pinnedGame.generatorVersion !== String(binding.generator_version) ||
        pinnedGame.contentVersion !== String(binding.content_version)
      ) {
        fail('CHALLENGE_DIGEST_MISMATCH');
      }
      let pinnedState;
      try {
        pinnedState = parseRankedInitial(rules, pinnedGame.initialState);
      } catch {
        fail('CHALLENGE_DIGEST_MISMATCH');
      }
      if (rankedHash(pinnedState) !== initialDigest) fail('CHALLENGE_DIGEST_MISMATCH');
    }

    // Unlike legacy replay, Celestial must load the exact private supply from
    // the player's pinned manifest. Never infer it from the public seed.
    let celestialEngine: BoundCelestialRankedEngine | undefined;
    if (isCelestialRankedRules(rules)) {
      try {
        if (!celestialManifest) {
          celestialManifest = await findUtcDailyManifestByDigest(db as pg.PoolClient, manifestDigest.trim());
          if (!celestialManifest) fail('CHALLENGE_DIGEST_MISMATCH');
        }
        celestialEngines ??= await loadCelestialEnginesForProof(db as pg.PoolClient, celestialManifest);
        const engine = celestialEngines[index];
        if (!engine) fail('CHALLENGE_DIGEST_MISMATCH');
        celestialEngine = verifyCelestialProofEngine({
          seriesKey: seriesId, playerId, subgameOrdinal: ordinal,
          challengeId: String(binding.challenge_id), rulesVersion: rules,
          generatorVersion: String(binding.generator_version),
          contentVersion: String(binding.content_version),
          initialStateDigest: initialDigest, initialState: initialState.board,
          rankedInitialJson: initialJson as Record<string, unknown>,
          assignedAt: new Date(claimStartedAtMs),
        }, manifestDigest, celestialManifest, engine);
      } catch { fail('CHALLENGE_DIGEST_MISMATCH'); }
    }

    const moves = ledger.filter(
      (row) => intOf(row.subgame_ordinal, 'MISSING_OR_DUPLICATE_ORDINAL') === ordinal,
    );
    if (moves.length < 1) {
      fail(ordinal === 6 ? 'H1_NOT_TERMINAL' : 'PROGRESSION_INVALID');
    }
    const terminalRows = moves.filter((row) => row.terminal_after === true);
    if (terminalRows.length > 1) fail('MISSING_OR_DUPLICATE_ORDINAL');

    let ordinalMin = Number.POSITIVE_INFINITY;
    let previousRevision = -1;
    for (let moveIndex = 0; moveIndex < moves.length; moveIndex += 1) {
      const move = moves[moveIndex]!;
      const seq = intOf(move.admission_seq, 'ADMISSION_ORDER_INVALID');
      if (seenSeq.has(seq)) fail('ADMISSION_ORDER_INVALID');
      seenSeq.add(seq);
      ordinalMin = Math.min(ordinalMin, seq);
      const revision = intOf(move.board_revision_after, 'ADMISSION_ORDER_INVALID');
      if (revision <= previousRevision) fail('ADMISSION_ORDER_INVALID');
      previousRevision = revision;
      if (String(move.rules_version) !== rules) fail('REPLAY_MISMATCH');
      if (String(move.challenge_id) !== String(binding.challenge_id)) {
        fail('CHALLENGE_DIGEST_MISMATCH');
      }
      const journal = journals.get(String(move.admission_id));
      if (!journal) fail('JOURNAL_NOT_ACCEPTED');
      if (String(journal.player_id) !== playerId || String(journal.series_key) !== seriesId) {
        fail('NOT_OWNER');
      }
      if (String(journal.command_type) !== 'move') fail('JOURNAL_NOT_ACCEPTED');
      if (intOf(journal.admission_seq, 'JOURNAL_NOT_ACCEPTED') !== seq) {
        fail('JOURNAL_NOT_ACCEPTED');
      }
      const outcome = String(journal.outcome);
      const newestPending = outcome === 'pending' && seq === maxSeq;
      if (outcome !== 'applied' && !newestPending) fail('JOURNAL_NOT_ACCEPTED');
      if (moveIndex === 0 && String(move.state_hash_before) !== initialDigest) {
        fail('REPLAY_MISMATCH');
      }
      void label;
    }
    if (ordinalMin <= previousOrdinalMaxSeq) fail('PROGRESSION_INVALID');
    previousOrdinalMaxSeq = intOf(moves[moves.length - 1]!.admission_seq, 'ADMISSION_ORDER_INVALID');

    let replayed;
    try {
      replayed = replayRanked(
        rules,
        initialJson,
        moves.map((move) => {
          const moveJson =
            typeof move.move_json === 'string'
              ? JSON.parse(String(move.move_json))
              : move.move_json;
          const parsed = moveJson as {
            offerIndex: 0 | 1 | 2;
            tap: { row: number; column: number };
          };
          return {
            offerIndex: parsed.offerIndex,
            tap: { row: parsed.tap.row, column: parsed.tap.column },
          };
        }),
        celestialEngine,
      );
    } catch {
      fail('REPLAY_MISMATCH');
    }
    if (!replayed.ok) fail('REPLAY_MISMATCH');
    if (replayed.steps.length !== moves.length) fail('REPLAY_MISMATCH');

    let ordinalScore = 0;
    for (let moveIndex = 0; moveIndex < moves.length; moveIndex += 1) {
      const move = moves[moveIndex]!;
      const step = replayed.steps[moveIndex]!;
      const applied = step.applied;
      const delta = intOf(move.score_delta, 'LEDGER_SNAPSHOT_SCORE_MISMATCH');
      if (delta !== applied.scoreDelta || delta < 0) fail('LEDGER_SNAPSHOT_SCORE_MISMATCH');
      ordinalScore = addExact(ordinalScore, delta);
      running = addExact(running, delta);
      if (intOf(move.score_after, 'LEDGER_SNAPSHOT_SCORE_MISMATCH') !== running) {
        fail('LEDGER_SNAPSHOT_SCORE_MISMATCH');
      }
      if (String(move.state_hash_after) !== step.afterHash) fail('REPLAY_MISMATCH');
      const expectedBefore = moveIndex === 0 ? initialDigest : step.beforeHash;
      if (String(move.state_hash_before) !== expectedBefore) fail('REPLAY_MISMATCH');
    }
    if (ordinalScore !== replayed.finalState.board.score) fail('LEDGER_SNAPSHOT_SCORE_MISMATCH');

    const last = moves[moves.length - 1]!;
    const ended = replayed.finalState.board.status === 'ended';
    if (ordinal < 6 && !ended) fail('PROGRESSION_INVALID');
    if (ordinal === 6 && !ended) fail('H1_NOT_TERMINAL');
    if (last.terminal_after !== true) fail(ordinal === 6 ? 'H1_NOT_TERMINAL' : 'PROGRESSION_INVALID');
    if (String(snapshot.status) !== 'ended') {
      fail(ordinal === 6 ? 'H1_NOT_TERMINAL' : 'PROGRESSION_INVALID');
    }
    if (String(snapshot.challenge_id) !== String(binding.challenge_id)) {
      fail('CHALLENGE_DIGEST_MISMATCH');
    }
    if (String(snapshot.state_hash) !== replayed.stateHash) fail('REPLAY_MISMATCH');
    let storedState;
    try {
      const stateJson =
        typeof snapshot.state_json === 'string'
          ? JSON.parse(String(snapshot.state_json))
          : snapshot.state_json;
      storedState = parseRankedState(rules, stateJson);
    } catch {
      fail('REPLAY_MISMATCH');
    }
    if (rankedHash(storedState) !== replayed.stateHash) fail('REPLAY_MISMATCH');
    if (intOf(snapshot.score, 'LEDGER_SNAPSHOT_SCORE_MISMATCH') !== running) {
      fail('LEDGER_SNAPSHOT_SCORE_MISMATCH');
    }
    if (intOf(snapshot.ledger_admission_seq, 'ADMISSION_ORDER_INVALID') !== previousOrdinalMaxSeq) {
      fail('ADMISSION_ORDER_INVALID');
    }
    if (intOf(snapshot.move_cursor, 'REPLAY_MISMATCH') !== moves.length) fail('REPLAY_MISMATCH');
    const snapWriter = intOf(snapshot.writer_generation, 'STALE_WRITER');
    if (snapWriter < 1 || snapWriter > fenceGeneration) fail('STALE_WRITER');
    if (String(snapshot.produced_by_admission_id) !== String(last.admission_id)) {
      fail('REPLAY_MISMATCH');
    }
    const reason = replayed.finalState.board.terminalReason;
    if (reason !== 'move_limit_reached' && reason !== 'no_legal_moves') fail('REPLAY_MISMATCH');
    if (String(snapshot.terminal_reason) !== reason) fail('REPLAY_MISMATCH');
    if (String(last.terminal_reason) !== reason) fail('REPLAY_MISMATCH');

    subgames.push({
      ordinal,
      challengeId: String(binding.challenge_id),
      initialStateDigest: initialDigest,
      stateHash: replayed.stateHash,
      score: ordinalScore,
      ledgerAdmissionSeq: previousOrdinalMaxSeq,
      admissionId: String(last.admission_id),
      rulesVersion: rules,
      generatorVersion: String(binding.generator_version),
    });
  }

  if (fenceScore !== running) fail('FENCE_SCORE_MISMATCH');
  const h1 = subgames[5]!;
  const h1Journal = journals.get(h1.admissionId);
  if (!h1Journal) fail('JOURNAL_NOT_ACCEPTED');
  const completedAtMs = intOf(h1Journal.trusted_received_at_ms, 'JOURNAL_NOT_ACCEPTED');
  if (completedAtMs < claimStartedAtMs) fail('PROGRESSION_INVALID');

  const categories = computeFourCategoryScores(
    subgames.map((game) => ({ ordinal: game.ordinal, score: game.score })),
  );
  let onTimeAwarded: boolean;
  try {
    onTimeAwarded = onTimeBadgeFromClaim({ originalUtcDate, claimStartedAtMs });
  } catch {
    fail('PUBLICATION_CORRUPT');
  }

  return {
    seriesId,
    playerId,
    originalUtcDate,
    claimStartedAtMs,
    manifestDigest,
    completedAtMs,
    h1AdmissionId: h1.admissionId,
    subgames,
    easy: categories.easy,
    medium: categories.medium,
    hard: categories.hard,
    all: categories.all,
    onTimeAwarded,
  };
}

function bodyFromProof(
  proof: SeriesProof,
  commandKey: string,
  seal: string,
): F2BPublishedBody {
  return {
    seriesId: proof.seriesId,
    playerId: proof.playerId,
    originalUtcDate: proof.originalUtcDate,
    revision: 1,
    completedAtMs: proof.completedAtMs,
    commandIdempotencyKey: commandKey,
    h1AdmissionId: proof.h1AdmissionId,
    subgameScores: proof.subgames.map((game) => ({
      ordinal: game.ordinal,
      score: game.score,
    })),
    easy: proof.easy,
    medium: proof.medium,
    hard: proof.hard,
    all: proof.all,
    onTimeAwarded: proof.onTimeAwarded,
    provenanceSeal: seal,
    fenceStatus: 'COMPLETED',
    resultsPublished: true,
  };
}

async function readCommittedBody(
  db: Db,
  seriesId: string,
  key: string,
  manifests: PinnedManifestRegistry | null,
  enableUtcDailyManifests = false,
): Promise<F2BPublishedBody> {
  const proof = await timeAsync('publication_proof', () => loadProof(db, seriesId, manifests, undefined, enableUtcDailyManifests));
  const completionRes = await db.query(
    `SELECT player_id,
            to_char(original_utc_date, 'YYYY-MM-DD') AS original_utc_date,
            claim_started_at_ms, completed_at_ms, manifest_digest, revision,
            publication_idempotency_key, source_command_idempotency_key, h1_admission_id
     FROM tournament_daily_series_completion
     WHERE series_id = $1`,
    [seriesId],
  );
  const completionRows = rowsOf(completionRes);
  if (completionRows.length !== 1) fail('PUBLICATION_CORRUPT');
  const completion = completionRows[0]!;
  const commandKey = String(completion.source_command_idempotency_key ?? '');
  if (
    String(completion.player_id) !== proof.playerId ||
    String(completion.original_utc_date) !== proof.originalUtcDate ||
    intOf(completion.claim_started_at_ms, 'PUBLICATION_CORRUPT') !== proof.claimStartedAtMs ||
    intOf(completion.completed_at_ms, 'PUBLICATION_CORRUPT') !== proof.completedAtMs ||
    String(completion.manifest_digest) !== proof.manifestDigest ||
    intOf(completion.revision, 'PUBLICATION_CORRUPT') !== 1 ||
    String(completion.publication_idempotency_key) !== publicationIdempotencyKey(seriesId) ||
    String(completion.h1_admission_id) !== proof.h1AdmissionId ||
    commandKey.length < 1
  ) {
    fail('PUBLICATION_CORRUPT');
  }

  const scoreRes = await db.query(
    `SELECT subgame_ordinal, challenge_id, state_hash, score, ledger_admission_seq,
            produced_by_admission_id
     FROM tournament_verified_subgame_score
     WHERE series_id = $1
     ORDER BY subgame_ordinal`,
    [seriesId],
  );
  const scores = rowsOf(scoreRes);
  if (scores.length !== 6) fail('PUBLICATION_CORRUPT');
  for (let index = 0; index < 6; index += 1) {
    const row = scores[index]!;
    const game = proof.subgames[index]!;
    if (
      intOf(row.subgame_ordinal, 'PUBLICATION_CORRUPT') !== game.ordinal ||
      String(row.challenge_id) !== game.challengeId ||
      String(row.state_hash) !== game.stateHash ||
      intOf(row.score, 'PUBLICATION_CORRUPT') !== game.score ||
      intOf(row.ledger_admission_seq, 'PUBLICATION_CORRUPT') !== game.ledgerAdmissionSeq ||
      String(row.produced_by_admission_id) !== game.admissionId
    ) {
      fail('PUBLICATION_CORRUPT');
    }
  }

  const categoryRes = await db.query(
    `SELECT category, score FROM tournament_daily_result_category
     WHERE series_id = $1`,
    [seriesId],
  );
  const categories = new Map(
    rowsOf(categoryRes).map((row) => [String(row.category), intOf(row.score, 'PUBLICATION_CORRUPT')]),
  );
  if (
    categories.size !== 4 ||
    categories.get('EASY') !== proof.easy ||
    categories.get('MEDIUM') !== proof.medium ||
    categories.get('HARD') !== proof.hard ||
    categories.get('ALL') !== proof.all
  ) {
    fail('PUBLICATION_CORRUPT');
  }

  const badgeRes = await db.query(
    `SELECT awarded, claim_started_at_ms, to_char(original_utc_date, 'YYYY-MM-DD') AS original_utc_date
     FROM tournament_on_time_badge WHERE series_id = $1`,
    [seriesId],
  );
  const badgeRows = rowsOf(badgeRes);
  if (badgeRows.length !== 1) fail('PUBLICATION_CORRUPT');
  const badge = badgeRows[0]!;
  if (
    Boolean(badge.awarded) !== proof.onTimeAwarded ||
    intOf(badge.claim_started_at_ms, 'PUBLICATION_CORRUPT') !== proof.claimStartedAtMs ||
    String(badge.original_utc_date) !== proof.originalUtcDate
  ) {
    fail('PUBLICATION_CORRUPT');
  }

  const provenanceRes = await db.query(
    `SELECT revision, provenance_seal FROM tournament_f2b_trusted_provenance
     WHERE series_id = $1`,
    [seriesId],
  );
  const provenanceRows = rowsOf(provenanceRes);
  if (provenanceRows.length !== 1) fail('PUBLICATION_CORRUPT');
  const provenance = provenanceRows[0]!;
  if (intOf(provenance.revision, 'PUBLICATION_CORRUPT') !== 1) fail('PUBLICATION_CORRUPT');
  const expected = sealProof(key, proof, 1, commandKey);
  if (!sealsEqual(String(provenance.provenance_seal), expected)) fail('PUBLICATION_CORRUPT');

  const fenceRes = await db.query(
    `SELECT status, results_published FROM series_fence_state WHERE series_key = $1`,
    [seriesId],
  );
  const fenceRows = rowsOf(fenceRes);
  if (
    fenceRows.length !== 1 ||
    String(fenceRows[0]!.status) !== 'COMPLETED' ||
    fenceRows[0]!.results_published !== true
  ) {
    fail('PUBLICATION_CORRUPT');
  }
  const claimRes = await db.query(
    `SELECT status FROM tournament_daily_claim WHERE series_id = $1`,
    [seriesId],
  );
  const claimRows = rowsOf(claimRes);
  if (claimRows.length !== 1 || String(claimRows[0]!.status) !== 'COMPLETED') {
    fail('PUBLICATION_CORRUPT');
  }
  return bodyFromProof(proof, commandKey, expected);
}

/**
 * Read-path authorization. Replays durable evidence and checks the HMAC.
 * Any failure, including a forged seal or a score that no longer matches
 * replay, is F2B_PROVENANCE_SEAL_UNVERIFIED. This function does not write.
 */
export async function authorizePublishedSeries(
  db: Db,
  seriesId: string,
  provenanceKey: string,
): Promise<LeaderboardReadEligibility> {
  if (typeof provenanceKey !== 'string' || provenanceKey.length < F2B_PROVENANCE_KEY_MIN_LENGTH) {
    return { authorized: false, reason: 'F2B_PROVENANCE_SEAL_UNVERIFIED' };
  }
  try {
    const body = await readCommittedBody(db, seriesId, provenanceKey, null);
    return {
      authorized: true,
      seriesId: body.seriesId,
      playerId: body.playerId,
      originalUtcDate: body.originalUtcDate,
      revision: body.revision,
      easy: body.easy,
      medium: body.medium,
      hard: body.hard,
      all: body.all,
      onTimeAwarded: body.onTimeAwarded,
    };
  } catch {
    return { authorized: false, reason: 'F2B_PROVENANCE_SEAL_UNVERIFIED' };
  }
}

export class F2BPublicationService {
  readonly #pool: pg.Pool;
  readonly #key: string;
  readonly #manifests: PinnedManifestRegistry;
  readonly #enableUtcDailyManifests: boolean;
  readonly #hooks: F2BHooks;
  readonly testOnlyAtomicCertificateCandidate: boolean;
  readonly #stagingWorker:StagingVerificationWorkerAuthority|null;
  get dedicatedVerificationPublisher():boolean { return this.testOnlyAtomicCertificateCandidate || this.#stagingWorker!==null; }
  readonly #rotation: Readonly<{keyId:string;secret:Buffer}> | null;

  constructor(
    pool: pg.Pool,
    options: {
      readonly provenanceKey: string;
      readonly manifests: PinnedManifestRegistry;
      readonly enableUtcDailyManifests?: boolean;
      readonly hooks?: F2BHooks;
      readonly testOnlyAtomicCertificateCandidate?: boolean;
      readonly testOnlyRotation?: readonly CertificateKeyConfig[];
      readonly stagingVerification?: Readonly<{authority:StagingVerificationWorkerAuthority;rotation:readonly CertificateKeyConfig[]}>;
    },
  ) {
    if (
      typeof options.provenanceKey !== 'string' ||
      options.provenanceKey.length < F2B_PROVENANCE_KEY_MIN_LENGTH
    ) {
      throw new Error('F2B_PROVENANCE_KEY_UNCONFIGURED');
    }
    this.#pool = pool;
    this.#key = options.provenanceKey;
    this.#manifests = options.manifests;
    this.#enableUtcDailyManifests = options.enableUtcDailyManifests === true;
    this.#hooks = options.hooks ?? {};
    this.testOnlyAtomicCertificateCandidate = options.testOnlyAtomicCertificateCandidate === true;
    this.#stagingWorker=null;
    if(options.stagingVerification){
      if(this.testOnlyAtomicCertificateCandidate||options.testOnlyRotation||options.hooks||
         !(options.stagingVerification.authority instanceof StagingVerificationWorkerAuthority)||
         !this.#enableUtcDailyManifests)throw new Error('VERIFICATION_RUNTIME_AUTHORITY_REQUIRED');
      options.stagingVerification.authority.assertFor(pool);
      this.#stagingWorker=options.stagingVerification.authority;
    }
    this.#rotation=null;
    const rotation=options.stagingVerification?.rotation??options.testOnlyRotation;
    if(rotation){
      if(!this.dedicatedVerificationPublisher)throw new Error('CERTIFICATE_ROTATION_CONFIG_INVALID');
      const config=rotation.map(k=>({...k}));
      const policy=new CertificateKeyPolicy(config,this.#key);
      this.#rotation=Object.freeze({keyId:policy.activeKeyId,secret:Buffer.from(config.find(k=>k.id===policy.activeKeyId)!.secretHex!,'hex')});
    }
  }

  async migrate(): Promise<void> {
    await migrateF2APublicationSchema(this.#pool);
    await this.#pool.query(F2B_PUBLICATION_HARDENING_DDL);
  }

  async publish(input: F2BPublishInput): Promise<F2BPublishResult> {
    if (this.dedicatedVerificationPublisher) throw new Error('CERTIFICATE_UOW_REQUIRED');
    const prepared = this.#prepare(input);
    if ('outcome' in prepared) return prepared;
    const client = await this.#pool.connect();
    let committed = false;
    let released = false;
    const release = (destroy = false): void => {
      if (released) return;
      released = true;
      client.release(destroy);
    };
    try {
      await client.query('BEGIN');
      await lockWeeklySettlement(client);
      const result = await this.#writeVerified(client, prepared, () => undefined);
      await this.#step('before_commit', client);
      await client.query('COMMIT');
      committed = true;
      // Post-commit hooks and award operations can acquire their own clients.
      release();
      if (this.#hooks.afterCommit) await this.#hooks.afterCommit();
      if (result.outcome === 'published') {
        try {
          await onTournamentSeriesCompleted(this.#pool, result.playerId, {
            originalUtcDate: result.originalUtcDate,
            completedAtMs: result.completedAtMs,
          });
        } catch {
          // Badge evaluation must not fail an already-committed publication.
          // Observability: callers can reconcile via practice/tournament sync.
        }
        // Outbox was committed with publication. Post-commit award is best-effort;
        // crash here leaves durable outbox for the live recovery loop.
        if (this.#hooks.suppressPostCommitXp !== true) {
          try {
            await awardOfficialSeriesXp(
              this.#pool,
              result.playerId,
              result.seriesId,
              {
                awardedAtMs: result.completedAtMs,
                alreadyTrustedPublication: true,
                provenanceKey: this.#key,
              },
            );
          } catch {
            // XP award must not fail an already-committed publication.
          }
        }
      }
      return result;
    } catch (err) {
      if (!committed) {
        try {
          await client.query('ROLLBACK');
        } catch {
          release(true);
        }
        // Duplicate reconciliation also uses the pool; never hold the old slot.
        release();
      }
      if (!committed && isUniqueViolation(err)) {
        try {
          const body = await readCommittedBody(
            this.#pool,
            prepared.seriesId,
            this.#key,
            this.#manifests,
            this.#enableUtcDailyManifests,
          );
          return { outcome: 'duplicate', ...body };
        } catch (readErr) {
          if (readErr instanceof PublicationRejection) {
            return { outcome: 'rejected', reason: readErr.reason };
          }
        }
      }
      if (err instanceof PublicationRejection) {
        return { outcome: 'rejected', reason: err.reason };
      }
      throw err;
    } finally {
      release();
    }
  }

  /**
   * Publication writes for a caller that already opened the series transaction.
   * Does not commit. A rejected result must abort that transaction. The unit
   * of work rolls the move back and leaves the admission pending.
   */
  async publishOnOpenTransaction(
    client: pg.PoolClient,
    input: F2BPublishInput,
    registerCertificateFinalizer?: (finalize: () => Promise<void>) => void,
  ): Promise<F2BPublishResult> {
    if(this.#stagingWorker)throw new Error('VERIFICATION_WORKER_ONLY');
    if (this.testOnlyAtomicCertificateCandidate && !registerCertificateFinalizer) throw new Error('CERTIFICATE_UOW_REQUIRED');
    const prepared = this.#prepare(input);
    if ('outcome' in prepared) return prepared;
    let wrote = false;
    try {
      return await this.#writeVerified(client, prepared, () => {
        wrote = true;
      }, registerCertificateFinalizer);
    } catch (err) {
      if (err instanceof PublicationRejection && !wrote) {
        return { outcome: 'rejected', reason: err.reason };
      }
      throw err;
    }
  }

  /**
   * PZD-79 test-only bridge. A dedicated worker may replay already committed
   * Celestial evidence outside weekly/series write locks, then publish with
   * the existing private issuer. No client-first admission/runtime wiring here.
   * All failures remain operational retries; this bridge cannot declare cheat.
   */
  async verifyAndPublishCommittedCandidate(lease: VerificationLease): Promise<F2BPublishedBody> {
    if (!this.dedicatedVerificationPublisher || !this.#rotation || !this.#enableUtcDailyManifests) {
      throw new Error('VERIFICATION_DEFERRED_CANDIDATE_REQUIRED');
    }
    this.#stagingWorker?.assertFor(this.#pool);
    if (!await renewVerification(this.#pool,lease)) throw new Error('VERIFICATION_LEASE_LOST');
    const readClient=await this.#pool.connect();
    let destroyReader=false;
    let proof: SeriesProof;
    let generation: number;
    try {
      await readClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const evidence=await readCommittedVerificationEvidence(readClient,lease.seriesId,lease.finalAdmissionId);
      assertCommittedEvidenceMatches(lease,evidence);
      if (this.#stagingWorker && await readOwnedVerificationProtocol(readClient,lease.seriesId,evidence.playerId) !== 'deferred_v1')
        throw new Error('VERIFICATION_PROTOCOL_INVALID');
      generation=evidence.writerGeneration;
      proof=await timeAsync('publication_proof',()=>loadProof(readClient,lease.seriesId,this.#manifests,{
        playerId:evidence.playerId,writerGeneration:evidence.writerGeneration,
      },true));
      if(proof.h1AdmissionId!==lease.finalAdmissionId ||
        proof.subgames.some(game=>!isCelestialRankedRules(game.rulesVersion))) throw new Error('VERIFICATION_DEFERRED_EVIDENCE_INVALID');
      await readClient.query('COMMIT');
    } catch(error) {
      try { await readClient.query('ROLLBACK'); } catch { destroyReader=true; }
      throw error;
    } finally { readClient.release(destroyReader); }
    // Long proof cannot extend an expired/stolen lease. No replay in final TX.
    if (!await renewVerification(this.#pool,lease)) throw new Error('VERIFICATION_LEASE_LOST');
    const client=await this.#pool.connect();
    let destroy=false;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await lockWeeklySettlement(client);
      const finalizers: (()=>Promise<void>)[]=[];
      const result=await this.#writeVerified(client,{
        seriesId:lease.seriesId,playerId:proof.playerId,writerGeneration:generation,
        commandIdempotencyKey:`h1:${lease.finalAdmissionId}`,event:'h1_terminal_move',
      },()=>undefined,finalize=>finalizers.push(finalize),{lease,proof});
      if(result.outcome!=='published' || finalizers.length!==1) throw new Error('VERIFICATION_DEFERRED_PUBLICATION_FAILED');
      await finalizers[0]!();
      // Certificate, publication, durable XP/league intents and badge recovery
      // marker are committed together; stale lease rolls the whole thing back.
      await markVerificationPublished(client,lease,this.#rotation.keyId);
      await this.#step('before_commit',client);
      await client.query('COMMIT');
      return result;
    } catch(error) {
      try { await client.query('ROLLBACK'); } catch { destroy=true; }
      throw error;
    } finally { client.release(destroy); }
  }

  #prepare(input: F2BPublishInput): F2BPublishInput | F2BPublishResult {
    assertNoClientAuthority(input);
    if (input.event !== 'h1_terminal_move') {
      return { outcome: 'rejected', reason: 'COMPLETION_EVENT_BLOCKED' };
    }
    let seriesId: string;
    try {
      seriesId = publicationIdempotencyKey(input.seriesId).slice('f2-publish:'.length);
    } catch {
      return { outcome: 'rejected', reason: 'INVALID_SERIES_ID' };
    }
    if (typeof input.playerId !== 'string' || input.playerId.trim().length < 1) {
      return { outcome: 'rejected', reason: 'NOT_OWNER' };
    }
    if (
      typeof input.commandIdempotencyKey !== 'string' ||
      input.commandIdempotencyKey.trim().length < 1 ||
      input.commandIdempotencyKey.length > 200
    ) {
      return { outcome: 'rejected', reason: 'INVALID_COMMAND_KEY' };
    }
    if (!Number.isSafeInteger(input.writerGeneration) || input.writerGeneration < 1) {
      return { outcome: 'rejected', reason: 'STALE_WRITER' };
    }
    return {
      seriesId,
      playerId: input.playerId,
      writerGeneration: input.writerGeneration,
      commandIdempotencyKey: input.commandIdempotencyKey,
      event: 'h1_terminal_move',
    };
  }

  async #writeVerified(
    client: pg.PoolClient,
    input: F2BPublishInput,
    onBeforeWrite: () => void,
    registerCertificateFinalizer?: (finalize: () => Promise<void>) => void,
    deferred?: Readonly<{lease:VerificationLease;proof:SeriesProof}>,
  ): Promise<F2BPublishResult> {
    await lockSeriesForTransaction(client, input.seriesId);
    await this.#step('after_lock', client);

    const existing = await client.query(
      `SELECT 1 FROM tournament_daily_series_completion WHERE series_id = $1`,
      [input.seriesId],
    );
    if ((existing.rowCount ?? 0) > 0) {
      // A successful deferred job publishes and marks its queue atomically.
      // A divergent preexisting publication requires investigation; do not replay.
      if(deferred) throw new Error('VERIFICATION_PUBLICATION_ALREADY_EXISTS');
      const body = await readCommittedBody(client, input.seriesId, this.#key, this.#manifests, this.#enableUtcDailyManifests);
      return { outcome: 'duplicate', ...body };
    }

    await client.query(`SELECT 1 FROM series_fence_state WHERE series_key = $1 FOR UPDATE`, [
      input.seriesId,
    ]);
    if(this.#stagingWorker){
      // Worker cannot mutate writer identity. The narrow SQL function takes
      // the same writer row lock after the weekly/series/fence locks.
      const locked=await client.query<{locked:boolean}>(
        'SELECT public.pzd_verification_lock_writer($1::uuid) AS locked',[input.seriesId]);
      if(locked.rows[0]?.locked!==true)fail('WRITER_UNBOUND');
    }else{
      await client.query(`SELECT 1 FROM tournament_series_writer WHERE series_key = $1 FOR UPDATE`,[input.seriesId]);
    }
    await client.query(`SELECT 1 FROM tournament_daily_claim WHERE series_id = $1 FOR UPDATE`, [
      input.seriesId,
    ]);
    const period = await client.query(`SELECT to_regclass('public.tournament_f2c_settlement') AS rel`);
    if (period.rows[0]?.rel) {
      const closed = await client.query(
        `SELECT 1
         FROM tournament_daily_claim c
         JOIN tournament_f2c_settlement s
           ON s.week_start = (c.original_utc_date - ((EXTRACT(ISODOW FROM c.original_utc_date)::int + 6) % 7))
          AND s.state = 'FINAL'
         WHERE c.series_id = $1`,
        [input.seriesId],
      );
      if ((closed.rowCount ?? 0) > 0) return { outcome: 'rejected', reason: 'PERIOD_CLOSED' };
    }

    let certificateTransactionId: string | null = null;
    if (this.dedicatedVerificationPublisher) {
      const tx = await client.query("SELECT pg_current_xact_id()::text AS xid, current_setting('transaction_isolation') AS isolation");
      if (tx.rows[0]?.isolation !== 'repeatable read' || typeof tx.rows[0]?.xid !== 'string') throw new Error('CERTIFICATE_SNAPSHOT_REQUIRED');
      certificateTransactionId = tx.rows[0].xid;
    }
    let proof:SeriesProof;
    if(deferred) {
      const evidence=await readCommittedVerificationEvidence(client,input.seriesId,deferred.lease.finalAdmissionId);
      assertCommittedEvidenceMatches(deferred.lease,evidence);
      if(evidence.playerId!==input.playerId || evidence.writerGeneration!==input.writerGeneration ||
        deferred.proof.seriesId!==input.seriesId || deferred.proof.playerId!==input.playerId ||
        deferred.proof.h1AdmissionId!==evidence.finalAdmissionId) throw new Error('VERIFICATION_EVIDENCE_CHANGED');
      proof=deferred.proof;
    } else {
      proof = await timeAsync('publication_proof', () => loadProof(client, input.seriesId, this.#manifests, {
        playerId: input.playerId,
        writerGeneration: input.writerGeneration,
      }, this.#enableUtcDailyManifests));
    }
    const seal = sealProof(this.#key, proof, 1, input.commandIdempotencyKey);
    const idempotencyKey = publicationIdempotencyKey(input.seriesId);
    onBeforeWrite();

    await client.query(
      `INSERT INTO tournament_daily_series_completion (
         series_id, player_id, original_utc_date, claim_started_at_ms, completed_at_ms,
         manifest_digest, publication_idempotency_key, revision,
         source_command_idempotency_key, h1_admission_id
       ) VALUES ($1,$2,$3::date,$4,$5,$6,$7,1,$8,$9)`,
      [
        proof.seriesId,
        proof.playerId,
        proof.originalUtcDate,
        proof.claimStartedAtMs,
        proof.completedAtMs,
        proof.manifestDigest,
        idempotencyKey,
        input.commandIdempotencyKey,
        proof.h1AdmissionId,
      ],
    );
    await this.#step('after_completion', client);

    for (const game of proof.subgames) {
      await client.query(
        `INSERT INTO tournament_verified_subgame_score (
           series_id, subgame_ordinal, challenge_id, state_hash, score,
           ledger_admission_seq, produced_by_admission_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          proof.seriesId,
          game.ordinal,
          game.challengeId,
          game.stateHash,
          game.score,
          game.ledgerAdmissionSeq,
          game.admissionId,
        ],
      );
      // PZD-53: isolate only personal-best projection. Authoritative
      // verified_subgame_score insert above is never inside this SAVEPOINT.
      // Recoverable projection failures emit a privacy-safe diagnostic and
      // continue; connection/transaction failures rethrow.
      const recordProjection=await projectTournamentBoardPersonalBestIsolated(client, {
        playerId: proof.playerId,
        seriesId: proof.seriesId,
        subgameOrdinal: game.ordinal,
        score: game.score,
        achievedAtMs: proof.completedAtMs,
        // Score epoch isolation: Dynamic Fun records never compete with legacy records.
        ...((game.rulesVersion === DYNAMIC_FUN_RANKED_RULES || isCelestialRankedRules(game.rulesVersion))
          ? { rulesVersion: game.rulesVersion, generatorVersion: game.generatorVersion }
          : { rulesVersion: TOURNAMENT_RULES_VERSION, generatorVersion: TOURNAMENT_GENERATOR_VERSION }),
      });
      // Deferred publication must not silently omit a verified personal best.
      if(deferred && recordProjection!=='projected')throw new Error('VERIFICATION_RECORD_PROJECTION_REQUIRED');
      await this.#step(`after_subgame_${game.ordinal}` as F2BFaultPoint, client);
    }

    const categories: readonly ['EASY' | 'MEDIUM' | 'HARD' | 'ALL', number][] = [
      ['EASY', proof.easy],
      ['MEDIUM', proof.medium],
      ['HARD', proof.hard],
      ['ALL', proof.all],
    ];
    for (const [category, score] of categories) {
      await client.query(
        `INSERT INTO tournament_daily_result_category (series_id, category, score)
         VALUES ($1,$2,$3)`,
        [proof.seriesId, category, score],
      );
      await this.#step(`after_category_${category}` as F2BFaultPoint, client);
    }

    await client.query(
      `INSERT INTO tournament_on_time_badge
         (series_id, awarded, claim_started_at_ms, original_utc_date)
       VALUES ($1,$2,$3,$4::date)`,
      [proof.seriesId, proof.onTimeAwarded, proof.claimStartedAtMs, proof.originalUtcDate],
    );
    await this.#step('after_badge', client);

    await client.query(
      `INSERT INTO tournament_f2b_trusted_provenance
         (series_id, revision, verified_at_ms, provenance_seal)
       VALUES ($1,1,$2,$3)`,
      [proof.seriesId, proof.completedAtMs, seal],
    );
    await this.#step('after_provenance', client);

    const fenceWrite = await client.query(
      `UPDATE series_fence_state
       SET status = 'COMPLETED', results_published = TRUE
       WHERE series_key = $1 AND writer_generation = $2
         AND status IN ('ACTIVE', 'AWAIT_ADVANCE', 'COMPLETED')`,
      [proof.seriesId, input.writerGeneration],
    );
    if ((fenceWrite.rowCount ?? 0) !== 1) fail('SERIES_FENCE_MISSING');
    await this.#step('after_fence', client);

    const claimWrite = await client.query(
      `UPDATE tournament_daily_claim
       SET status = 'COMPLETED'
       WHERE series_id = $1 AND player_id = $2 AND status <> 'FORFEITED'`,
      [proof.seriesId, proof.playerId],
    );
    if ((claimWrite.rowCount ?? 0) !== 1) fail('FORFEITED_SERIES');
    await this.#step('after_claim', client);

    // Publication-linked XP outbox INSIDE the same TX (savepoint-fenced).
    // Flag OFF / schema missing → no progression write. Failure never aborts F2-B.
    const xpIntent=await enqueueOfficialSeriesLiveRecoveryInTx(
      client,
      proof.seriesId,
      proof.playerId,
      proof.completedAtMs,
    );
    // Deferred staging candidate cannot silently disable approved XP.
    if(deferred && xpIntent!=='enqueued') throw new Error('VERIFICATION_XP_INTENT_REQUIRED');

    // PZD-71: publication-linked league projection outbox. Flag OFF / schema
    // missing → no write. Failure never aborts trusted F2-B publication.
    await enqueueLeagueProjectionInTx(
      client,
      proof.seriesId,
      proof.playerId,
      proof.completedAtMs,
    );
    if(deferred) {
      const xp=await client.query('SELECT 1 FROM public.player_progression_live_recovery WHERE series_id=$1 AND player_id=$2',
        [proof.seriesId,proof.playerId]);
      const league=await client.query('SELECT 1 FROM public.league_score_projection_outbox WHERE series_id=$1 AND player_id=$2',
        [proof.seriesId,proof.playerId]);
      if(xp.rowCount!==1 || league.rowCount!==1) throw new Error('VERIFICATION_AWARD_INTENT_REQUIRED');
    }

    if (certificateTransactionId !== null) {
      if (!registerCertificateFinalizer || proof.subgames.some(game=>!isCelestialRankedRules(game.rulesVersion))) throw new Error('CERTIFICATE_CELESTIAL_UOW_REQUIRED');
      const transactionId = certificateTransactionId;
      const verified = Object.freeze({
        authorized: true as const, seriesId: proof.seriesId, playerId: proof.playerId,
        originalUtcDate: proof.originalUtcDate, revision: 1, easy: proof.easy,
        medium: proof.medium, hard: proof.hard, all: proof.all, onTimeAwarded: proof.onTimeAwarded,
      });
      // Closure captures the private replay result, same client and transaction.
      // Never return it in the public F2B result or accept client authority.
      registerCertificateFinalizer(async () => {
        await persistFreshPublicationCertificateCandidate(client,transactionId,proof.h1AdmissionId,verified,seal,this.#key,this.#rotation);
      });
    }
    return { outcome: 'published', ...bodyFromProof(proof, input.commandIdempotencyKey, seal) };
  }

  async #step(point: F2BFaultPoint, client: pg.PoolClient): Promise<void> {
    if (this.#hooks.observe) await this.#hooks.observe(point, client);
    if (this.#hooks.inject) await this.#hooks.inject(point);
  }
}
/** Private finalizer: only the replay-derived closure in this module can sign
 * a fresh publication. No exported caller-supplied result signing API. */
async function persistFreshPublicationCertificateCandidate(
  client: pg.PoolClient, transactionId: string, h1AdmissionId: string,
  result: Extract<LeaderboardReadEligibility,{authorized:true}>, publicationSeal: string, key: string,
  rotation:Readonly<{keyId:string;secret:Buffer}> | null,
): Promise<void> {
  const guard = await client.query(`
    SELECT pg_current_xact_id()::text AS xid,
      current_setting('transaction_isolation') AS isolation,
      j.outcome, p.provenance_seal
    FROM public.command_admission_journal j
    JOIN public.tournament_daily_series_completion c ON c.h1_admission_id=j.admission_id
    JOIN public.tournament_f2b_trusted_provenance p ON p.series_id=c.series_id AND p.revision=c.revision
    WHERE c.series_id=$1 AND c.player_id=$2 AND j.admission_id=$3
      AND j.series_key=c.series_id::text AND j.player_id=c.player_id
  `,[result.seriesId,result.playerId,h1AdmissionId]);
  if (guard.rowCount!==1 || guard.rows[0]?.xid!==transactionId ||
      guard.rows[0]?.isolation!=='repeatable read' || guard.rows[0]?.outcome!=='applied' || guard.rows[0]?.provenance_seal!==publicationSeal) throw new Error('CERTIFICATE_PUBLICATION_TRANSACTION_REQUIRED');
  const structural = await evaluateStructuralReadiness(client,result.seriesId);
  if (!structural.structurallyComplete || structural.seriesId!==result.seriesId || structural.playerId!==result.playerId ||
      structural.originalUtcDate!==result.originalUtcDate || structural.revision!==result.revision || structural.easy!==result.easy ||
      structural.medium!==result.medium || structural.hard!==result.hard || structural.all!==result.all || structural.onTimeAwarded!==result.onTimeAwarded) throw new Error('CERTIFICATE_PUBLICATION_MISMATCH');
  const { verifiedEvidenceDigest } = await import('./verified-evidence-certificate.mts');
  const evidence = await verifiedEvidenceDigest(client,result.seriesId);
  if (!evidence) throw new Error('CERTIFICATE_EVIDENCE_MISSING');
  if(rotation){
    const payload=JSON.stringify(['pzd-verified-evidence-certificate',3,evidence,
      result.seriesId,result.playerId,result.originalUtcDate,result.revision,
      result.easy,result.medium,result.hard,result.all,result.onTimeAwarded]);
    const signature=createHmac('sha256',rotation.secret).update(JSON.stringify([
      'pzd-certificate-key-policy-v1',rotation.keyId,payload
    ]),'utf8').digest('hex');
    const inserted=await client.query(`
      INSERT INTO public.tournament_rotatable_evidence_certificate
        (series_id,revision,certificate_version,key_id,evidence_digest,result_json,certificate_seal)
      VALUES ($1,$2,3,$3,$4,$5::jsonb,$6)
    `,[result.seriesId,result.revision,rotation.keyId,evidence,JSON.stringify(result),signature]);
    if(inserted.rowCount!==1)throw new Error('CERTIFICATE_INSERT_FAILED');
    return;
  }
  const inserted=await client.query(`
    INSERT INTO public.tournament_verified_evidence_certificate
      (series_id,revision,certificate_version,key_id,evidence_digest,result_json,certificate_seal)
    VALUES ($1,$2,2,'prototype-v1',$3,$4::jsonb,$5)
  `,[result.seriesId,result.revision,evidence,JSON.stringify(result),createHmac('sha256',key).update(JSON.stringify([
    'pzd-verified-evidence-certificate',2,'prototype-v1',evidence,
    result.seriesId,result.playerId,result.originalUtcDate,result.revision,
    result.easy,result.medium,result.hard,result.all,result.onTimeAwarded,
  ]),'utf8').digest('hex')]);
  if (inserted.rowCount!==1) throw new Error('CERTIFICATE_INSERT_FAILED');
}
