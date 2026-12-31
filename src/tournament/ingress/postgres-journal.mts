import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { timeAsync } from '../../diagnostics/request-performance.mts';
import type { ImmutableAdmissionResult } from '../adjudication/admission-result.mts';
import type { IngressClock } from './clock.mts';
import type { AdmissionJournal } from './journal.mts';
import { hasOwnedDailyClaim, lockSeriesForTransaction, lockWeeklySettlement, seriesAdvisoryKeys } from './series-fence.mts';
import type {
  AdmitCommandInput,
  AdmitResult,
  AdmittedCommand,
  CommandOutcomeStatus,
} from './types.mts';

export const ADMISSION_JOURNAL_DDL = `
CREATE TABLE IF NOT EXISTS command_admission_journal (
  admission_id UUID PRIMARY KEY,
  series_key TEXT NOT NULL,
  player_id TEXT NOT NULL,
  command_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  -- Epoch milliseconds: preserves exclusive deadline-1ms proofs (no timestamptz truncation).
  trusted_received_at_ms BIGINT NOT NULL,
  -- PostgreSQL clock captured under the series lock. FINAL compares this
  -- value, not the process clock, when deciding the Monday cutoff.
  db_trusted_received_at_ms BIGINT NULL,
  admission_seq BIGINT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending',
  expected_board_revision BIGINT NULL,
  writer_generation BIGINT NULL,
  -- Legacy columns retained for migration compatibility; never authorize
  -- client score/completion (always NULL/FALSE on insert).
  score_delta BIGINT NULL,
  completes_series BOOLEAN NOT NULL DEFAULT FALSE,
  result_json JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (series_key, player_id, idempotency_key),
  UNIQUE (series_key, admission_seq)
);

CREATE INDEX IF NOT EXISTS command_admission_journal_pending_idx
  ON command_admission_journal (series_key, trusted_received_at_ms)
  WHERE outcome = 'pending';
`;

export { seriesAdvisoryKeys };

/**
 * PostgreSQL-backed durable ingress journal.
 * trusted_received_at_ms is captured under a per-series advisory lock inside the
 * admission transaction — never replaced by lock/commit time at adjudication.
 */
export class PostgresAdmissionJournal implements AdmissionJournal {
  readonly #pool: pg.Pool;
  readonly #clock: IngressClock;

  constructor(pool: pg.Pool, clock: IngressClock) {
    this.#pool = pool;
    this.#clock = clock;
  }

  async migrate(): Promise<void> {
    await this.#pool.query(ADMISSION_JOURNAL_DDL);
    await this.#pool.query(
      `ALTER TABLE command_admission_journal
       ADD COLUMN IF NOT EXISTS result_json JSONB NULL`,
    );
    await this.#pool.query(
      `ALTER TABLE command_admission_journal
       ADD COLUMN IF NOT EXISTS db_trusted_received_at_ms BIGINT NULL`,
    );
  }

  async admit(input: AdmitCommandInput): Promise<AdmitResult> {
    const admissionId = randomUUID();
    let client: pg.PoolClient | null = null;
    try {
      const active = await timeAsync('admission_pool_acquire', () => this.#pool.connect());
      client = active;
      await client.query('BEGIN');
      const ownedMove = input.commandType === 'move' &&
        await hasOwnedDailyClaim(active, input.seriesKey, input.playerId);
      if (!ownedMove) {
        await timeAsync('admission_weekly_lock_wait', () => lockWeeklySettlement(active));
      }
      await timeAsync('admission_series_lock_wait', () => lockSeriesForTransaction(active, input.seriesKey));
      if (ownedMove && !await hasOwnedDailyClaim(active, input.seriesKey, input.playerId)) {
        throw new Error('CLAIM_IDENTITY_CHANGED');
      }

      const existing = await timeAsync('admission_lookup', () => active.query(
        `SELECT * FROM command_admission_journal
         WHERE series_key = $1 AND player_id = $2 AND idempotency_key = $3`,
        [input.seriesKey, input.playerId, input.idempotencyKey],
      ));

      if (existing.rowCount && existing.rows[0]) {
        await timeAsync('admission_commit', () => active.query('COMMIT'));
        const row = this.#map(existing.rows[0]);
        const outcome = String(existing.rows[0].outcome) as CommandOutcomeStatus;
        if (row.payloadHash !== input.payloadHash) {
          return {
            ok: false,
            reason: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
            existing: row,
            outcome,
          };
        }
        return {
          ok: true,
          command: { ...row, status: 'duplicate' },
          outcome,
        };
      }

      // Process-clock receipt stays the idle-deadline stamp. The PostgreSQL
      // clock is the cutoff stamp, taken under the same series lock so a
      // settlement transaction that already holds the lock cannot miss it.
      const trustedReceivedAt = this.#clock.now();
      const dbTime = await timeAsync('admission_clock', () => active.query(
        `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
      ));
      const dbTrustedReceivedAtMs = Number(dbTime.rows[0]?.ms);
      if (!Number.isSafeInteger(dbTrustedReceivedAtMs)) {
        throw new Error('UNCERTAIN_TIMESTAMP');
      }

      const seqRes = await timeAsync('admission_sequence', () => active.query(
        `SELECT COALESCE(MAX(admission_seq), 0) + 1 AS next_seq
         FROM command_admission_journal WHERE series_key = $1`,
        [input.seriesKey],
      ));
      const admissionSeq = Number(seqRes.rows[0].next_seq);

      await timeAsync('admission_insert', () => active.query(
        `INSERT INTO command_admission_journal (
           admission_id, series_key, player_id, command_type,
           idempotency_key, payload_hash, trusted_received_at_ms,
           db_trusted_received_at_ms, admission_seq, outcome,
           expected_board_revision, writer_generation,
           score_delta, completes_series
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11,NULL,FALSE)`,
        [
          admissionId,
          input.seriesKey,
          input.playerId,
          input.commandType,
          input.idempotencyKey,
          input.payloadHash,
          trustedReceivedAt.getTime(),
          dbTrustedReceivedAtMs,
          admissionSeq,
          input.expectedBoardRevision ?? null,
          input.writerGeneration ?? null,
        ],
      ));

      await timeAsync('admission_commit', () => active.query('COMMIT'));
      return {
        ok: true,
        command: {
          admissionId,
          seriesKey: input.seriesKey,
          playerId: input.playerId,
          commandType: input.commandType,
          idempotencyKey: input.idempotencyKey,
          payloadHash: input.payloadHash,
          trustedReceivedAt,
          admissionSeq,
          status: 'admitted',
          expectedBoardRevision: input.expectedBoardRevision,
          writerGeneration: input.writerGeneration,
        },
        outcome: 'pending',
      };
    } catch {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // ignore
        }
      }
      // Fail closed: no fabricated admission (X-01 A).
      return { ok: false, reason: 'INGRESS_UNAVAILABLE' };
    } finally {
      client?.release();
    }
  }

  async getByIdempotency(
    seriesKey: string,
    playerId: string,
    idempotencyKey: string,
  ): Promise<AdmittedCommand | null> {
    const res = await this.#pool.query(
      `SELECT * FROM command_admission_journal
       WHERE series_key = $1 AND player_id = $2 AND idempotency_key = $3`,
      [seriesKey, playerId, idempotencyKey],
    );
    if (!res.rowCount) return null;
    return this.#map(res.rows[0]);
  }

  async getOutcome(admissionId: string): Promise<CommandOutcomeStatus> {
    const res = await this.#pool.query(
      `SELECT outcome FROM command_admission_journal WHERE admission_id = $1`,
      [admissionId],
    );
    if (!res.rowCount) return 'unknown';
    return String(res.rows[0].outcome) as CommandOutcomeStatus;
  }

  async maxAdmissionSeq(seriesKey: string): Promise<number> {
    const res = await this.#pool.query(
      `SELECT COALESCE(MAX(admission_seq), 0) AS m
       FROM command_admission_journal WHERE series_key = $1`,
      [seriesKey],
    );
    return Number(res.rows[0].m);
  }

  async listEligiblePending(
    seriesKey: string,
    cutoffExclusive: Date,
  ): Promise<AdmittedCommand[]> {
    const res = await this.#pool.query(
      `SELECT * FROM command_admission_journal
       WHERE series_key = $1
         AND outcome = 'pending'
         AND trusted_received_at_ms < $2
       ORDER BY admission_seq ASC`,
      [seriesKey, cutoffExclusive.getTime()],
    );
    return res.rows.map((row) => this.#map(row));
  }

  async listEligiblePendingForSeries(
    seriesKeys: string[],
    cutoffExclusive: Date,
  ): Promise<AdmittedCommand[]> {
    if (seriesKeys.length === 0) return [];
    const res = await this.#pool.query(
      `SELECT * FROM command_admission_journal
       WHERE series_key = ANY($1::text[])
         AND outcome = 'pending'
         AND trusted_received_at_ms < $2
       ORDER BY series_key ASC, admission_seq ASC`,
      [seriesKeys, cutoffExclusive.getTime()],
    );
    return res.rows.map((row) => this.#map(row));
  }

  async markOutcome(
    admissionId: string,
    outcome: 'applied' | 'rejected' | 'pending',
  ): Promise<boolean> {
    if (outcome === 'pending') {
      const res = await this.#pool.query(
        `UPDATE command_admission_journal SET outcome = 'pending' WHERE admission_id = $1`,
        [admissionId],
      );
      return (res.rowCount ?? 0) > 0;
    }
    const res = await this.#pool.query(
      `UPDATE command_admission_journal
       SET outcome = $2
       WHERE admission_id = $1 AND outcome = 'pending'`,
      [admissionId, outcome],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async markOutcomeWithResult(
    admissionId: string,
    outcome: 'applied' | 'rejected',
    result: ImmutableAdmissionResult,
  ): Promise<boolean> {
    const res = await this.#pool.query(
      `UPDATE command_admission_journal
       SET outcome = $2, result_json = $3::jsonb
       WHERE admission_id = $1 AND outcome = 'pending'`,
      [admissionId, outcome, JSON.stringify(result)],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getResult(
    admissionId: string,
  ): Promise<ImmutableAdmissionResult | null> {
    const res = await this.#pool.query(
      `SELECT result_json FROM command_admission_journal WHERE admission_id = $1`,
      [admissionId],
    );
    if (!res.rowCount || res.rows[0].result_json == null) return null;
    const raw = res.rows[0].result_json;
    return typeof raw === 'string' ? JSON.parse(raw) : { ...raw };
  }

  /**
   * Count eligible pending rows using an existing connection (for atomic forfeit).
   */
  async countEligiblePendingOn(
    db: pg.Pool | pg.PoolClient,
    seriesKey: string,
    cutoffExclusive: Date,
  ): Promise<number> {
    const res = await db.query(
      `SELECT COUNT(*)::int AS c FROM command_admission_journal
       WHERE series_key = $1
         AND outcome = 'pending'
         AND trusted_received_at_ms < $2`,
      [seriesKey, cutoffExclusive.getTime()],
    );
    return Number(res.rows[0].c);
  }

  #map(row: Record<string, unknown>): AdmittedCommand {
    return {
      admissionId: String(row.admission_id),
      seriesKey: String(row.series_key),
      playerId: String(row.player_id),
      commandType: row.command_type as AdmittedCommand['commandType'],
      idempotencyKey: String(row.idempotency_key),
      payloadHash: String(row.payload_hash),
      trustedReceivedAt: new Date(Number(row.trusted_received_at_ms)),
      admissionSeq: Number(row.admission_seq),
      status: 'admitted',
      expectedBoardRevision:
        row.expected_board_revision == null
          ? undefined
          : Number(row.expected_board_revision),
      writerGeneration:
        row.writer_generation == null
          ? undefined
          : Number(row.writer_generation),
    };
  }
}
