import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';

import {
  generateWomboChallenge,
  parseWomboMove,
  replayWomboMoves,
  WOMBO_BOARD_SIZE,
  WOMBO_GENERATOR,
  WOMBO_RULES,
  womboXpAward,
  type WomboMove,
} from '../../engine/wombo/wombo-combo.mts';
import { playerProgressionEnabled } from '../progression/progression-flag.mts';
import {
  frameTierForLevel,
  levelForXp,
  PROGRESSION_RULE_VERSION,
  snapshotForXp,
} from '../progression/progression-math.mts';

export const WOMBO_SOURCE_TYPE = 'wombo_combo' as const;

export type WomboHttpResult = Readonly<{
  status: number;
  body: Record<string, unknown>;
}>;

function payloadHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function openWomboSession(
  pool: pg.Pool,
  playerId: string,
  body: unknown,
): Promise<WomboHttpResult> {
  if (body === null || typeof body !== 'object') {
    return { status: 400, body: { error: 'MALFORMED_REQUEST' } };
  }
  const input = body as Record<string, unknown>;
  const seed = input.seed;
  if (
    !Number.isInteger(seed) ||
    (seed as number) < 0 ||
    (seed as number) > 4294967295 ||
    input.rulesVersion !== WOMBO_RULES ||
    input.generatorVersion !== WOMBO_GENERATOR ||
    input.boardSize !== WOMBO_BOARD_SIZE
  ) {
    return { status: 400, body: { error: 'WOMBO_CONFIG_REJECTED' } };
  }
  const generated = generateWomboChallenge(seed as number);
  if (!generated.ok) {
    return { status: 409, body: { error: 'WOMBO_GENERATION_FAILED' } };
  }
  const sessionId = randomUUID();
  const client = await pool.connect();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE wombo_combo_session
           SET status = 'abandoned'
           WHERE player_id = $1 AND status = 'open'`,
          [playerId],
        );
        await client.query(
          `INSERT INTO wombo_combo_session (
             session_id, player_id, seed, rules_version, generator_version,
             board_size, status, created_at_ms
           ) VALUES ($1,$2,$3,$4,$5,$6,'open',$7)`,
          [
            sessionId,
            playerId,
            seed,
            WOMBO_RULES,
            WOMBO_GENERATOR,
            WOMBO_BOARD_SIZE,
            Date.now(),
          ],
        );
        await client.query('COMMIT');
        break;
      } catch (error) {
        await client.query('ROLLBACK');
        const code = (error as { code?: string }).code;
        if (code === '23505' && attempt == 0) continue;
        throw error;
      }
    }
  } finally {
    client.release();
  }
  return {
    status: 201,
    body: {
      sessionId,
      seed,
      rulesVersion: WOMBO_RULES,
      generatorVersion: WOMBO_GENERATOR,
      boardSize: WOMBO_BOARD_SIZE,
      moveLimit: generated.play.board.moveLimit,
    },
  };
}

async function awardWomboXp(
  client: pg.PoolClient,
  playerId: string,
  sessionId: string,
): Promise<{ xpDelta: number; totalXp: number; level: number; duplicatePrevented: boolean }> {
  const xpDelta = womboXpAward();
  if (!playerProgressionEnabled()) {
    return { xpDelta: 0, totalXp: 0, level: 1, duplicatePrevented: false };
  }
  const existing = await client.query<{ player_id: string }>(
    `SELECT player_id FROM player_progression_award
     WHERE source_type = $1 AND source_id = $2`,
    [WOMBO_SOURCE_TYPE, sessionId],
  );
  if (existing.rowCount === 1) {
    const projection = await client.query<{ xp: string }>(
      `SELECT xp FROM player_progression WHERE player_id = $1`,
      [playerId],
    );
    const totalXp = Number(projection.rows[0]?.xp ?? 0);
    return {
      xpDelta,
      totalXp,
      level: levelForXp(totalXp),
      duplicatePrevented: true,
    };
  }
  await client.query(
    `INSERT INTO player_progression (player_id, xp, rule_version, revision, created_at_ms, updated_at_ms)
     VALUES ($1, 0, $2, 1, $3, $3)
     ON CONFLICT (player_id) DO NOTHING`,
    [playerId, PROGRESSION_RULE_VERSION, Date.now()],
  );
  const locked = await client.query<{ xp: string; revision: string }>(
    `SELECT xp, revision FROM player_progression WHERE player_id = $1 FOR UPDATE`,
    [playerId],
  );
  const previousXp = Number(locked.rows[0]?.xp ?? 0);
  const previousLevel = levelForXp(previousXp);
  const totalXp = previousXp + xpDelta;
  const awardedLevel = levelForXp(totalXp);
  const snapshot = snapshotForXp(totalXp);
  const revision = Number(locked.rows[0]?.revision ?? 1) + 1;
  await client.query(
    `UPDATE player_progression
     SET xp = $2, revision = $3, updated_at_ms = $4
     WHERE player_id = $1`,
    [playerId, totalXp, revision, Date.now()],
  );
  await client.query(
    `INSERT INTO player_progression_award (
       source_type, source_id, player_id, rule_version, xp_delta,
       previous_level, awarded_level, levels_gained, awarded_total_xp,
       awarded_revision, frame_tier, awarded_at_ms, provenance
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'server_award')`,
    [
      WOMBO_SOURCE_TYPE,
      sessionId,
      playerId,
      PROGRESSION_RULE_VERSION,
      xpDelta,
      previousLevel,
      awardedLevel,
      awardedLevel - previousLevel,
      totalXp,
      revision,
      snapshot.frameTier ?? frameTierForLevel(awardedLevel),
      Date.now(),
    ],
  );
  return { xpDelta, totalXp, level: awardedLevel, duplicatePrevented: false };
}

export async function finalizeWomboSession(
  pool: pg.Pool,
  playerId: string,
  sessionId: string,
  body: unknown,
): Promise<WomboHttpResult> {
  if (!sessionId || body === null || typeof body !== 'object') {
    return { status: 400, body: { error: 'MALFORMED_REQUEST' } };
  }
  const input = body as Record<string, unknown>;
  const seed = input.seed;
  const rawMoves = input.moves;
  if (!Number.isInteger(seed) || !Array.isArray(rawMoves) || rawMoves.length > 24) {
    return { status: 400, body: { error: 'MALFORMED_REQUEST' } };
  }
  const moves: WomboMove[] = [];
  for (const raw of rawMoves) {
    const move = parseWomboMove(raw);
    if (move === null) return { status: 400, body: { error: 'MALFORMED_REQUEST' } };
    moves.push(move);
  }
  const replay = replayWomboMoves(seed as number, moves);
  if (!replay.ok) {
    return { status: 409, body: { error: 'WOMBO_REPLAY_REJECTED' } };
  }
  if (replay.play.board.status !== 'ended') {
    return { status: 409, body: { error: 'WOMBO_SESSION_INCOMPLETE' } };
  }
  if (
    replay.play.extraMovesGranted < 0 ||
    replay.play.extraMovesGranted > 6 ||
    replay.play.board.moveLimit !== 18 + replay.play.extraMovesGranted
  ) {
    return { status: 409, body: { error: 'WOMBO_REPLAY_REJECTED' } };
  }
  if (
    (input.clientScore !== undefined && input.clientScore !== replay.play.board.score) ||
    (input.clientExtraMoves !== undefined &&
      input.clientExtraMoves !== replay.play.extraMovesGranted)
  ) {
    return { status: 409, body: { error: 'WOMBO_REPLAY_REJECTED' } };
  }
  const hash = payloadHash({ seed, moves });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const session = await client.query<{
      player_id: string;
      seed: number;
      status: string;
    }>(
      `SELECT player_id, seed, status FROM wombo_combo_session
       WHERE session_id = $1 FOR UPDATE`,
      [sessionId],
    );
    const row = session.rows[0];
    if (!row || row.player_id !== playerId) {
      await client.query('ROLLBACK');
      return { status: 404, body: { error: 'NOT_FOUND' } };
    }
    if (row.seed !== seed) {
      await client.query('ROLLBACK');
      return { status: 409, body: { error: 'WOMBO_SEED_MISMATCH' } };
    }
    const existing = await client.query<{
      score: number;
      extra_moves: number;
      xp_delta: number;
      payload_sha256: string;
    }>(
      `SELECT score, extra_moves, xp_delta, payload_sha256
       FROM wombo_combo_result WHERE session_id = $1`,
      [sessionId],
    );
    if (existing.rowCount === 1) {
      const prior = existing.rows[0]!;
      await client.query('COMMIT');
      if (prior.payload_sha256 !== hash) {
        return { status: 409, body: { error: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } };
      }
      const projection = await pool.query<{ xp: string }>(
        `SELECT xp FROM player_progression WHERE player_id = $1`,
        [playerId],
      );
      const totalXp = Number(projection.rows[0]?.xp ?? 0);
      return {
        status: 200,
        body: {
          sessionId,
          score: prior.score,
          extraMoves: prior.extra_moves,
          xpDelta: prior.xp_delta,
          totalXp,
          level: levelForXp(totalXp),
          duplicatePrevented: true,
        },
      };
    }
    if (row.status !== 'open') {
      await client.query('ROLLBACK');
      return { status: 409, body: { error: 'WOMBO_SESSION_CLOSED' } };
    }
    const award = await awardWomboXp(client, playerId, sessionId);
    await client.query(
      `INSERT INTO wombo_combo_result (
         session_id, player_id, score, turns_used, extra_moves, move_count,
         xp_delta, payload_sha256, created_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        sessionId,
        playerId,
        replay.play.board.score,
        replay.play.board.turnsUsed,
        replay.play.extraMovesGranted,
        moves.length,
        award.xpDelta,
        hash,
        Date.now(),
      ],
    );
    await client.query(
      `UPDATE wombo_combo_session
       SET status = 'completed', completed_at_ms = $2
       WHERE session_id = $1`,
      [sessionId, Date.now()],
    );
    await client.query('COMMIT');
    return {
      status: 201,
      body: {
        sessionId,
        score: replay.play.board.score,
        extraMoves: replay.play.extraMovesGranted,
        xpDelta: award.xpDelta,
        totalXp: award.totalXp,
        level: award.level,
        duplicatePrevented: award.duplicatePrevented,
      },
    };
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
