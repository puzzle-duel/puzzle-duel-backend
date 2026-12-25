/**
 * Wombo Combo session lifecycle against isolated PostgreSQL.
 * Requires PZD_TEST_DATABASE_URL. Never targets pzd_staging / production.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';

import {
  applyWomboMove,
  generateWomboChallenge,
  WOMBO_BOARD_SIZE,
  WOMBO_GENERATOR,
  WOMBO_RULES,
  type WomboMove,
  type WomboPlay,
} from '../../../src/engine/wombo/wombo-combo.mts';
import {
  finalizeWomboSession,
  openWomboSession,
} from '../../../src/tournament/wombo/wombo-combo-service.mts';
import {
  applyProgressionSchema,
  createDisposableProgressionDatabase,
  destroyDisposableProgressionDatabase,
} from '../progression/progression-pg-isolation.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const inCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
if (inCi && !databaseUrl) {
  throw new Error('PZD_TEST_DATABASE_URL must be configured in CI — SKIPPED not accepted');
}
const describePg = databaseUrl ? describe : describe.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ISOLATED_DB = 'pzd_wombo_combo_test';

function greedyMove(play: WomboPlay): WomboMove | null {
  let best: WomboMove | null = null;
  let bestCombo = -1;
  for (const offerIndex of [0, 1, 2] as const) {
    if (play.board.offers[offerIndex] == null) continue;
    for (let row = 0; row < play.board.boardSize; row++) {
      for (let column = 0; column < play.board.boardSize; column++) {
        const move = { offerIndex, tap: { row, column } };
        const applied = applyWomboMove(play, move);
        if (applied.ok && applied.comboCount > bestCombo) {
          best = move;
          bestCombo = applied.comboCount;
        }
      }
    }
  }
  return best;
}

function completedMoves(seed: number): {
  moves: Array<{ offerIndex: number; tap: [number, number] }>;
  score: number;
  extraMoves: number;
} {
  const generated = generateWomboChallenge(seed);
  if (!generated.ok) throw new Error('generation failed');
  let play = generated.play;
  const moves: Array<{ offerIndex: number; tap: [number, number] }> = [];
  while (play.board.status !== 'ended') {
    const move = greedyMove(play);
    if (move == null) break;
    const applied = applyWomboMove(play, move);
    if (!applied.ok) break;
    moves.push({ offerIndex: move.offerIndex, tap: [move.tap.row, move.tap.column] });
    play = applied.play;
  }
  return {
    moves,
    score: play.board.score,
    extraMoves: play.extraMovesGranted,
  };
}

function loadWomboSql(dbName: string): string {
  const escaped = dbName.replace(/'/g, "''");
  return readFileSync(join(root, 'migrations/staging/0019_wombo_combo.sql'), 'utf8')
    .replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${escaped}'`)
    .replace(/\nGRANT[\s\S]*$/m, '\n');
}

describePg('Wombo Combo PostgreSQL session lifecycle', () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  const playerId = 'wombo-player-a';
  const otherPlayer = 'wombo-player-b';

  before(async () => {
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    const created = await createDisposableProgressionDatabase(databaseUrl!, ISOLATED_DB);
    admin = created.admin;
    pool = created.pool;
    await applyProgressionSchema(pool, ISOLATED_DB);
    await pool.query(loadWomboSql(ISOLATED_DB));
  });

  after(async () => {
    await destroyDisposableProgressionDatabase(admin, pool, ISOLATED_DB);
  });

  it('opens an 8x8 session and rejects a mismatched board config', async () => {
    const opened = await openWomboSession(pool, playerId, {
      seed: 42,
      rulesVersion: WOMBO_RULES,
      generatorVersion: WOMBO_GENERATOR,
      boardSize: WOMBO_BOARD_SIZE,
    });
    assert.equal(opened.status, 201);
    assert.equal(opened.body.boardSize, 8);
    assert.equal(opened.body.moveLimit, 18);
    const rejected = await openWomboSession(pool, playerId, {
      seed: 42,
      rulesVersion: WOMBO_RULES,
      generatorVersion: WOMBO_GENERATOR,
      boardSize: 7,
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, 'WOMBO_CONFIG_REJECTED');
  });

  it('finalizes from authoritative replay, awards 20 XP, and ignores a duplicate submit', async () => {
    const opened = await openWomboSession(pool, playerId, {
      seed: 7,
      rulesVersion: WOMBO_RULES,
      generatorVersion: WOMBO_GENERATOR,
      boardSize: 8,
    });
    const sessionId = String(opened.body.sessionId);
    const played = completedMoves(7);
    const first = await finalizeWomboSession(pool, playerId, sessionId, {
      seed: 7,
      moves: played.moves,
      clientScore: played.score,
      clientExtraMoves: played.extraMoves,
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.score, played.score);
    assert.equal(first.body.extraMoves, played.extraMoves);
    assert.equal(first.body.xpDelta, 20);
    const xp = await pool.query<{ xp: string }>(
      'SELECT xp FROM player_progression WHERE player_id = $1',
      [playerId],
    );
    assert.equal(Number(xp.rows[0]?.xp ?? 0), 20);
    const duplicate = await finalizeWomboSession(pool, playerId, sessionId, {
      seed: 7,
      moves: played.moves,
      clientScore: played.score,
      clientExtraMoves: played.extraMoves,
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicatePrevented, true);
    const xpAfter = await pool.query<{ xp: string }>(
      'SELECT xp FROM player_progression WHERE player_id = $1',
      [playerId],
    );
    assert.equal(Number(xpAfter.rows[0]?.xp ?? 0), 20);
    const awards = await pool.query(
      `SELECT count(*)::int AS n FROM player_progression_award
       WHERE source_type = 'wombo_combo' AND source_id = $1`,
      [sessionId],
    );
    assert.equal(awards.rows[0]?.n, 1);
  });

  it('rejects incomplete sessions, forged scores, and extra-move mismatches', async () => {
    const opened = await openWomboSession(pool, otherPlayer, {
      seed: 42,
      rulesVersion: WOMBO_RULES,
      generatorVersion: WOMBO_GENERATOR,
      boardSize: 8,
    });
    const sessionId = String(opened.body.sessionId);
    const incomplete = await finalizeWomboSession(pool, otherPlayer, sessionId, {
      seed: 42,
      moves: [],
    });
    assert.equal(incomplete.status, 409);
    assert.equal(incomplete.body.error, 'WOMBO_SESSION_INCOMPLETE');
    const played = completedMoves(42);
    const forged = await finalizeWomboSession(pool, otherPlayer, sessionId, {
      seed: 42,
      moves: played.moves,
      clientScore: played.score + 100,
      clientExtraMoves: played.extraMoves,
    });
    assert.equal(forged.status, 409);
    assert.equal(forged.body.error, 'WOMBO_REPLAY_REJECTED');
    const extraMismatch = await finalizeWomboSession(pool, otherPlayer, sessionId, {
      seed: 42,
      moves: played.moves,
      clientScore: played.score,
      clientExtraMoves: played.extraMoves + 1,
    });
    assert.equal(extraMismatch.status, 409);
    const stillOpen = await pool.query<{ status: string }>(
      'SELECT status FROM wombo_combo_session WHERE session_id = $1',
      [sessionId],
    );
    assert.equal(stillOpen.rows[0]?.status, 'open');
  });

  it('serializes concurrent finalization to a single XP award', async () => {
    const player = `wombo-concurrent-${randomUUID()}`;
    const opened = await openWomboSession(pool, player, {
      seed: 7,
      rulesVersion: WOMBO_RULES,
      generatorVersion: WOMBO_GENERATOR,
      boardSize: 8,
    });
    const sessionId = String(opened.body.sessionId);
    const played = completedMoves(7);
    const payload = {
      seed: 7,
      moves: played.moves,
      clientScore: played.score,
      clientExtraMoves: played.extraMoves,
    };
    const [a, b] = await Promise.all([
      finalizeWomboSession(pool, player, sessionId, payload),
      finalizeWomboSession(pool, player, sessionId, payload),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 201]);
    const xp = await pool.query<{ xp: string }>(
      'SELECT xp FROM player_progression WHERE player_id = $1',
      [player],
    );
    assert.equal(Number(xp.rows[0]?.xp ?? 0), 20);
  });
});

if (!databaseUrl) {
  it('SKIP: Wombo Combo PG tests — set PZD_TEST_DATABASE_URL to an isolated pzd_*test* database.', () => {
    assert.equal(databaseUrl, undefined);
  });
}
