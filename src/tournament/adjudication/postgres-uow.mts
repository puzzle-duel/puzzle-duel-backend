/**
 * P0-E01 — Atomic PostgreSQL gameplay unit-of-work.
 *
 * Admission (ADR-T02) remains a separate durable write. This UoW covers the
 * entire adjudication commit: series lock → validate → replay → ledger →
 * snapshot → fence → admission outcome + immutable result. Any failure rolls
 * back every write; admission stays pending (never rejected with fence advanced).
 *
 * F2-B publication is not a second authority. When a six-game publisher is
 * attached, a verified terminal H1 move publishes inside this same transaction
 * under the same series advisory lock. Between-game Advance is not that event.
 */

import type pg from 'pg';
import { StagingVerificationApiAuthority } from '../verification/staging-verification-api.mts';
import { readOwnedVerificationProtocol } from '../verification/claim-verification-protocol.mts';
import { timeAsync, timeSync } from '../../diagnostics/request-performance.mts';
import type { Move } from '../../engine/core001v3/index.mts';
import { prepareRankedMove } from './ranked-move-core.mts';
import { buildCelestialPresentation } from './celestial-presentation.mts';
import { enqueueCommittedVerificationCandidate } from '../verification/committed-evidence.mts';
import { loadBoundCelestialEngine } from './celestial-plan-binding.mts';
import { isCelestialRankedRules } from '../ruleset/ranked-ruleset.mts';
import { hasOwnedDailyClaim, lockSeriesForTransaction, lockWeeklySettlement } from '../ingress/series-fence.mts';
import type {
  F2BPublishInput,
  F2BPublishResult,
} from '../results/f2b-publication.mts';
import { onTournamentSeriesCompleted } from '../badges/badge-evaluators.mts';
import {
  awardOfficialSeriesXp,
  progressionAwardWire,
  type ProgressionAwardWire,
} from '../progression/progression-awards.mts';
import {
  isTimely,
  playWindowAllows,
  refreshIdleDeadlineForResume,
  type SeriesFenceState,
} from '../ingress/types.mts';
import type { ImmutableAdmissionResult } from './admission-result.mts';
import { freezeAdmissionResult } from './admission-result.mts';
import {
  ADMISSION_RESULT_DDL,
  PostgresAcceptedMoveLedger,
  PostgresAuthoritativeSnapshotStore,
  PostgresTrustedChallengeStore,
  TRUSTED_GAMEPLAY_DDL,
} from './postgres-stores.mts';
import type { AuthoritativeGameSnapshot } from './move-ledger.mts';

export type UowFaultPoint =
  | 'after_lock'
  | 'before_ledger'
  | 'after_ledger'
  | 'before_snapshot'
  | 'after_snapshot'
  | 'before_fence'
  | 'after_fence'
  | 'before_outcome'
  | 'after_outcome'
  | 'before_commit';

export interface UowFaultHooks {
  /** Throw to abort inside the open transaction (must roll back). */
  inject?: (point: UowFaultPoint) => Promise<void> | void;
  /** Invoked after COMMIT succeeds — simulate crash-before-response. */
  afterCommitBeforeResponse?: () => Promise<void> | void;
  /** Test observer: inspect the original error after rollback, without replacing it. */
  observeTransactionError?: (err: unknown) => void;
}

export interface AdjudicateMoveInput {
  seriesKey: string;
  playerId: string;
  subgameOrdinal: number;
  admissionId: string;
  admissionSeq: number;
  trustedReceivedAt: Date;
  move: {
    offerIndex: 0 | 1 | 2;
    tap: [number, number];
    expectedBoardRevision: number;
    writerGeneration: number;
  };
}

export type AdjudicateMoveResult =
  | {
      decision: 'apply';
      result: ImmutableAdmissionResult;
      fence: SeriesFenceState;
      duplicateReplay?: boolean;
      progressionAward?: ProgressionAwardWire;
    }
  | {
      decision: 'reject';
      reason: string;
      fence?: SeriesFenceState;
      result?: ImmutableAdmissionResult;
      ledgerUnchanged?: boolean;
      checkpointUnchanged?: boolean;
    };

export type SixGamePublisher = {
  readonly testOnlyAtomicCertificateCandidate?: boolean;
  publishOnOpenTransaction(
    client: pg.PoolClient,
    input: F2BPublishInput,
    registerCertificateFinalizer?: (finalize: () => Promise<void>) => void,
  ): Promise<F2BPublishResult>;
};

function epochMs(value: unknown): number | null {
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : null;
  }
  const asNumber = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  return Number.isSafeInteger(asNumber) ? asNumber : null;
}

/**
 * A move is inside the hard cutoff only when the stored process stamp, the
 * stored PostgreSQL stamp, and the value passed into adjudication all agree
 * and are strictly before the cutoff. A missing database stamp fails closed.
 */
function hardCutoffAllows(
  admission: Record<string, unknown>,
  suppliedAt: Date,
  hardCutoffAt: Date,
): boolean {
  const storedMs = epochMs(admission.trusted_received_at_ms);
  const dbMs = epochMs(admission.db_trusted_received_at_ms);
  if (storedMs === null || dbMs === null || suppliedAt.getTime() !== storedMs) return false;
  return isTimely(new Date(storedMs), hardCutoffAt) && isTimely(new Date(dbMs), hardCutoffAt);
}

export class PostgresTrustedUnitOfWork {
  readonly #pool: pg.Pool;
  #faults: UowFaultHooks = {};
  #sixGamePublisher: SixGamePublisher | null = null;
  #testOnlyDeferredVerification = false;
  readonly #stagingVerification: StagingVerificationApiAuthority | null;

  constructor(pool: pg.Pool, stagingVerification?: StagingVerificationApiAuthority) {
    this.#pool = pool;
    this.#stagingVerification = stagingVerification ?? null;
    if (this.#stagingVerification) {
      if (!(this.#stagingVerification instanceof StagingVerificationApiAuthority)) throw new Error('VERIFICATION_API_AUTHORITY_REQUIRED');
      this.#stagingVerification.assertFor(pool);
    }
  }

  /**
   * Attach F2-B publication to the H1 terminal move commit.
   * Null is the production-disabled setting: a terminal H1 stays
   * AWAIT_ADVANCE with resultsPublished false and is not a ranked series.
   * When a publisher is attached, published and verified duplicate complete
   * the series. Any rejected publication aborts the move and leaves the
   * admission pending.
   */
  setSixGamePublisher(publisher: SixGamePublisher | null): void {
    if(publisher && (this.#testOnlyDeferredVerification || this.#stagingVerification))throw new Error('VERIFICATION_PUBLISHER_CONFLICT');
    this.#sixGamePublisher = publisher;
  }

  /**
   * Candidate only. H1 still uses the canonical incremental resolver for the
   * private supply reveal. The durable applied receipt AND verification job
   * commit atomically. Never enable via an HTTP header or environment flag;
   * the currently deployed application does not call this seam.
   */
  setTestOnlyDeferredVerificationCandidate(enabled:boolean):void {
    if(enabled && (this.#sixGamePublisher || this.#stagingVerification || ['staging','production'].includes(process.env.PZD_RUNTIME_PROFILE??'') ||
      ['production','prod'].includes(process.env.NODE_ENV??'')))throw new Error('VERIFICATION_TEST_ONLY_REQUIRED');
    this.#testOnlyDeferredVerification=enabled;
  }

  setFaultHooks(hooks: UowFaultHooks): void {
    this.#faults = hooks;
  }

  clearFaultHooks(): void {
    this.#faults = {};
  }

  async migrate(): Promise<void> {
    await this.#pool.query(TRUSTED_GAMEPLAY_DDL);
    await this.#pool.query(ADMISSION_RESULT_DDL);
  }

  /**
   * Atomically adjudicate an already-admitted pending move.
   * On any error inside the TX: ROLLBACK. Admission remains pending.
   * Reject paths that do not mutate fence/ledger/snapshot still commit the
   * outcome+result only (no partial score credit).
   */
  async adjudicateAcceptedMove(
    input: AdjudicateMoveInput,
  ): Promise<AdjudicateMoveResult> {
    const client = await timeAsync('pool_acquire', () => this.#pool.connect());
    let released = false;
    const release = (destroy = false): void => {
      if (released) return;
      released = true;
      client.release(destroy);
    };
    try {
      const publisherForMove = this.#sixGamePublisher;
      const deferredForMove = this.#testOnlyDeferredVerification || this.#stagingVerification !== null;
      const candidate = input.subgameOrdinal === 6 && publisherForMove?.testOnlyAtomicCertificateCandidate === true;
      await client.query(candidate ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
      // Only ordinal six can publish. Preserve global -> series ordering
      // for that path and for unbound/stale identities.
      const ownedNonPublishingMove =
        Number.isInteger(input.subgameOrdinal) && input.subgameOrdinal >= 1 &&
        input.subgameOrdinal <= 5 &&
        await hasOwnedDailyClaim(client, input.seriesKey, input.playerId);
      if (!ownedNonPublishingMove) {
        await timeAsync('weekly_lock_wait', () => lockWeeklySettlement(client));
      }
      await timeAsync('series_lock_wait', () => lockSeriesForTransaction(client, input.seriesKey));
      if (ownedNonPublishingMove && !await hasOwnedDailyClaim(client, input.seriesKey, input.playerId)) {
        throw new Error('CLAIM_IDENTITY_CHANGED');
      }
      await this.#fault('after_lock');

      // Load original admission under lock; verify still pending or return frozen result.
      const admRes = await timeAsync('move_admission_row', () => client.query(
        `SELECT admission_id, series_key, player_id, outcome, result_json,
                trusted_received_at_ms, db_trusted_received_at_ms, admission_seq
         FROM command_admission_journal
         WHERE admission_id = $1 FOR UPDATE`,
        [input.admissionId],
      ));
      if (!admRes.rowCount) {
        await client.query('ROLLBACK');
        return { decision: 'reject', reason: 'CHALLENGE_NOT_FOUND' };
      }
      const adm = admRes.rows[0];
      if (String(adm.series_key) !== input.seriesKey || String(adm.player_id) !== input.playerId) {
        await client.query('ROLLBACK');
        return { decision: 'reject', reason: 'CHALLENGE_BINDING_MISMATCH' };
      }
      if (String(adm.outcome) === 'applied' && adm.result_json) {
        await client.query('COMMIT');
        const result = freezeAdmissionResult(
          typeof adm.result_json === 'string'
            ? JSON.parse(adm.result_json)
            : adm.result_json,
        );
        const fence = await this.#readFence(client, input.seriesKey);
        return {
          decision: 'apply',
          result,
          fence: fence!,
          duplicateReplay: true,
        };
      }
      if (String(adm.outcome) === 'rejected') {
        const result = adm.result_json
          ? freezeAdmissionResult(
              typeof adm.result_json === 'string'
                ? JSON.parse(adm.result_json)
                : adm.result_json,
            )
          : undefined;
        await client.query('COMMIT');
        const fence = await this.#readFence(client, input.seriesKey);
        return {
          decision: 'reject',
          reason: result?.rejectReason ?? 'SERIES_TERMINAL',
          fence: fence ?? undefined,
          result,
        };
      }

      const challenges = new PostgresTrustedChallengeStore(client);
      const ledger = new PostgresAcceptedMoveLedger(client);
      const snapshots = new PostgresAuthoritativeSnapshotStore(client);

      const challenge = await timeAsync('move_challenge_read', () => challenges.get(
        input.seriesKey,
        input.playerId,
        input.subgameOrdinal,
      ));
      if (!challenge) {
        return this.#rejectOnly(client, input, 'CHALLENGE_NOT_FOUND');
      }
      if (
        challenge.playerId !== input.playerId ||
        challenge.seriesKey !== input.seriesKey
      ) {
        return this.#rejectOnly(client, input, 'CHALLENGE_BINDING_MISMATCH');
      }

      const fenceRow = await timeAsync('move_fence_row', () => client.query(
        `SELECT * FROM series_fence_state WHERE series_key = $1 FOR UPDATE`,
        [input.seriesKey],
      ));
      if (!fenceRow.rowCount) {
        return this.#rejectOnly(client, input, 'SERIES_TERMINAL');
      }
      const pre = mapFence(fenceRow.rows[0]);

      if (pre.lastAppliedAdmissionId === input.admissionId) {
        // Never fabricate a lost Celestial receipt from a newer board.
        if (isCelestialRankedRules(challenge.rulesVersion)) throw new Error('CELESTIAL_RECEIPT_MISSING');
        // Already applied via fence but result missing — reconstruct from snapshot.
        const snap = await snapshots.get(
          input.seriesKey,
          input.playerId,
          input.subgameOrdinal,
        );
        const result = freezeAdmissionResult({
          admissionId: input.admissionId,
          playerId: input.playerId,
          seriesKey: input.seriesKey,
          subgameOrdinal: input.subgameOrdinal,
          boardRevision: pre.boardRevision,
          score: pre.score,
          scoreDelta: 0,
          terminal: snap?.status === 'ended',
          terminalReason: snap?.terminalReason ?? null,
          stateHash: snap?.stateHash ?? '',
          writerGeneration: pre.writerGeneration,
          awaitAdvance: pre.status === 'AWAIT_ADVANCE',
          decision: 'apply',
        });
        await this.#writeOutcome(client, input.admissionId, 'applied', result);
        await client.query('COMMIT');
        return { decision: 'apply', result, fence: pre, duplicateReplay: true };
      }

      if (pre.status === 'COMPLETED' || pre.status === 'FORFEITED') {
        return this.#rejectOnly(client, input, 'SERIES_TERMINAL', pre, true);
      }
      if (pre.status === 'AWAIT_ADVANCE') {
        return this.#rejectOnly(client, input, 'POST_TERMINAL', pre, true);
      }
      if (!playWindowAllows(input.trustedReceivedAt, pre.hardCutoffAt)) {
        return this.#rejectOnly(client, input, 'HARD_CUTOFF_EXPIRED', pre, true);
      }
      if (pre.hardCutoffAt && !hardCutoffAllows(adm, input.trustedReceivedAt, pre.hardCutoffAt)) {
        return this.#rejectOnly(client, input, 'HARD_CUTOFF_EXPIRED', pre, true);
      }
      if (input.move.writerGeneration !== pre.writerGeneration) {
        return this.#rejectOnly(client, input, 'NOT_ACTIVE_WRITER', pre, true);
      }
      if (input.move.expectedBoardRevision !== pre.boardRevision) {
        return this.#rejectOnly(client, input, 'STATE_CONFLICT', pre, true);
      }

      const engineMove: Move = {
        offerIndex: input.move.offerIndex,
        tap: { row: input.move.tap[0], column: input.move.tap[1] },
      };

      const history = await timeAsync('move_history_read', () => ledger.list(
        input.seriesKey,
        input.playerId,
        input.subgameOrdinal,
      ));
      const snap = await timeAsync('move_snapshot_read', () => snapshots.get(
        input.seriesKey,
        input.playerId,
        input.subgameOrdinal,
      ));
      // Resolve the shared plan only after authorization, writer/revision checks
      // and under the existing locked transaction. A failed load cannot consume rows.
      const celestialEngine = isCelestialRankedRules(challenge.rulesVersion)
        ? await timeAsync('move_plan_load', () => loadBoundCelestialEngine(client, challenge)) : undefined;
      const prepared = timeSync('engine_replay', () => prepareRankedMove({
        challenge,
        history,
        snapshot: snap,
        move: engineMove,
        ...(celestialEngine ? { celestialEngine } : {}),
      }));
      if (!prepared.ok) {
        if (prepared.reason === 'MOVE_REJECTED' || prepared.reason === 'MOVE_UNSAFE') {
          return this.#rejectOnly(client, input, prepared.reason, pre, true);
        }
        return this.#rejectOnly(client, input, prepared.reason);
      }

      const moveApplied = prepared.applied;
      const afterHash = prepared.afterHash;
      const terminal = moveApplied.finalState.status === 'ended';
      const terminalReason = moveApplied.finalState.terminalReason;
      const nextScore = pre.score + moveApplied.scoreDelta;
      if (!Number.isSafeInteger(nextScore) || nextScore < 0) {
        return this.#rejectOnly(client, input, 'MOVE_UNSAFE', pre, true);
      }

      let nextFence: SeriesFenceState = {
        ...pre,
        boardRevision: pre.boardRevision + 1,
        score: nextScore,
        idleDeadlineAt: refreshIdleDeadlineForResume(
          input.trustedReceivedAt,
          pre.hardCutoffAt,
        ),
        status: terminal ? 'AWAIT_ADVANCE' : pre.status,
        resultsPublished: false,
        lastAppliedAdmissionId: input.admissionId,
      };

      await this.#fault('before_ledger');
      await timeAsync('move_ledger_write', () => ledger.append({
        seriesKey: input.seriesKey,
        playerId: input.playerId,
        subgameOrdinal: input.subgameOrdinal,
        challengeId: challenge.challengeId,
        admissionId: input.admissionId,
        admissionSeq: input.admissionSeq,
        boardRevisionAfter: nextFence.boardRevision,
        move: engineMove,
        scoreDelta: moveApplied.scoreDelta,
        scoreAfter: nextFence.score,
        stateHashBefore: prepared.beforeHash,
        stateHashAfter: afterHash,
        rulesVersion: challenge.rulesVersion,
        trustedReceivedAt: input.trustedReceivedAt,
        terminalAfter: terminal,
        terminalReason,
      }));
      await this.#fault('after_ledger');

      const snapshot: AuthoritativeGameSnapshot = {
        seriesKey: input.seriesKey,
        playerId: input.playerId,
        subgameOrdinal: input.subgameOrdinal,
        challengeId: challenge.challengeId,
        boardRevision: nextFence.boardRevision,
        moveCursor: history.length + 1,
        stateHash: afterHash,
        score: nextFence.score,
        status: terminal ? 'ended' : 'in_progress',
        terminalReason,
        state: moveApplied.finalState,
        ...(prepared.rankedStateJson ? { rankedStateJson: prepared.rankedStateJson } : {}),
        ledgerAdmissionSeq: input.admissionSeq,
        writerGeneration: nextFence.writerGeneration,
        producedByAdmissionId: input.admissionId,
      };

      await this.#fault('before_snapshot');
      await timeAsync('move_snapshot_write', () => snapshots.put(snapshot));
      await this.#fault('after_snapshot');

      await this.#fault('before_fence');
      await timeAsync('move_fence_write', () => client.query(
        `UPDATE series_fence_state SET
           board_revision = $2,
           writer_generation = $3,
           status = $4,
           idle_deadline_at_ms = $5,
           hard_cutoff_at_ms = $6,
           score = $7,
           results_published = $8,
           last_applied_admission_id = $9,
           thinking_extension_consumed = $10
         WHERE series_key = $1`,
        [
          input.seriesKey,
          nextFence.boardRevision,
          nextFence.writerGeneration,
          nextFence.status,
          nextFence.idleDeadlineAt.getTime(),
          nextFence.hardCutoffAt ? nextFence.hardCutoffAt.getTime() : null,
          nextFence.score,
          nextFence.resultsPublished,
          nextFence.lastAppliedAdmissionId,
          nextFence.thinkingExtensionConsumed,
        ],
      ));
      await this.#fault('after_fence');

      let badgeCompletion: {
        playerId: string;
        seriesId: string;
        originalUtcDate: string;
        completedAtMs: number;
      } | null = null;
      const certificateFinalizers: (() => Promise<void>)[] = [];
      if (publisherForMove && terminal && input.subgameOrdinal === 6) {
        const publisher = publisherForMove;
        const published = await timeAsync('publication', () => publisher.publishOnOpenTransaction(
          client,
          {
            seriesId: input.seriesKey,
            playerId: input.playerId,
            writerGeneration: nextFence.writerGeneration,
            commandIdempotencyKey: `h1:${input.admissionId}`,
            event: 'h1_terminal_move',
          },
          candidate ? (finalize) => { certificateFinalizers.push(finalize); } : undefined,
        ));
        if (published.outcome === 'rejected') {
          throw new Error(`F2B_PUBLICATION_REJECTED:${published.reason}`);
        }
        if (published.outcome === 'published') {
          badgeCompletion = {
            playerId: published.playerId,
            seriesId: published.seriesId,
            originalUtcDate: published.originalUtcDate,
            completedAtMs: published.completedAtMs,
          };
        }
        nextFence = {
          ...nextFence,
          status: 'COMPLETED',
          resultsPublished: true,
        };
        await client.query(
          `UPDATE series_fence_state
           SET status = 'COMPLETED', results_published = TRUE
           WHERE series_key = $1`,
          [input.seriesKey],
        );
      }

      const result = freezeAdmissionResult({
        ...(celestialEngine ? { celestialPresentation: timeSync('move_presentation', () => buildCelestialPresentation(celestialEngine, engineMove, prepared)) } : {}),
        admissionId: input.admissionId,
        playerId: input.playerId,
        seriesKey: input.seriesKey,
        subgameOrdinal: input.subgameOrdinal,
        boardRevision: nextFence.boardRevision,
        score: nextFence.score,
        scoreDelta: moveApplied.scoreDelta,
        terminal,
        terminalReason,
        stateHash: afterHash,
        writerGeneration: nextFence.writerGeneration,
        awaitAdvance: nextFence.status === 'AWAIT_ADVANCE',
        decision: 'apply',
      });

      await this.#fault('before_outcome');
      await timeAsync('move_outcome_write', () => this.#writeOutcome(client, input.admissionId, 'applied', result));
      await this.#fault('after_outcome');
      if (deferredForMove && terminal && input.subgameOrdinal===6) {
        // Outcome contains the server-computed terminal receipt and all six
        // proofs are now durable in this still-open canonical transaction.
        // Failure aborts the H1, not merely the job insert.
        if(!celestialEngine || publisherForMove)throw new Error('VERIFICATION_CANDIDATE_UNSUPPORTED');
        if (this.#stagingVerification) {
          this.#stagingVerification.assertFor(this.#pool);
          if (await readOwnedVerificationProtocol(client, input.seriesKey, input.playerId) !== 'deferred_v1')
            throw new Error('VERIFICATION_PROTOCOL_INVALID');
        }
        await enqueueCommittedVerificationCandidate(client,input.seriesKey,input.admissionId);
      }
      if (candidate && badgeCompletion && certificateFinalizers.length !== 1) throw new Error('CERTIFICATE_FINALIZER_REQUIRED');
      for (const finalize of certificateFinalizers) await finalize();

      await this.#fault('before_commit');
      await timeAsync('move_commit', () => client.query('COMMIT'));
      // The durable outcome (including any XP outbox) is committed. Do not
      // reserve a pool slot while post-commit work acquires its own clients.
      release();

      if (this.#faults.afterCommitBeforeResponse) {
        await this.#faults.afterCommitBeforeResponse();
      }

      let progressionAward: ProgressionAwardWire | undefined;
      if (badgeCompletion) {
        const completion = badgeCompletion;
        await timeAsync('post_commit_awards', async () => {
          try {
            await onTournamentSeriesCompleted(this.#pool, completion.playerId, {
              originalUtcDate: completion.originalUtcDate,
              completedAtMs: completion.completedAtMs,
            });
          } catch {
            // Badge reconciliation must not fail committed gameplay.
          }
          try {
            // Outbox is inserted inside F2-B publication TX when publisher is attached.
            const xp = await awardOfficialSeriesXp(
              this.#pool,
              completion.playerId,
              completion.seriesId,
              {
                awardedAtMs: completion.completedAtMs,
                alreadyTrustedPublication: true,
              },
            );
            progressionAward = progressionAwardWire(xp);
          } catch {
            // XP award must not fail committed gameplay; live recovery drains outbox.
          }
        });
      }

      return {
        decision: 'apply',
        result,
        fence: nextFence,
        ...(progressionAward === undefined ? {} : { progressionAward }),
      };
    } catch (err) {
      if (!released) {
        try {
          await client.query('ROLLBACK');
        } catch {
          release(true);
        }
      }
      // Do NOT mark rejected — leave pending so retry can complete atomically.
      // A post-commit fault must not touch the released connection.
      this.#faults.observeTransactionError?.(err);
      throw err;
    } finally {
      release();
    }
  }

  /**
   * Atomically apply a non-move fence mutation + outcome + immutable result.
   */
  async commitFenceMutation(args: {
    seriesKey: string;
    playerId: string;
    subgameOrdinal: number;
    admissionId: string;
    mutate: (
      current: SeriesFenceState,
    ) =>
      | { ok: true; next: SeriesFenceState; resultExtras?: Partial<ImmutableAdmissionResult> }
      | { ok: false; reason: string };
    /** Optional same-TX side effect after fence write (e.g. next-subgame snapshot). */
    afterFence?: (
      client: pg.PoolClient,
      next: SeriesFenceState,
    ) => Promise<void>;
  }): Promise<AdjudicateMoveResult> {
    const client = await timeAsync('pool_acquire', () => this.#pool.connect());
    try {
      await client.query('BEGIN');
      await timeAsync('series_lock_wait', () => lockSeriesForTransaction(client, args.seriesKey));

      const admRes = await timeAsync('fence_admission_row_lock', () => client.query(
        `SELECT outcome, result_json FROM command_admission_journal
         WHERE admission_id = $1 FOR UPDATE`,
        [args.admissionId],
      ));
      if (!admRes.rowCount) {
        await client.query('ROLLBACK');
        return { decision: 'reject', reason: 'SERIES_TERMINAL' };
      }
      if (String(admRes.rows[0].outcome) === 'applied' && admRes.rows[0].result_json) {
        const result = freezeAdmissionResult(
          typeof admRes.rows[0].result_json === 'string'
            ? JSON.parse(admRes.rows[0].result_json)
            : admRes.rows[0].result_json,
        );
        await timeAsync('fence_commit', () => client.query('COMMIT'));
        const fence = await this.#readFence(client, args.seriesKey);
        return { decision: 'apply', result, fence: fence!, duplicateReplay: true };
      }

      const fenceRow = await timeAsync('fence_state_row_lock', () => client.query(
        `SELECT * FROM series_fence_state WHERE series_key = $1 FOR UPDATE`,
        [args.seriesKey],
      ));
      if (!fenceRow.rowCount) {
        await client.query('ROLLBACK');
        return { decision: 'reject', reason: 'SERIES_TERMINAL' };
      }
      const current = mapFence(fenceRow.rows[0]);
      if (current.lastAppliedAdmissionId === args.admissionId) {
        const snapStore = new PostgresAuthoritativeSnapshotStore(client);
        const snap = await snapStore.get(
          args.seriesKey,
          args.playerId,
          args.subgameOrdinal,
        );
        const result = freezeAdmissionResult({
          admissionId: args.admissionId,
          playerId: args.playerId,
          seriesKey: args.seriesKey,
          subgameOrdinal: args.subgameOrdinal,
          boardRevision: current.boardRevision,
          score: current.score,
          scoreDelta: 0,
          terminal: snap?.status === 'ended',
          terminalReason: snap?.terminalReason ?? null,
          stateHash: snap?.stateHash ?? '',
          writerGeneration: current.writerGeneration,
          awaitAdvance: current.status === 'AWAIT_ADVANCE',
          decision: 'apply',
        });
        await timeAsync('fence_outcome_write', () => this.#writeOutcome(client, args.admissionId, 'applied', result));
        await timeAsync('fence_commit', () => client.query('COMMIT'));
        return { decision: 'apply', result, fence: current, duplicateReplay: true };
      }

      const mutated = args.mutate(current);
      if (!mutated.ok) {
        const result = freezeAdmissionResult({
          admissionId: args.admissionId,
          playerId: args.playerId,
          seriesKey: args.seriesKey,
          subgameOrdinal: args.subgameOrdinal,
          boardRevision: current.boardRevision,
          score: current.score,
          scoreDelta: 0,
          terminal: false,
          terminalReason: null,
          stateHash: '',
          writerGeneration: current.writerGeneration,
          awaitAdvance: current.status === 'AWAIT_ADVANCE',
          decision: 'reject',
          rejectReason: mutated.reason,
        });
        await timeAsync('fence_outcome_write', () => this.#writeOutcome(client, args.admissionId, 'rejected', result));
        await timeAsync('fence_commit', () => client.query('COMMIT'));
        return {
          decision: 'reject',
          reason: mutated.reason,
          fence: current,
          result,
        };
      }

      const next = mutated.next;
      await client.query(
        `UPDATE series_fence_state SET
           board_revision = $2,
           writer_generation = $3,
           status = $4,
           idle_deadline_at_ms = $5,
           hard_cutoff_at_ms = $6,
           score = $7,
           results_published = $8,
           last_applied_admission_id = $9,
           thinking_extension_consumed = $10
         WHERE series_key = $1`,
        [
          args.seriesKey,
          next.boardRevision,
          next.writerGeneration,
          next.status,
          next.idleDeadlineAt.getTime(),
          next.hardCutoffAt ? next.hardCutoffAt.getTime() : null,
          next.score,
          next.resultsPublished,
          next.lastAppliedAdmissionId,
          next.thinkingExtensionConsumed,
        ],
      );

      if (args.afterFence) {
        const materialize = args.afterFence;
        await timeAsync('fence_snapshot_materialize', () => materialize(client, next));
      }

      const snapStore = new PostgresAuthoritativeSnapshotStore(client);
      const snap = await snapStore.get(
        args.seriesKey,
        args.playerId,
        args.subgameOrdinal,
      );
      const result = freezeAdmissionResult({
        admissionId: args.admissionId,
        playerId: args.playerId,
        seriesKey: args.seriesKey,
        subgameOrdinal: args.subgameOrdinal,
        boardRevision: next.boardRevision,
        score: next.score,
        scoreDelta: 0,
        terminal: snap?.status === 'ended',
        terminalReason: snap?.terminalReason ?? null,
        stateHash: snap?.stateHash ?? '',
        writerGeneration: next.writerGeneration,
        awaitAdvance: next.status === 'AWAIT_ADVANCE',
        decision: 'apply',
        ...mutated.resultExtras,
      });
      await timeAsync('fence_outcome_write', () => this.#writeOutcome(client, args.admissionId, 'applied', result));
      await timeAsync('fence_commit', () => client.query('COMMIT'));
      return { decision: 'apply', result, fence: next };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async loadAdmissionResult(
    admissionId: string,
  ): Promise<ImmutableAdmissionResult | null> {
    const res = await this.#pool.query(
      `SELECT result_json FROM command_admission_journal WHERE admission_id = $1`,
      [admissionId],
    );
    if (!res.rowCount || res.rows[0].result_json == null) return null;
    const raw = res.rows[0].result_json;
    return freezeAdmissionResult(
      typeof raw === 'string' ? JSON.parse(raw) : raw,
    );
  }

  async #rejectOnly(
    client: pg.PoolClient,
    input: AdjudicateMoveInput,
    reason: string,
    fence?: SeriesFenceState,
    unchanged = true,
  ): Promise<AdjudicateMoveResult> {
    const result = freezeAdmissionResult({
      admissionId: input.admissionId,
      playerId: input.playerId,
      seriesKey: input.seriesKey,
      subgameOrdinal: input.subgameOrdinal,
      boardRevision: fence?.boardRevision ?? 0,
      score: fence?.score ?? 0,
      scoreDelta: 0,
      terminal: false,
      terminalReason: null,
      stateHash: '',
      writerGeneration: fence?.writerGeneration ?? 0,
      awaitAdvance: fence?.status === 'AWAIT_ADVANCE',
      decision: 'reject',
      rejectReason: reason,
    });
    await this.#writeOutcome(client, input.admissionId, 'rejected', result);
    await client.query('COMMIT');
    return {
      decision: 'reject',
      reason,
      fence,
      result,
      ledgerUnchanged: unchanged,
      checkpointUnchanged: unchanged,
    };
  }

  async #writeOutcome(
    client: pg.PoolClient,
    admissionId: string,
    outcome: 'applied' | 'rejected',
    result: ImmutableAdmissionResult,
  ): Promise<void> {
    await client.query(
      `UPDATE command_admission_journal
       SET outcome = $2, result_json = $3::jsonb
       WHERE admission_id = $1 AND outcome = 'pending'`,
      [admissionId, outcome, JSON.stringify(result)],
    );
  }

  async #readFence(
    client: pg.PoolClient,
    seriesKey: string,
  ): Promise<SeriesFenceState | null> {
    const res = await client.query(
      `SELECT * FROM series_fence_state WHERE series_key = $1`,
      [seriesKey],
    );
    if (!res.rowCount) return null;
    return mapFence(res.rows[0]);
  }

  async #fault(point: UowFaultPoint): Promise<void> {
    if (this.#faults.inject) {
      await this.#faults.inject(point);
    }
  }
}

function mapFence(row: Record<string, unknown>): SeriesFenceState {
  return {
    seriesKey: String(row.series_key),
    boardRevision: Number(row.board_revision),
    writerGeneration: Number(row.writer_generation),
    status: String(row.status) as SeriesFenceState['status'],
    idleDeadlineAt: new Date(Number(row.idle_deadline_at_ms)),
    hardCutoffAt:
      row.hard_cutoff_at_ms == null
        ? null
        : new Date(Number(row.hard_cutoff_at_ms)),
    score: Number(row.score),
    resultsPublished: Boolean(row.results_published),
    lastAppliedAdmissionId:
      row.last_applied_admission_id == null
        ? null
        : String(row.last_applied_admission_id),
    thinkingExtensionConsumed: Boolean(row.thinking_extension_consumed),
  };
}

