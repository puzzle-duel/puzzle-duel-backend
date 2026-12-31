import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';

import {
  WOMBO_GENERATOR_ID,
  WOMBO_SHARED_GENERATOR_ID,
  WOMBO_FINAL_GENERATOR_ID,
  WOMBO_FINAL_RULESET_ID,
  WOMBO_FINAL_RULESET_VERSION,
  WOMBO_EXTENDED_RULESET_ID,
  WOMBO_EXTENDED_RULESET_VERSION,
  WOMBO_FINAL_PROFILE,
  WOMBO_SHARED_RULESET_ID,
  WOMBO_SHARED_RULESET_VERSION,
  WOMBO_FUTURE_PIECE_COUNT,
  WOMBO_RULESET_ID,
  WOMBO_RULESET_VERSION,
  WOMBO_XP_DELTA,
  profileById,
  replayWomboMoves,
  replaySharedWomboCelestial,
  replayFinalWomboCelestial,
  stateWire,
  type WomboState,
} from '../engine/wombo/wombo-engine.mts';
import type { Move } from '../engine/core001v3/types.mts';
import {
  frameTierForLevel,
  levelForXp,
  snapshotForXp,
  PROGRESSION_RULE_VERSION,
} from '../tournament/progression/progression-math.mts';
import { playerProgressionEnabled } from '../tournament/progression/progression-flag.mts';
import {
  progressionAdvisoryKeys,
  progressionSchemaPresent,
  progressionSourceAdvisoryKeys,
} from '../tournament/progression/progression-awards.mts';

const COMPLETION_ID = /^[A-Za-z0-9._:-]{8,128}$/;
const MAX_STORED_INT = 2147483647;
function supportedEpoch(value: { rulesetId?: unknown; rulesetVersion?: unknown; generatorId?: unknown }): 'legacy' | 'shared' | 'final' | 'extended' | null {
  if (value.rulesetId === WOMBO_RULESET_ID && value.rulesetVersion === WOMBO_RULESET_VERSION && value.generatorId === WOMBO_GENERATOR_ID) return 'legacy';
  if (value.rulesetId === WOMBO_SHARED_RULESET_ID && value.rulesetVersion === WOMBO_SHARED_RULESET_VERSION && value.generatorId === WOMBO_SHARED_GENERATOR_ID) return 'shared';
  if (value.rulesetId === WOMBO_FINAL_RULESET_ID && value.rulesetVersion === WOMBO_FINAL_RULESET_VERSION && value.generatorId === WOMBO_FINAL_GENERATOR_ID) return 'final';
  if (value.rulesetId === WOMBO_EXTENDED_RULESET_ID && value.rulesetVersion === WOMBO_EXTENDED_RULESET_VERSION && value.generatorId === WOMBO_FINAL_GENERATOR_ID) return 'extended';
  return null;
}
function validCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 8;
}
function validStoredInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_STORED_INT;
}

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
  const epoch = supportedEpoch({ rulesetId: value.rulesetId, rulesetVersion: value.rulesetVersion, generatorId: value.generatorId });
  if (epoch == null) return null;
  if (typeof value.profileId !== 'string' || ((epoch === 'final' || epoch === 'extended') ? value.profileId !== WOMBO_FINAL_PROFILE.id : profileById(value.profileId) == null)) return null;
  // Shared flow has 3 initial offers plus a finite 96-piece refill stream.
  const maxMoves = epoch !== 'legacy' ? WOMBO_FUTURE_PIECE_COUNT + 3 : 80;
  if (!Array.isArray(value.moves) || value.moves.length === 0 || value.moves.length > maxMoves) return null;
  const moves: Move[] = [];
  for (const item of value.moves) {
    if (item == null || typeof item !== 'object') return null;
    const move = item as Record<string, unknown>;
    if (move.offerIndex !== 0 && move.offerIndex !== 1 && move.offerIndex !== 2) return null;
    let row: unknown;
    let column: unknown;
    if (Array.isArray(move.tap) && move.tap.length === 2) {
      [row, column] = move.tap;
    } else if (epoch === 'legacy' && move.tap != null && typeof move.tap === 'object' && !Array.isArray(move.tap)) {
      // Preserve the previously published v1 request representation.
      ({ row, column } = move.tap as Record<string, unknown>);
    } else {
      return null;
    }
    if (!validCoordinate(row) || !validCoordinate(column)) return null;
    moves.push({ offerIndex: move.offerIndex, tap: { row, column } });
  }
  if (!validStoredInt(value.claimedScore) || !validStoredInt(value.claimedBonusMoves)) return null;
  return {
    completionId: value.completionId,
    seed: value.seed as number,
    rulesetId: value.rulesetId as string,
    rulesetVersion: value.rulesetVersion as number,
    generatorId: value.generatorId as string,
    profileId: value.profileId,
    moves,
    claimedScore: value.claimedScore as number,
    claimedBonusMoves: value.claimedBonusMoves as number,
  };
}

export function verifyWomboReplay(request: WomboReplayRequest): WomboReplayVerdict {
  const epoch = supportedEpoch(request);
  if (epoch == null) return { ok: false, error: 'WOMBO_VERSION_MISMATCH' };
  const profile = epoch === 'final' || epoch === 'extended'
    ? (request.profileId === WOMBO_FINAL_PROFILE.id ? WOMBO_FINAL_PROFILE : null)
    : profileById(request.profileId);
  if (profile == null) return { ok: false, error: 'WOMBO_PROFILE_UNKNOWN' };
  let state: WomboState;
  try {
    if (epoch !== 'legacy') {
      const replay = epoch === 'final' || epoch === 'extended' ? replayFinalWomboCelestial(request.seed, request.moves, epoch === 'extended')
        : replaySharedWomboCelestial(request.seed, request.moves, profile);
      if (!replay.ok) return { ok: false, error: 'WOMBO_REPLAY_REJECTED' };
      state = replay.state.board;
    } else {
      const replay = replayWomboMoves(request.seed, request.moves, profile);
      if (!replay.ok) return { ok: false, error: 'WOMBO_REPLAY_REJECTED' };
      state = replay.state;
    }
  } catch {
    return { ok: false, error: 'WOMBO_GENERATION_FAILED' };
  }
  if (state.rulesetId !== request.rulesetId || state.rulesetVersion !== request.rulesetVersion ||
      state.generatorId !== request.generatorId) return { ok: false, error: 'WOMBO_VERSION_MISMATCH' };
  if (state.status !== 'ended') return { ok: false, error: 'WOMBO_GAME_INCOMPLETE' };
  if (state.score !== request.claimedScore || state.bonusMovesGranted !== request.claimedBonusMoves) {
    return { ok: false, error: 'WOMBO_SCORE_MISMATCH' };
  }
  return { ok: true, state, score: state.score, bonusMoves: state.bonusMovesGranted };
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

type WomboAwardReceipt = Readonly<{
  granted: true;
  sourceType: 'wombo_completion';
  sourceId: string;
  ruleVersion: string;
  xpDelta: number;
  previousLevel: number;
  awardedLevel: number;
  levelsGained: number;
  awardedTotalXP: number;
  revision: number;
  frameTier: string;
}>;

type AwardRow = {
  player_id: string;
  rule_version: string;
  xp_delta: string | number;
  previous_level: string | number;
  awarded_level: string | number;
  levels_gained: string | number;
  awarded_total_xp: string | number;
  awarded_revision: string | number;
  frame_tier: string;
};

function receiptForRow(row: AwardRow, completionId: string): WomboAwardReceipt {
  return {
    granted: true, sourceType: 'wombo_completion', sourceId: completionId,
    ruleVersion: row.rule_version, xpDelta: Number(row.xp_delta),
    previousLevel: Number(row.previous_level), awardedLevel: Number(row.awarded_level),
    levelsGained: Number(row.levels_gained), awardedTotalXP: Number(row.awarded_total_xp),
    revision: Number(row.awarded_revision), frameTier: row.frame_tier,
  };
}

async function awardWomboXp(
  pool: pg.Pool,
  playerId: string,
  completionId: string,
): Promise<WomboAwardReceipt | null> {
  if (!playerProgressionEnabled()) return null;
  if (!(await progressionSchemaPresent(pool))) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', progressionSourceAdvisoryKeys('wombo_completion', completionId));
    const existing = await client.query<AwardRow>(
      `SELECT player_id, rule_version, xp_delta, previous_level, awarded_level,
              levels_gained, awarded_total_xp, awarded_revision, frame_tier
       FROM player_progression_award
       WHERE source_type = 'wombo_completion' AND source_id = $1`,
      [completionId],
    );
    if (existing.rows[0] != null) {
      if (existing.rows[0].player_id !== playerId) throw new Error('WOMBO_AWARD_OWNER_MISMATCH');
      const receipt = receiptForRow(existing.rows[0], completionId);
      await client.query('COMMIT');
      return receipt;
    }
    // Same player lock as Tournament awards, including the first XP row.
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', progressionAdvisoryKeys(playerId));
    const before = await client.query<{ xp: string | number; revision: string | number }>(
      `SELECT xp, revision FROM player_progression WHERE player_id = $1 FOR UPDATE`,
      [playerId],
    );
    const previousXp = Number(before.rows[0]?.xp ?? 0);
    const revision = Number(before.rows[0]?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(previousXp + WOMBO_XP_DELTA) || !Number.isSafeInteger(revision)) {
      throw new Error('PROGRESSION_AWARD_OVERFLOW');
    }
    const previousLevel = levelForXp(previousXp);
    const next = snapshotForXp(previousXp + WOMBO_XP_DELTA);
    const receipt: WomboAwardReceipt = {
      granted: true, sourceType: 'wombo_completion', sourceId: completionId,
      ruleVersion: PROGRESSION_RULE_VERSION, xpDelta: WOMBO_XP_DELTA,
      previousLevel, awardedLevel: next.level, levelsGained: next.level - previousLevel,
      awardedTotalXP: previousXp + WOMBO_XP_DELTA, revision, frameTier: frameTierForLevel(next.level),
    };
    const now = Date.now();
    const inserted = await client.query(
      `INSERT INTO player_progression_award
         (source_type, source_id, player_id, rule_version, xp_delta,
          previous_level, awarded_level, levels_gained, awarded_total_xp,
          awarded_revision, frame_tier, awarded_at_ms, provenance)
       VALUES ('wombo_completion', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'server_award')
       ON CONFLICT (source_type, source_id) DO NOTHING
       RETURNING source_id`,
      [completionId, playerId, receipt.ruleVersion, receipt.xpDelta,
       receipt.previousLevel, receipt.awardedLevel, receipt.levelsGained,
       receipt.awardedTotalXP, receipt.revision, receipt.frameTier, now],
    );
    if ((inserted.rowCount ?? 0) !== 1) throw new Error('WOMBO_AWARD_INSERT_CONFLICT');
    const updated = await client.query<{ xp: string | number; revision: string | number }>(
      `INSERT INTO player_progression
         (player_id, xp, rule_version, revision, created_at_ms, updated_at_ms)
       VALUES ($1, $2, $3, 1, $4, $4)
       ON CONFLICT (player_id) DO UPDATE SET
         xp = player_progression.xp + EXCLUDED.xp,
         revision = player_progression.revision + 1,
         updated_at_ms = EXCLUDED.updated_at_ms
       RETURNING xp, revision`,
      [playerId, WOMBO_XP_DELTA, PROGRESSION_RULE_VERSION, now],
    );
    if (Number(updated.rows[0]?.xp) !== receipt.awardedTotalXP ||
        Number(updated.rows[0]?.revision) !== receipt.revision) {
      throw new Error('WOMBO_PROGRESSION_PROJECTION_MISMATCH');
    }
    await client.query('COMMIT');
    return receipt;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* never mask original failure */ }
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
      ...(request.rulesetId !== WOMBO_RULESET_ID ? {
        rulesetId: request.rulesetId, rulesetVersion: request.rulesetVersion, generatorId: request.generatorId,
      } : {}),
      seed: request.seed,
      profileId: request.profileId,
      moves: request.moves,
      score: verdict.score,
      bonusMoves: verdict.bonusMoves,
    });
    let stored: 'inserted' | 'duplicate' | 'conflict';
    try {
      if (request.rulesetId === WOMBO_FINAL_RULESET_ID || request.rulesetId === WOMBO_EXTENDED_RULESET_ID) {
        const fenceName = request.rulesetId === WOMBO_EXTENDED_RULESET_ID
          ? 'public.wombo_completion_extended_player_payload_uq'
          : 'public.wombo_completion_final_player_payload_uq';
        // Fail closed before accepting a version if its duplicate-replay fence has
        // not been installed. Migration verification checks the exact index.
        const fence = await args.pool.query<{ ready: boolean }>(
          `SELECT EXISTS (
            SELECT 1 FROM pg_index
            WHERE indexrelid = to_regclass($1)
              AND indrelid = to_regclass('public.wombo_completion')
              AND indisunique AND indisvalid AND indisready
          ) AS ready`,
          [fenceName],
        );
        if (fence.rows[0]?.ready !== true) throw new Error('WOMBO_FINAL_SCHEMA_NOT_READY');
      }
      const digest = createHash('sha256').update(payload).digest('hex');
      const inserted = await args.pool.query(
        `INSERT INTO wombo_completion
           (completion_id, player_id, payload_digest, score, bonus_moves, ruleset_id, generator_id, created_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT DO NOTHING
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
    let progressionAward: WomboAwardReceipt | null;
    try {
      progressionAward = await awardWomboXp(args.pool, playerId, request.completionId);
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
      xpDelta: progressionAward?.xpDelta ?? 0,
      xpGranted: progressionAward != null,
      ...(progressionAward == null ? {} : { progressionAward }),
      state: stateWire(verdict.state),
    });
  };
}
