/**
 * PZD-63 exactly-once XP awards.
 *
 * Global ledger uniqueness: PRIMARY KEY (source_type, source_id).
 * Official series awards require authoritative F2-B completion ownership.
 * Ledger insert + projection increment share one transaction.
 * Callers must fail-soft at gameplay boundaries so XP never fails F2-B results.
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
  /** Claimed player_id does not match F2-B completion owner. */
  readonly ownershipRejected: boolean;
  /** Official series has no authoritative completion row. */
  readonly sourceMissing: boolean;
  readonly xpDelta: number;
  readonly totalXp: number;
  readonly previousLevel: number;
  readonly level: number;
  readonly frameTier: ProfileFrameTier;
  readonly levelsGained: number;
  readonly snapshot: ProgressionSnapshot;
  readonly revision: number;
  /** Ledger player_id when an award already exists for this source. */
  readonly awardedPlayerId: string | null;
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

function emptyResult(
  previousXp: number,
  extras: {
    duplicatePrevented?: boolean;
    ownershipRejected?: boolean;
    sourceMissing?: boolean;
    awardedPlayerId?: string | null;
    revision?: number;
  } = {},
): ProgressionAwardResult {
  const snap = snapshotForXp(previousXp);
  return {
    granted: false,
    duplicatePrevented: extras.duplicatePrevented === true,
    ownershipRejected: extras.ownershipRejected === true,
    sourceMissing: extras.sourceMissing === true,
    xpDelta: 0,
    totalXp: previousXp,
    previousLevel: snap.level,
    level: snap.level,
    frameTier: snap.frameTier,
    levelsGained: 0,
    snapshot: snap,
    revision: extras.revision ?? 0,
    awardedPlayerId: extras.awardedPlayerId ?? null,
  };
}

/** Stable int4 pair from an arbitrary string (player or source lock). */
export function progressionAdvisoryKeys(seed: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seed.length; i += 1) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x811c9dc5) >>> 0;
  }
  const a = (h1 | 0);
  const b = (h2 | 0);
  return [a === 0 && b === 0 ? 1 : a, b];
}

/** Global source lock — prevents concurrent awards of the same series to different players. */
export function progressionSourceAdvisoryKeys(
  sourceType: string,
  sourceId: string,
): [number, number] {
  return progressionAdvisoryKeys(`${sourceType}\u0000${sourceId}`);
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

async function readExistingAwardOwner(
  client: pg.PoolClient,
  sourceType: string,
  sourceId: string,
): Promise<string | null> {
  const existing = await client.query<{ player_id: string }>(
    `SELECT player_id
     FROM player_progression_award
     WHERE source_type = $1 AND source_id = $2`,
    [sourceType, sourceId],
  );
  return existing.rows[0]?.player_id ?? null;
}

/**
 * Authoritative F2-B owner for an official series.
 * Returns null when the completion row is absent (42P01 treated as missing).
 */
export async function loadOfficialSeriesCompletionOwner(
  client: pg.Pool | pg.PoolClient,
  seriesId: string,
): Promise<{ playerId: string; completedAtMs: number } | null> {
  try {
    const result = await client.query<{
      player_id: string;
      completed_at_ms: string | number;
    }>(
      `SELECT player_id, completed_at_ms
       FROM tournament_daily_series_completion
       WHERE series_id = $1::uuid`,
      [seriesId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      playerId: row.player_id,
      completedAtMs: Number(row.completed_at_ms),
    };
  } catch (error) {
    if (isMissingRelation(error)) return null;
    // Invalid UUID input → treat as missing source rather than crashing gameplay.
    if (
      typeof error === 'object'
      && error !== null
      && 'code' in error
      && (error as { code?: string }).code === '22P02'
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Atomically insert award ledger row and increment projection.
 * Idempotent on global (source_type, source_id).
 *
 * For `official_series`, verifies F2-B completion ownership inside the same TX
 * before insert. Callers should still fail-soft around this at gameplay edges.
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
  let awardedAtMs = attempt.awardedAtMs ?? Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the canonical source first so concurrent player remaps cannot double-grant.
    const [sk1, sk2] = progressionSourceAdvisoryKeys(
      attempt.sourceType,
      attempt.sourceId,
    );
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [sk1, sk2]);

    let awardPlayerId = playerId;

    if (attempt.sourceType === OFFICIAL_SERIES_SOURCE_TYPE) {
      const completion = await loadOfficialSeriesCompletionOwner(
        client,
        attempt.sourceId,
      );
      if (!completion) {
        await client.query('COMMIT');
        return emptyResult(0, { sourceMissing: true });
      }
      if (completion.playerId !== playerId) {
        const beforeWrong = await readPlayerProgression(client, playerId);
        await client.query('COMMIT');
        return emptyResult(beforeWrong?.xp ?? 0, {
          ownershipRejected: true,
          awardedPlayerId: completion.playerId,
          revision: beforeWrong?.revision ?? 0,
        });
      }
      awardPlayerId = completion.playerId;
      if (attempt.awardedAtMs == null) {
        awardedAtMs = completion.completedAtMs;
      }
    }

    const existingOwner = await readExistingAwardOwner(
      client,
      attempt.sourceType,
      attempt.sourceId,
    );
    if (existingOwner !== null) {
      const before = await readPlayerProgression(client, awardPlayerId);
      await client.query('COMMIT');
      return emptyResult(before?.xp ?? 0, {
        duplicatePrevented: true,
        awardedPlayerId: existingOwner,
        revision: before?.revision ?? 0,
      });
    }

    const [pk1, pk2] = progressionAdvisoryKeys(awardPlayerId);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [pk1, pk2]);

    const before = await readPlayerProgression(client, awardPlayerId);
    const previousXp = before?.xp ?? 0;
    const previousLevel = levelForXp(previousXp);

    const insert = await client.query<{ source_id: string }>(
      `INSERT INTO player_progression_award
         (source_type, source_id, player_id, rule_version, xp_delta, awarded_at_ms, provenance)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (source_type, source_id) DO NOTHING
       RETURNING source_id`,
      [
        attempt.sourceType,
        attempt.sourceId,
        awardPlayerId,
        ruleVersion,
        xpDelta,
        awardedAtMs,
        attempt.provenance,
      ],
    );

    if ((insert.rowCount ?? 0) === 0) {
      const owner = await readExistingAwardOwner(
        client,
        attempt.sourceType,
        attempt.sourceId,
      );
      await client.query('COMMIT');
      return emptyResult(previousXp, {
        duplicatePrevented: true,
        awardedPlayerId: owner,
        revision: before?.revision ?? 0,
      });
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
      [awardPlayerId, xpDelta, ruleVersion, awardedAtMs],
    );

    const totalXp = Number(upsert.rows[0]?.xp ?? previousXp + xpDelta);
    const revision = Number(upsert.rows[0]?.revision ?? 1);
    await client.query('COMMIT');

    const snap = snapshotForXp(totalXp);
    return {
      granted: true,
      duplicatePrevented: false,
      ownershipRejected: false,
      sourceMissing: false,
      xpDelta,
      totalXp,
      previousLevel,
      level: snap.level,
      frameTier: snap.frameTier,
      levelsGained: Math.max(0, snap.level - previousLevel),
      snapshot: snap,
      revision,
      awardedPlayerId: awardPlayerId,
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
    ruleVersion?: string;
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
    ruleVersion: opts.ruleVersion,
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
    const award = await pool.query<{ xp_delta: number; player_id: string }>(
      `SELECT xp_delta, player_id
       FROM player_progression_award
       WHERE source_type = $1
         AND source_id = $2`,
      [OFFICIAL_SERIES_SOURCE_TYPE, seriesId],
    );
    const row = award.rows[0];
    if (!row) return undefined;
    // Only the ledger owner (F2-B player) may see this award on results.
    if (row.player_id !== playerId) return undefined;
    const xpDelta = Number(row.xp_delta);
    const prog = await readPlayerProgression(pool, playerId);
    const totalXp = prog?.xp ?? xpDelta;
    const snap = snapshotForXp(totalXp);
    const levelBefore = levelForXp(Math.max(0, totalXp - xpDelta));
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
