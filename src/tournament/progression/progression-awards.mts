/**
 * PZD-63 exactly-once XP awards.
 *
 * Global ledger uniqueness: PRIMARY KEY (source_type, source_id).
 * Official series awards require trusted F2-B publication eligibility.
 * Ledger insert + projection increment share one transaction.
 * Immutable receipt columns feed historical GET /results (never recompute).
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
import { verifyOfficialSeriesTrustedForXp } from './progression-trust.mts';
import type { CertifiedResultAuthorityCandidate } from '../results/verified-evidence-certificate.mts';
import { assertCanonicalSeriesUuid, canonicalizeSeriesUuid } from './progression-uuid.mts';

export type ProgressionAwardProvenance =
  | 'server_award'
  | 'reconcile'
  | 'backfill'
  | 'live_recovery';

export interface ProgressionAwardAttempt {
  readonly sourceType: string;
  readonly sourceId: string;
  readonly xpDelta?: number;
  readonly provenance: ProgressionAwardProvenance;
  readonly awardedAtMs?: number;
  readonly ruleVersion?: string;
  /** Required for official_series unless alreadyTrustedPublication. */
  readonly provenanceKey?: string;
  readonly testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate;
  /** Set only by F2-B post-commit after successful trusted publish. */
  readonly alreadyTrustedPublication?: boolean;
}

export interface ProgressionAwardResult {
  readonly granted: boolean;
  readonly duplicatePrevented: boolean;
  /** Claimed player_id does not match trusted F2-B owner. */
  readonly ownershipRejected: boolean;
  /** Official series has no trusted publication / completion. */
  readonly sourceMissing: boolean;
  readonly trustRejected: boolean;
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
  readonly sourceType: string;
  readonly sourceId: string;
}

export interface PlayerProgressionRow {
  readonly playerId: string;
  readonly xp: number;
  readonly ruleVersion: string;
  readonly revision: number;
}

/**
 * Wire revision for a successful no-row read (no award ledger yet).
 * Real award revisions are always >= 1 (DB DEFAULT 1 / award path).
 * GET handlers synthesize this projection without INSERT/UPDATE.
 */
export const INITIAL_PROGRESSION_REVISION = 0 as const;

export type PrivateProgressionWire = {
  readonly level: number;
  readonly frameTier: ProfileFrameTier;
  readonly totalXP: number;
  readonly xpIntoLevel: number;
  readonly xpRequiredForNextLevel: number;
  readonly ruleVersion: string;
  readonly revision: number;
};

export type PublicProgressionWire = {
  readonly level: number;
  readonly frameTier: ProfileFrameTier;
};

/**
 * Canonical HTTP award receipt. Present ONLY when granted=true.
 * Pending/duplicate paths omit the field entirely (never fake a win).
 */
export type ProgressionAwardWire = {
  readonly granted: true;
  readonly sourceType: typeof OFFICIAL_SERIES_SOURCE_TYPE;
  readonly sourceId: string;
  readonly xpDelta: number;
  readonly previousLevel: number;
  readonly awardedLevel: number;
  readonly levelsGained: number;
  readonly awardedTotalXP: number;
  readonly frameTier: ProfileFrameTier;
  readonly revision: number;
  readonly ruleVersion: string;
};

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
    trustRejected?: boolean;
    awardedPlayerId?: string | null;
    revision?: number;
    sourceType?: string;
    sourceId?: string;
  } = {},
): ProgressionAwardResult {
  const snap = snapshotForXp(previousXp);
  return {
    granted: false,
    duplicatePrevented: extras.duplicatePrevented === true,
    ownershipRejected: extras.ownershipRejected === true,
    sourceMissing: extras.sourceMissing === true,
    trustRejected: extras.trustRejected === true,
    xpDelta: 0,
    totalXp: previousXp,
    previousLevel: snap.level,
    level: snap.level,
    frameTier: snap.frameTier,
    levelsGained: 0,
    snapshot: snap,
    revision: extras.revision ?? 0,
    awardedPlayerId: extras.awardedPlayerId ?? null,
    sourceType: extras.sourceType ?? '',
    sourceId: extras.sourceId ?? '',
  };
}

function assertSafeXpIncrement(previousXp: number, xpDelta: number): void {
  if (!Number.isSafeInteger(previousXp) || previousXp < 0) {
    throw new Error('PROGRESSION_AWARD_OVERFLOW');
  }
  if (!Number.isSafeInteger(xpDelta) || xpDelta <= 0) {
    throw new Error('PROGRESSION_AWARD_INVALID');
  }
  if (!Number.isSafeInteger(previousXp + xpDelta)) {
    throw new Error('PROGRESSION_AWARD_OVERFLOW');
  }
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

/**
 * Successful SELECT with zero rows → null (caller projects initial wire).
 * Missing relation / other DB errors throw — never disguised as no-row.
 * Callers must gate with playerProgressionEnabled + progressionSchemaPresent.
 */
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
    if (isMissingRelation(error)) {
      // Stale schema probe — force re-check; do not conflate with empty projection.
      resetProgressionSchemaProbe();
    }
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
    if (isMissingRelation(error)) {
      resetProgressionSchemaProbe();
    }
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
 * Atomically insert immutable award receipt and increment projection.
 * Idempotent on global (source_type, source_id).
 */
export async function awardProgressionXp(
  pool: pg.Pool,
  playerId: string,
  attempt: ProgressionAwardAttempt,
): Promise<ProgressionAwardResult> {
  if (!playerId) throw new Error('PROGRESSION_AWARD_INVALID');
  assertSource(attempt);

  // Only official_series is authorized under progression-001.v1.
  if (attempt.sourceType !== OFFICIAL_SERIES_SOURCE_TYPE) {
    throw new Error('PROGRESSION_AWARD_SOURCE_TYPE_FORBIDDEN');
  }

  const sourceId = assertCanonicalSeriesUuid(attempt.sourceId);
  // Official series XP + rule are fixed — callers cannot bypass progression-001.v1.
  const xpDelta = XP_PER_OFFICIAL_SERIES;
  if (attempt.xpDelta != null && attempt.xpDelta !== XP_PER_OFFICIAL_SERIES) {
    throw new Error('PROGRESSION_AWARD_XP_DELTA_FORBIDDEN');
  }
  // Always persist canonical rule; ignore caller bumps so remap/rule change
  // cannot mint a second award (global PK) or invent a parallel economy.
  const ruleVersion = PROGRESSION_RULE_VERSION;
  let awardedAtMs = attempt.awardedAtMs ?? Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Canonicalize BEFORE source lock so equivalent UUID spellings share the lock.
    const [sk1, sk2] = progressionSourceAdvisoryKeys(
      OFFICIAL_SERIES_SOURCE_TYPE,
      sourceId,
    );
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [sk1, sk2]);

    // Trust reads may hit missing/unauthorized F2-B relations. Those SQL errors
    // abort the current subtransaction; always open a SAVEPOINT so a caught
    // failure cannot poison the outer award TX (25P02).
    await client.query('SAVEPOINT pzd63_xp_trust');
    let trust;
    try {
      trust = await verifyOfficialSeriesTrustedForXp(
        client,
        sourceId,
        playerId,
        {
          alreadyTrustedPublication: attempt.alreadyTrustedPublication === true,
          provenanceKey: attempt.provenanceKey,
          testOnlyCertificateAuthorityCandidate: attempt.testOnlyCertificateAuthorityCandidate,
        },
      );
    } finally {
      try {
        await client.query('ROLLBACK TO SAVEPOINT pzd63_xp_trust');
      } catch {
        // ignore
      }
    }
    if (!trust.ok) {
      const before = await readPlayerProgression(client, playerId);
      await client.query('COMMIT');
      if (trust.reason === 'SOURCE_MISSING') {
        return emptyResult(before?.xp ?? 0, {
          sourceMissing: true,
          revision: before?.revision ?? 0,
          sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
          sourceId,
        });
      }
      if (trust.reason === 'OWNERSHIP_MISMATCH') {
        return emptyResult(before?.xp ?? 0, {
          ownershipRejected: true,
          awardedPlayerId: trust.ownerPlayerId ?? null,
          revision: before?.revision ?? 0,
          sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
          sourceId,
        });
      }
      return emptyResult(before?.xp ?? 0, {
        trustRejected: true,
        revision: before?.revision ?? 0,
        sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
        sourceId,
      });
    }

    const awardPlayerId = trust.playerId;
    if (attempt.awardedAtMs == null && trust.completedAtMs != null) {
      awardedAtMs = trust.completedAtMs;
    }

    const existingOwner = await readExistingAwardOwner(
      client,
      OFFICIAL_SERIES_SOURCE_TYPE,
      sourceId,
    );
    if (existingOwner !== null) {
      const before = await readPlayerProgression(client, awardPlayerId);
      await client.query('COMMIT');
      return emptyResult(before?.xp ?? 0, {
        duplicatePrevented: true,
        awardedPlayerId: existingOwner,
        revision: before?.revision ?? 0,
        sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
        sourceId,
      });
    }

    const [pk1, pk2] = progressionAdvisoryKeys(awardPlayerId);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [pk1, pk2]);

    const before = await readPlayerProgression(client, awardPlayerId);
    const previousXp = before?.xp ?? 0;
    assertSafeXpIncrement(previousXp, xpDelta);
    const previousLevel = levelForXp(previousXp);
    const nextTotalXp = previousXp + xpDelta;
    const nextSnap = snapshotForXp(nextTotalXp);
    const levelsGained = Math.max(0, nextSnap.level - previousLevel);
    // provisional revision: existing+1 or 1
    const nextRevision = (before?.revision ?? 0) + 1;

    const insert = await client.query<{ source_id: string }>(
      `INSERT INTO player_progression_award
         (source_type, source_id, player_id, rule_version, xp_delta,
          previous_level, awarded_level, levels_gained, awarded_total_xp,
          awarded_revision, frame_tier, awarded_at_ms, provenance)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (source_type, source_id) DO NOTHING
       RETURNING source_id`,
      [
        OFFICIAL_SERIES_SOURCE_TYPE,
        sourceId,
        awardPlayerId,
        ruleVersion,
        xpDelta,
        previousLevel,
        nextSnap.level,
        levelsGained,
        nextTotalXp,
        nextRevision,
        nextSnap.frameTier,
        awardedAtMs,
        attempt.provenance,
      ],
    );

    if ((insert.rowCount ?? 0) === 0) {
      const owner = await readExistingAwardOwner(
        client,
        OFFICIAL_SERIES_SOURCE_TYPE,
        sourceId,
      );
      await client.query('COMMIT');
      return emptyResult(previousXp, {
        duplicatePrevented: true,
        awardedPlayerId: owner,
        revision: before?.revision ?? 0,
        sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
        sourceId,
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

    const totalXp = Number(upsert.rows[0]?.xp ?? nextTotalXp);
    const revision = Number(upsert.rows[0]?.revision ?? nextRevision);
    if (totalXp !== nextTotalXp || revision !== nextRevision) {
      // Projection drift vs immutable receipt — abort rather than lie.
      throw new Error('PROGRESSION_AWARD_RECEIPT_MISMATCH');
    }
    await client.query('COMMIT');

    return {
      granted: true,
      duplicatePrevented: false,
      ownershipRejected: false,
      sourceMissing: false,
      trustRejected: false,
      xpDelta,
      totalXp,
      previousLevel,
      level: nextSnap.level,
      frameTier: nextSnap.frameTier,
      levelsGained,
      snapshot: nextSnap,
      revision,
      awardedPlayerId: awardPlayerId,
      sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
      sourceId,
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
    provenanceKey?: string;
    testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate;
    alreadyTrustedPublication?: boolean;
  } = {},
): Promise<ProgressionAwardResult | null> {
  if (!playerProgressionEnabled(opts.env ?? process.env)) return null;
  const canonical = canonicalizeSeriesUuid(seriesId);
  if (!canonical) throw new Error('PROGRESSION_AWARD_INVALID_SOURCE_ID');
  const result = await awardProgressionXp(pool, playerId, {
    sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
    sourceId: canonical,
    xpDelta: XP_PER_OFFICIAL_SERIES,
    provenance: opts.provenance ?? 'server_award',
    awardedAtMs: opts.awardedAtMs,
    ruleVersion: opts.ruleVersion,
    provenanceKey: opts.provenanceKey,
    testOnlyCertificateAuthorityCandidate: opts.testOnlyCertificateAuthorityCandidate,
    alreadyTrustedPublication: opts.alreadyTrustedPublication,
  });
  if (result.granted || result.duplicatePrevented) {
    try {
      await pool.query(
        `DELETE FROM player_progression_live_recovery WHERE series_id = $1::uuid`,
        [canonical],
      );
    } catch {
      // Recovery table may be absent pre-migration; ignore.
    }
  }
  return result;
}

export function publicProgressionProjection(xp: number): PublicProgressionWire {
  const level = levelForXp(xp);
  return { level, frameTier: frameTierForLevel(level) };
}

/** Server-authoritative Level 1 / 0 XP / neutral — no DB write. */
export function initialPrivateProgressionProjection(): PrivateProgressionWire {
  const snap = snapshotForXp(0);
  return {
    level: snap.level,
    frameTier: snap.frameTier,
    totalXP: snap.totalXp,
    xpIntoLevel: snap.xpIntoLevel,
    xpRequiredForNextLevel: snap.levelCost,
    ruleVersion: PROGRESSION_RULE_VERSION,
    revision: INITIAL_PROGRESSION_REVISION,
  };
}

/**
 * Own-profile projection. Successful no-row → initial revision=0 wire.
 * Never INSERT/UPDATE. Call only when flag ON and schema present.
 */
export function privateProgressionProjection(
  row: PlayerProgressionRow | null,
): PrivateProgressionWire {
  if (!row) return initialPrivateProgressionProjection();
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

/** HTTP wire fields after a granted official-series XP award. Omit when not granted. */
export function progressionAwardWire(
  result: ProgressionAwardResult | null | undefined,
): ProgressionAwardWire | undefined {
  if (!result?.granted) return undefined;
  return {
    granted: true,
    sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
    sourceId: result.sourceId,
    xpDelta: result.xpDelta,
    previousLevel: result.previousLevel,
    awardedLevel: result.level,
    levelsGained: result.levelsGained,
    awardedTotalXP: result.totalXp,
    frameTier: result.frameTier,
    revision: result.revision,
    ruleVersion: PROGRESSION_RULE_VERSION,
  };
}

/** Read-path immutable receipt when an official_series award ledger row exists. */
export async function progressionAwardWireForOfficialSeries(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  seriesId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProgressionAwardWire | undefined> {
  if (!playerProgressionEnabled(env)) return undefined;
  if (!(await progressionSchemaPresent(pool))) return undefined;
  const canonical = canonicalizeSeriesUuid(seriesId);
  if (!canonical) return undefined;
  try {
    const award = await pool.query<{
      player_id: string;
      xp_delta: string | number;
      previous_level: string | number;
      awarded_level: string | number;
      levels_gained: string | number;
      awarded_total_xp: string | number;
      awarded_revision: string | number;
      frame_tier: string;
      rule_version: string;
      source_type: string;
      source_id: string;
    }>(
      `SELECT player_id, xp_delta, previous_level, awarded_level, levels_gained,
              awarded_total_xp, awarded_revision, frame_tier, rule_version,
              source_type, source_id
       FROM player_progression_award
       WHERE source_type = $1
         AND source_id = $2`,
      [OFFICIAL_SERIES_SOURCE_TYPE, canonical],
    );
    const row = award.rows[0];
    if (!row) return undefined;
    if (row.player_id !== playerId) return undefined;
    return {
      granted: true,
      sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
      sourceId: row.source_id,
      xpDelta: Number(row.xp_delta),
      previousLevel: Number(row.previous_level),
      awardedLevel: Number(row.awarded_level),
      levelsGained: Number(row.levels_gained),
      awardedTotalXP: Number(row.awarded_total_xp),
      frameTier: row.frame_tier as ProfileFrameTier,
      revision: Number(row.awarded_revision),
      ruleVersion: row.rule_version,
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

