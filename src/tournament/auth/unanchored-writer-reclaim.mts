/**
 * PZD-55 — verified-account reclaim for legacy unanchored writers.
 *
 * Applies only when original_device_credential_id IS NULL. Never fabricates
 * device proof and never backfills a device anchor onto historical claims.
 * Prior writer session must be revoked or expired; concurrent active writers
 * are rejected. Score, board revision and claim identity are unchanged.
 */
import type pg from 'pg';
import type { VerifiedSession } from './postgres-verified-sessions.mts';
import { seriesAdvisoryKeys } from '../ingress/series-fence.mts';
import { resolveActiveSubgameOrdinal } from '../claims/active-ordinal.mts';
import {
  playWindowAllows,
  refreshIdleDeadlineForResume,
} from '../ingress/types.mts';

export type UnanchoredReclaimStatus =
  | 'SERIES_NOT_OWNED'
  | 'RECOVERY_NOT_ELIGIBLE'
  | 'WRITER_STILL_ACTIVE'
  | 'STALE_WRITER'
  | 'SERIES_TERMINAL'
  | 'HARD_CUTOFF_EXPIRED'
  | 'SERIES_STATE_INCONSISTENT';

export type UnanchoredReclaimResult =
  | {
      ok: true;
      data: {
        seriesId: string;
        writerGeneration: number;
        boardRevision: number;
      };
    }
  | { ok: false; reason: UnanchoredReclaimStatus };

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(reason: UnanchoredReclaimStatus): UnanchoredReclaimResult {
  return { ok: false, reason };
}

function safeTime(ms: unknown): number {
  const n = Number(ms);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('RECLAIM_CLOCK_INVALID');
  return n;
}

async function dbNow(client: pg.PoolClient): Promise<number> {
  const q = await client.query(
    'SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms',
  );
  return safeTime(q.rows[0]?.ms);
}

export class PostgresUnanchoredWriterReclaim {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async reclaim(args: {
    session: VerifiedSession;
    seriesId: string;
  }): Promise<UnanchoredReclaimResult> {
    if (!UUID.test(args.seriesId)) return fail('SERIES_NOT_OWNED');
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const [k1, k2] = seriesAdvisoryKeys(args.seriesId);
      await client.query('SELECT pg_advisory_xact_lock($1,$2)', [k1, k2]);
      const now = await dbNow(client);

      const writer = await client.query(
        `SELECT w.session_id, w.player_id, w.writer_generation,
                w.original_device_credential_id,
                s.expires_at_ms, s.revoked_at_ms
         FROM tournament_series_writer w
         JOIN tournament_daily_claim c ON c.series_id::text = w.series_key
         JOIN tournament_auth_session s ON s.session_id = w.session_id
         WHERE w.series_key = $1 AND w.player_id = $2 AND c.player_id = $2::text
         FOR UPDATE OF w`,
        [args.seriesId, args.session.playerId],
      );
      if (writer.rowCount !== 1) {
        await client.query('ROLLBACK');
        return fail('SERIES_NOT_OWNED');
      }
      const w = writer.rows[0];
      // Anchored claims must use same-device cryptographic recovery.
      if (w.original_device_credential_id != null) {
        await client.query('ROLLBACK');
        return fail('RECOVERY_NOT_ELIGIBLE');
      }
      if (w.session_id === args.session.sessionId) {
        const same = await client.query(
          `SELECT board_revision, status, idle_deadline_at_ms, hard_cutoff_at_ms
           FROM series_fence_state WHERE series_key = $1 FOR UPDATE`,
          [args.seriesId],
        );
        if (same.rowCount !== 1) {
          await client.query('ROLLBACK');
          return fail('SERIES_STATE_INCONSISTENT');
        }
        const s = same.rows[0];
        if (s.status === 'COMPLETED' || s.status === 'FORFEITED') {
          await client.query('ROLLBACK');
          return fail('SERIES_TERMINAL');
        }
        const hardCutoffAt =
          s.hard_cutoff_at_ms == null
            ? null
            : new Date(safeTime(s.hard_cutoff_at_ms));
        if (!playWindowAllows(new Date(now), hardCutoffAt)) {
          await client.query('ROLLBACK');
          return fail('HARD_CUTOFF_EXPIRED');
        }
        // Same-session resume after soft idle: refresh deadline, keep writer.
        if (now > safeTime(s.idle_deadline_at_ms)) {
          const nextIdle = refreshIdleDeadlineForResume(
            new Date(now),
            hardCutoffAt,
          );
          await client.query(
            `UPDATE series_fence_state SET idle_deadline_at_ms = $2
             WHERE series_key = $1`,
            [args.seriesId, nextIdle.getTime()],
          );
        }
        await client.query('COMMIT');
        return {
          ok: true,
          data: {
            seriesId: args.seriesId,
            writerGeneration: Number(w.writer_generation),
            boardRevision: Number(s.board_revision ?? 0),
          },
        };
      }
      if (
        w.revoked_at_ms === null &&
        safeTime(w.expires_at_ms) > now
      ) {
        await client.query('ROLLBACK');
        return fail('WRITER_STILL_ACTIVE');
      }

      // Lock the caller session so concurrent revoke/expiry cannot race the
      // eligibility check before writer rebinding commits.
      const active = await client.query(
        `SELECT device_id, revoked_at_ms, expires_at_ms
         FROM tournament_auth_session
         WHERE session_id = $1 AND player_id = $2
         FOR UPDATE`,
        [args.session.sessionId, args.session.playerId],
      );
      if (
        active.rowCount !== 1 ||
        active.rows[0].revoked_at_ms !== null ||
        safeTime(active.rows[0].expires_at_ms) <= now
      ) {
        await client.query('ROLLBACK');
        return fail('RECOVERY_NOT_ELIGIBLE');
      }

      const claim = await client.query(
        `SELECT status FROM tournament_daily_claim
         WHERE series_id = $1 AND player_id = $2`,
        [args.seriesId, args.session.playerId],
      );
      if (
        claim.rowCount !== 1 ||
        !['ACTIVE', 'AWAIT_ADVANCE'].includes(String(claim.rows[0].status))
      ) {
        await client.query('ROLLBACK');
        return fail('SERIES_NOT_OWNED');
      }

      const fence = await client.query(
        `SELECT * FROM series_fence_state WHERE series_key = $1 FOR UPDATE`,
        [args.seriesId],
      );
      if (fence.rowCount !== 1) {
        await client.query('ROLLBACK');
        return fail('SERIES_STATE_INCONSISTENT');
      }
      const f = fence.rows[0];
      if (f.status === 'COMPLETED' || f.status === 'FORFEITED') {
        await client.query('ROLLBACK');
        return fail('SERIES_TERMINAL');
      }
      const hardCutoffAt =
        f.hard_cutoff_at_ms == null
          ? null
          : new Date(safeTime(f.hard_cutoff_at_ms));
      if (!playWindowAllows(new Date(now), hardCutoffAt)) {
        await client.query('ROLLBACK');
        return fail('HARD_CUTOFF_EXPIRED');
      }
      const expectedGeneration = Number(w.writer_generation);
      if (Number(f.writer_generation) !== expectedGeneration) {
        await client.query('ROLLBACK');
        return fail('SERIES_STATE_INCONSISTENT');
      }

      let ordinal: number;
      try {
        ordinal = await resolveActiveSubgameOrdinal(
          client,
          args.seriesId,
          args.session.playerId,
        );
      } catch {
        await client.query('ROLLBACK');
        return fail('SERIES_STATE_INCONSISTENT');
      }

      const generation = expectedGeneration + 1;
      const nextIdle = refreshIdleDeadlineForResume(
        new Date(now),
        hardCutoffAt,
      );
      const updatedWriter = await client.query(
        `UPDATE tournament_series_writer
         SET session_id = $2, device_id = $3, writer_generation = $4,
             updated_at_ms = $5
         WHERE series_key = $1 AND writer_generation = $6
           AND original_device_credential_id IS NULL`,
        [
          args.seriesId,
          args.session.sessionId,
          active.rows[0].device_id,
          generation,
          now,
          expectedGeneration,
        ],
      );
      const updatedFence = await client.query(
        `UPDATE series_fence_state
         SET writer_generation = $2, idle_deadline_at_ms = $4
         WHERE series_key = $1 AND writer_generation = $3`,
        [args.seriesId, generation, expectedGeneration, nextIdle.getTime()],
      );
      const updatedSnapshot = await client.query(
        `UPDATE authoritative_game_snapshot SET writer_generation = $4
         WHERE series_key = $1 AND player_id = $2 AND subgame_ordinal = $3
           AND writer_generation = $5`,
        [
          args.seriesId,
          args.session.playerId,
          ordinal,
          generation,
          expectedGeneration,
        ],
      );
      if (
        updatedWriter.rowCount !== 1 ||
        updatedFence.rowCount !== 1 ||
        updatedSnapshot.rowCount !== 1
      ) {
        throw new Error('RECLAIM_INTEGRITY');
      }
      await client.query('COMMIT');
      return {
        ok: true,
        data: {
          seriesId: args.seriesId,
          writerGeneration: generation,
          boardRevision: Number(f.board_revision),
        },
      };
    } catch {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      return fail('RECOVERY_NOT_ELIGIBLE');
    } finally {
      client.release();
    }
  }
}
