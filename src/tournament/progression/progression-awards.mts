/**
 * PZD-63 exactly-once XP awards.
 * Atomic award insert + projection increment under per-player advisory lock.
 * Never throws into gameplay callers — use tryAward / swallow at hook.
 */
import type pg from 'pg';

import {
  OFFICIAL_SERIES_SOURCE_TYPE,
  playerProgressionEnabled,
} from './progression-flag.mts';
import {
  PROGRESSION_RULE_VERSION,
  XP_PER_OFFICIAL_SERIES,
  frameTierForLevel,
  levelForXp,
  snapshotForXp,
  type ProgressionSnapshot,
  type ProfileFrameTier,
} from './progression-math.mts';

export type ProgressionAwardProvenance =
  | 'server_award'
  | 'reconcile'
  | 'backfill';

export interface ProgressionAwardAttempt {
  readonly sourceType: string;
  readonly sourceId: string;
  readonly xpDelta?: number;
  readonly provenance: ProgressionAwardProvenance;
  readonly awardedAtMs?: number;
  readonly ruleVersion?: string;
}

export interface ProgressionAwardResult {
  readonly granted: boolean;
  readonly duplicatePrevented: boolean;
  readonly xpDelta: number;
  readonly totalXp: number;
  readonly previousLevel: number;
  readonly level: number;
  readonly frameTier: ProfileFrameTier;
  readonly levelsGained: number;
  readonly snapshot: ProgressionSnapshot;
  readonly revision: number;
}

export interface PlayerProgressionRow {
  readonly playerId: string;
  readonly xp: number;
  readonly ruleVersion: string;
  readonly revision: number;
}

function assertSource(attempt: ProgressionAwardAttempt): void {
  if (!attempt.sourceType || attempt.sourceType.length > 64) {
    throw new Error('PROGRESSION_AWARD_INVALID');
  }
  if (!attempt.sourceId || attempt.sourceId.length > 128) {
    throw new Error('PROGRESSION_AWARD_INVALID');
  }
}

/** Stable 64-bit lock key from player_id text (two int4 halves). */
export function progressionAdvisoryKeys(playerId: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < playerId.length; i += 1) {
    const c = playerId.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x811c9dc5) >>> 0;
  }
  // pg_advisory_xact_lock takes signed int4; keep within int32 range.
  const a = (h1 | 0);
  const b = (h2 | 0);
  return [a === 0 && b === 0 ? 1 : a, b];
}

let progressionSchemaKnown: boolean | undefined;

export async function progressionSchemaPresent(
  pool: pg.Pool | pg.PoolClient,
): Promise<boolean> {
  if (progressionSchemaKnown !== undefined) return progressionSchemaKnown;
  try {
    await pool.query('SELECT 1 FROM player_progression LIMIT 0');
    progressionSchemaKnown = true;
  } catch (error) {
    if (isMissingRelation(error)) {
      progressionSchemaKnown = false;
      return false;
    }
    throw error;
  }
  return progressionSchemaKnown;
}

/** Test helper — resets cached schema probe. */
export function resetProgressionSchemaProbe(): void {
  progressionSchemaKnown = undefined;
}

export async function readPlayerProgression(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
): Promise<PlayerProgressionRow | null> {
  try {
    const result = await pool.query<{
      player_id: string;
      xp: string | number;
      rule_version: string;
      revision: string | number;
    }>(
      `SELECT player_id, xp, rule_version, revision
       FROM player_progression
       WHERE player_id = $1`,
      [playerId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      playerId: row.player_id,
      xp: Number(row.xp),
      ruleVersion: row.rule_version,
      revision: Number(row.revision),
    };
  } catch (error) {
    if (isMissingRelation(error)) return null;
    throw error;
  }
}

export async function readPlayerProgressionBatch(
  pool: pg.Pool | pg.PoolClient,
  playerIds: readonly string[],
): Promise<Map<string, PlayerProgressionRow>> {
  const map = new Map<string, PlayerProgressionRow>();
  if (playerIds.length === 0) return map;
  try {
    const result = await pool.query<{
      player_id: string;
      xp: string | number;
      rule_version: string;
      revision: string | number;
    }>(
      `SELECT player_id, xp, rule_version, revision
       FROM player_progression
       WHERE player_id = ANY($1::text[])`,
      [playerIds],
    );
    for (const row of result.rows) {
      map.set(row.player_id, {
        playerId: row.player_id,
        xp: Number(row.xp),
        ruleVersion: row.rule_version,
        revision: Number(row.revision),
      });
    }
  } catch (error) {
    if (isMissingRelation(error)) return map;
    throw error;
  }
  return map;
}

/**
 * Atomically insert award ledger row and increment projection.
 * Idempotent on (player_id, source_type, source_id).
 */
export async function awardProgressionXp(
  pool: pg.Pool,
  playerId: string,
  attempt: ProgressionAwardAttempt,
): Promise<ProgressionAwardResult> {
  if (!playerId) throw new Error('PROGRESSION_AWARD_INVALID');
  assertSource(attempt);
  const xpDelta = attempt.xpDelta ?? XP_PER_OFFICIAL_SERIES;
  if (!Number.isSafeInteger(xpDelta) || xpDelta <= 0) {
    throw new Error('PROGRESSION_AWARD_INVALID');
  }
  const ruleVersion = attempt.ruleVersion ?? PROGRESSION_RULE_VERSION;
  const awardedAtMs = attempt.awardedAtMs ?? Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const [k1, k2] = progressionAdvisoryKeys(playerId);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]);

    const before = await readPlayerProgression(client, playerId);
    const previousXp = before?.xp ?? 0;
    const previousLevel = levelForXp(previousXp);

    const insert = await client.query<{ source_id: string }>(
      `INSERT INTO player_progression_award
         (player_id, source_type, source_id, rule_version, xp_delta, awarded_at_ms, provenance)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (player_id, source_type, source_id) DO NOTHING
       RETURNING source_id`,
      [
        playerId,
        attempt.sourceType,
        attempt.sourceId,
        ruleVersion,
        xpDelta,
        awardedAtMs,
        attempt.provenance,
      ],
    );

    if ((insert.rowCount ?? 0) === 0) {
      await client.query('COMMIT');
      const snap = snapshotForXp(previousXp);
      return {
        granted: false,
        duplicatePrevented: true,
        xpDelta: 0,
        totalXp: previousXp,
        previousLevel,
        level: snap.level,
        frameTier: snap.frameTier,
        levelsGained: 0,
        snapshot: snap,
        revision: before?.revision ?? 0,
      };
    }

    const upsert = await client.query<{
      xp: string | number;
      revision: string | number;
    }>(
      `INSERT INTO player_progression
         (player_id, xp, rule_version, revision, created_at_ms, updated_at_ms)
       VALUES ($1, $2, $3, 1, $4, $4)
       ON CONFLICT (player_id) DO UPDATE SET
         xp = player_progression.xp + EXCLUDED.xp,
         rule_version = EXCLUDED.rule_version,
         revision = player_progression.revision + 1,
         updated_at_ms = EXCLUDED.updated_at_ms
       RETURNING xp, revision`,
      [playerId, xpDelta, ruleVersion, awardedAtMs],
    );

    const totalXp = Number(upsert.rows[0]?.xp ?? previousXp + xpDelta);
    const revision = Number(upsert.rows[0]?.revision ?? 1);
    await client.query('COMMIT');

    const snap = snapshotForXp(totalXp);
    return {
      granted: true,
      duplicatePrevented: false,
      xpDelta,
      totalXp,
      previousLevel,
      level: snap.level,
      frameTier: snap.frameTier,
      levelsGained: Math.max(0, snap.level - previousLevel),
      snapshot: snap,
      revision,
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

/** Official series award (+100). No-op when feature flag OFF. */
export async function awardOfficialSeriesXp(
  pool: pg.Pool,
  playerId: string,
  seriesId: string,
  opts: {
    provenance?: ProgressionAwardProvenance;
    awardedAtMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ProgressionAwardResult | null> {
  if (!playerProgressionEnabled(opts.env ?? process.env)) return null;
  if (!seriesId) throw new Error('PROGRESSION_AWARD_INVALID');
  return awardProgressionXp(pool, playerId, {
    sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
    sourceId: seriesId,
    xpDelta: XP_PER_OFFICIAL_SERIES,
    provenance: opts.provenance ?? 'server_award',
    awardedAtMs: opts.awardedAtMs,
  });
}

export function publicProgressionProjection(xp: number): {
  level: number;
  frameTier: ProfileFrameTier;
} {
  const level = levelForXp(xp);
  return { level, frameTier: frameTierForLevel(level) };
}

export function privateProgressionProjection(
  row: PlayerProgressionRow | null,
): {
  level: number;
  frameTier: ProfileFrameTier;
  totalXP: number;
  xpIntoLevel: number;
  xpRequiredForNextLevel: number;
  ruleVersion: string;
  revision: number;
} | null {
  if (!row) return null;
  const snap = snapshotForXp(row.xp);
  return {
    level: snap.level,
    frameTier: snap.frameTier,
    totalXP: snap.totalXp,
    xpIntoLevel: snap.xpIntoLevel,
    xpRequiredForNextLevel: snap.levelCost,
    ruleVersion: row.ruleVersion,
    revision: row.revision,
  };
}

/** HTTP wire fields after a granted official-series XP award. Omit when flag off or duplicate. */
export type ProgressionAwardWire = {
  readonly xpDelta: number;
  readonly levelsGained: number;
  readonly level: number;
  readonly frameTier: ProfileFrameTier;
  readonly totalXP: number;
};

export function progressionAwardWire(
  result: ProgressionAwardResult | null | undefined,
): ProgressionAwardWire | undefined {
  if (!result?.granted) return undefined;
  return {
    xpDelta: result.xpDelta,
    levelsGained: result.levelsGained,
    level: result.level,
    frameTier: result.frameTier,
    totalXP: result.totalXp,
  };
}

/** Read-path snapshot when an official_series award ledger row exists (GET /results recovery). */
export async function progressionAwardWireForOfficialSeries(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  seriesId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProgressionAwardWire | undefined> {
  if (!playerProgressionEnabled(env)) return undefined;
  if (!(await progressionSchemaPresent(pool))) return undefined;
  try {
    const award = await pool.query<{ xp_delta: number }>(
      `SELECT xp_delta
       FROM player_progression_award
       WHERE player_id = $1
         AND source_type = $2
         AND source_id = $3`,
      [playerId, OFFICIAL_SERIES_SOURCE_TYPE, seriesId],
    );
    const row = award.rows[0];
    if (!row) return undefined;
    const xpDelta = Number(row.xp_delta);
    const prog = await readPlayerProgression(pool, playerId);
    const totalXp = prog?.xp ?? xpDelta;
    const snap = snapshotForXp(totalXp);
    const levelBefore = levelForXp(totalXp - xpDelta);
    return {
      xpDelta,
      levelsGained: Math.max(0, snap.level - levelBefore),
      level: snap.level,
      frameTier: snap.frameTier,
      totalXP: totalXp,
    };
  } catch (error) {
    if (isMissingRelation(error)) return undefined;
    throw error;
  }
}

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: string }).code === '42P01';
}
