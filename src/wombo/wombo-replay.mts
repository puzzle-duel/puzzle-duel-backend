import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';

import {
  WOMBO_GENERATOR_ID,
  WOMBO_RULESET_ID,
  WOMBO_RULESET_VERSION,
  WOMBO_XP_DELTA,
  generateWomboChallenge,
  profileById,
  replayWomboMoves,
  stateWire,
  type WomboState,
} from '../engine/wombo/wombo-engine.mts';
import type { Move } from '../engine/core001v3/types.mts';
import {
  frameTierForLevel,
  levelForXp,
  snapshotForXp,
} from '../tournament/progression/progression-math.mts';
import { playerProgressionEnabled } from '../tournament/progression/progression-flag.mts';
import {
  progressionAdvisoryKeys,
  progressionSchemaPresent,
  progressionSourceAdvisoryKeys,
} from '../tournament/progression/progression-awards.mts';

const COMPLETION_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export type WomboReplayRequest = Readonly<{
  completionId: string;
  seed: number;
  rulesetId: string;
  rulesetVersion: number;
  generatorId: string;
  profileId: string;
  moves: readonly Move[];
  claimedScore: number;
  claimedBonusMoves: number;
}>;

export type WomboReplayVerdict =
  | Readonly<{
      ok: true;
      state: WomboState;
      score: number;
      bonusMoves: number;
    }>
  | Readonly<{ ok: false; error: string }>;

export function parseWomboReplayRequest(body: unknown): WomboReplayRequest | null {
  if (body == null || typeof body !== 'object') return null;
  const value = body as Record<string, unknown>;
  if (typeof value.completionId !== 'string' || !COMPLETION_ID.test(value.completionId)) {
    return null;
  }
  if (!Number.isInteger(value.seed) || (value.seed as number) < 0 || (value.seed as number) > 0xffffffff) {
    return null;
  }
  if (value.rulesetId !== WOMBO_RULESET_ID || value.rulesetVersion !== WOMBO_RULESET_VERSION) {
    return null;
  }
  if (value.generatorId !== WOMBO_GENERATOR_ID) return null;
  if (typeof value.profileId !== 'string' || profileById(value.profileId) == null) return null;
  if (!Array.isArray(value.moves) || value.moves.length > 80) return null;
  const moves: Move[] = [];
  for (const item of value.moves) {
    if (item == null || typeof item !== 'object') return null;
    const move = item as Record<string, unknown>;
    const tap = move.tap as Record<string, unknown> | undefined;
    if (move.offerIndex !== 0 && move.offerIndex !== 1 && move.offerIndex !== 2) return null;
    if (tap == null || !Number.isInteger(tap.row) || !Number.isInteger(tap.column)) return null;
    moves.push({
      offerIndex: move.offerIndex,
      tap: { row: tap.row as number, column: tap.column as number },
    });
  }
  if (!Number.isInteger(value.claimedScore) || !Number.isInteger(value.claimedBonusMoves)) {
    return null;
  }
  return {
    completionId: value.completionId,
    seed: value.seed as number,
    rulesetId: value.rulesetId,
    rulesetVersion: value.rulesetVersion as number,
    generatorId: value.generatorId,
    profileId: value.profileId,
    moves,
    claimedScore: value.claimedScore as number,
    claimedBonusMoves: value.claimedBonusMoves as number,
  };
}

export function verifyWomboReplay(request: WomboReplayRequest): WomboReplayVerdict {
  const profile = profileById(request.profileId);
  if (profile == null) return { ok: false, error: 'WOMBO_PROFILE_UNKNOWN' };
  let start: WomboState;
  try {
    start = generateWomboChallenge(request.seed, profile);
  } catch {
    return { ok: false, error: 'WOMBO_GENERATION_FAILED' };
  }
  if (start.rulesetId !== request.rulesetId || start.generatorId !== request.generatorId) {
    return { ok: false, error: 'WOMBO_VERSION_MISMATCH' };
  }
  let replayed: ReturnType<typeof replayWomboMoves>;
  try {
    replayed = replayWomboMoves(request.seed, request.moves, profile);
  } catch {
    return { ok: false, error: 'WOMBO_GENERATION_FAILED' };
  }
  if (!replayed.ok) return { ok: false, error: 'WOMBO_REPLAY_REJECTED' };
  if (replayed.state.status !== 'ended') return { ok: false, error: 'WOMBO_GAME_INCOMPLETE' };
  if (
    replayed.state.score !== request.claimedScore ||
    replayed.state.bonusMovesGranted !== request.claimedBonusMoves
  ) {
    return { ok: false, error: 'WOMBO_SCORE_MISMATCH' };
  }
  return {
    ok: true,
    state: replayed.state,
    score: replayed.state.score,
    bonusMoves: replayed.state.bonusMovesGranted,
  };
}

type StoredCompletion = Readonly<{
  playerId: string;
  payload: string;
  score: number;
  bonusMoves: number;
  xpGranted: boolean;
}>;

export class MemoryWomboCompletionStore {
  readonly #rows = new Map<string, StoredCompletion>();

  get(completionId: string): StoredCompletion | undefined {
    return this.#rows.get(completionId);
  }

  put(completionId: string, row: StoredCompletion): 'inserted' | 'duplicate' | 'conflict' {
    const existing = this.#rows.get(completionId);
    if (existing == null) {
      this.#rows.set(completionId, row);
      return 'inserted';
    }
    if (existing.playerId === row.playerId && existing.payload === row.payload) return 'duplicate';
    return 'conflict';
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 32_768) throw new Error('BODY_TOO_LARGE');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return null;
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

async function awardWomboXp(
  pool: pg.Pool,
  playerId: string,
  completionId: string,
): Promise<boolean> {
  if (!playerProgressionEnabled()) return false;
  if (!(await progressionSchemaPresent(pool))) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sourceLock = progressionSourceAdvisoryKeys('wombo_completion', completionId);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', sourceLock);
    const existing = await client.query<{ player_id: string }>(
      `SELECT player_id FROM player_progression_award
       WHERE source_type = 'wombo_completion' AND source_id = $1`,
      [completionId],
    );
    if (existing.rows[0] != null) {
      await client.query('COMMIT');
      return existing.rows[0].player_id === playerId;
    }
    // Same player lock as Tournament awards, including the first XP row.
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', progressionAdvisoryKeys(playerId));
    const before = await client.query<{ xp: string | number; revision: string | number }>(
      `SELECT xp, revision FROM player_progression WHERE player_id = $1 FOR UPDATE`,
      [playerId],
    );
    const previousXp = Number(before.rows[0]?.xp ?? 0);
    if (!Number.isSafeInteger(previousXp + WOMBO_XP_DELTA)) {
      throw new Error('PROGRESSION_AWARD_OVERFLOW');
    }
    const previousLevel = levelForXp(previousXp);
    const next = snapshotForXp(previousXp + WOMBO_XP_DELTA);
    const revision = Number(before.rows[0]?.revision ?? 0) + 1;
    const inserted = await client.query(
      `INSERT INTO player_progression_award
         (source_type, source_id, player_id, rule_version, xp_delta,
          previous_level, awarded_level, levels_gained, awarded_total_xp,
          awarded_revision, frame_tier, awarded_at_ms, provenance)
       VALUES ('wombo_completion', $1, $2, 'progression-001.v1', $3, $4, $5, $6, $7, $8, $9, $10, 'server_award')
       ON CONFLICT (source_type, source_id) DO NOTHING
       RETURNING source_id`,
      [
        completionId,
        playerId,
        WOMBO_XP_DELTA,
        previousLevel,
        next.level,
        Math.max(0, next.level - previousLevel),
        previousXp + WOMBO_XP_DELTA,
        revision,
        frameTierForLevel(next.level),
        Date.now(),
      ],
    );
    if ((inserted.rowCount ?? 0) === 0) {
      await client.query('COMMIT');
      return true;
    }
    await client.query(
      `INSERT INTO player_progression
         (player_id, xp, rule_version, revision, created_at_ms, updated_at_ms)
       VALUES ($1, $2, 'progression-001.v1', 1, $3, $3)
       ON CONFLICT (player_id) DO UPDATE SET
         xp = player_progression.xp + EXCLUDED.xp,
         revision = player_progression.revision + 1,
         updated_at_ms = EXCLUDED.updated_at_ms`,
      [playerId, WOMBO_XP_DELTA, Date.now()],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  } finally {
    client.release();
  }
}

export function createWomboReplayHandler(args: {
  pool: pg.Pool;
}) {
  return async (req: IncomingMessage, res: ServerResponse, playerId: string): Promise<void> => {
    const reply = (status: number, data: object) => {
      res.writeHead(status);
      res.end(JSON.stringify(data));
    };
    if (req.method !== 'POST') {
      reply(405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    let body: unknown;
    try {
      body = await readBody(req);
    } catch {
      reply(400, { error: 'MALFORMED_REQUEST' });
      return;
    }
    const request = parseWomboReplayRequest(body);
    if (request == null) {
      reply(400, { error: 'WOMBO_REQUEST_INVALID' });
      return;
    }
    const verdict = verifyWomboReplay(request);
    if (!verdict.ok) {
      reply(409, { error: verdict.error });
      return;
    }
    const payload = JSON.stringify({
      seed: request.seed,
      profileId: request.profileId,
      moves: request.moves,
      score: verdict.score,
      bonusMoves: verdict.bonusMoves,
    });
    let stored: 'inserted' | 'duplicate' | 'conflict';
    try {
      const digest = createHash('sha256').update(payload).digest('hex');
      const inserted = await args.pool.query(
        `INSERT INTO wombo_completion
           (completion_id, player_id, payload_digest, score, bonus_moves, ruleset_id, generator_id, created_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (completion_id) DO NOTHING
         RETURNING completion_id`,
        [
          request.completionId,
          playerId,
          digest,
          verdict.score,
          verdict.bonusMoves,
          request.rulesetId,
          request.generatorId,
          Date.now(),
        ],
      );
      if ((inserted.rowCount ?? 0) === 0) {
        const existing = await args.pool.query<{ player_id: string; payload_digest: string }>(
          `SELECT player_id, payload_digest FROM wombo_completion WHERE completion_id = $1`,
          [request.completionId],
        );
        const row = existing.rows[0];
        stored =
          row != null && row.player_id === playerId && row.payload_digest === digest
            ? 'duplicate'
            : 'conflict';
      } else {
        stored = 'inserted';
      }
    } catch {
      // No durable receipt, no accepted completion and no XP.
      reply(503, { error: 'SCHEMA_NOT_READY' });
      return;
    }
    if (stored === 'conflict') {
      reply(409, { error: 'IDEMPOTENCY_PAYLOAD_CONFLICT' });
      return;
    }
    let xpGranted = false;
    try {
      xpGranted = await awardWomboXp(args.pool, playerId, request.completionId);
    } catch {
      // A retry with the same completion ID may finish the durable award.
      reply(503, { error: 'SCHEMA_NOT_READY' });
      return;
    }
    reply(stored === 'duplicate' ? 200 : 201, {
      verified: true,
      duplicate: stored === 'duplicate',
      score: verdict.score,
      bonusMoves: verdict.bonusMoves,
      xpDelta: xpGranted ? WOMBO_XP_DELTA : 0,
      xpGranted,
      state: stateWire(verdict.state),
    });
  };
}
