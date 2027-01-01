/**
 * PZD-63 trusted official-series eligibility for XP awards.
 * Reuses F2-B authorizePublishedSeries (provenance seal + six verified
 * subgames + ownership) — completion row alone is insufficient.
 */
import type pg from 'pg';

import { authorizePublishedSeries } from '../results/f2b-publication.mts';
import { CertifiedResultAuthorityCandidate } from '../results/verified-evidence-certificate.mts';

export type OfficialSeriesTrustOutcome =
  | {
      readonly ok: true;
      readonly playerId: string;
      readonly seriesId: string;
      readonly completedAtMs?: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'TRUST_UNVERIFIED'
        | 'OWNERSHIP_MISMATCH'
        | 'SOURCE_MISSING'
        | 'KEY_UNCONFIGURED';
      readonly ownerPlayerId?: string;
    };

export interface OfficialSeriesTrustOptions {
  /** When true, caller already completed a trusted F2-B publish in-process. */
  readonly alreadyTrustedPublication?: boolean;
  /** Required unless alreadyTrustedPublication. */
  readonly provenanceKey?: string;
  readonly testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate;
}

/**
 * Verify official series may mint XP for claimedPlayerId.
 * Prefer authorizePublishedSeries; post-publish path may skip re-HMAC via
 * alreadyTrustedPublication after structural ownership check.
 */
export async function verifyOfficialSeriesTrustedForXp(
  db: pg.Pool | pg.PoolClient,
  seriesId: string,
  claimedPlayerId: string,
  options: OfficialSeriesTrustOptions = {},
): Promise<OfficialSeriesTrustOutcome> {
  if (!claimedPlayerId) {
    return { ok: false, reason: 'OWNERSHIP_MISMATCH' };
  }

  if(options.testOnlyCertificateAuthorityCandidate){
    if(!(options.testOnlyCertificateAuthorityCandidate instanceof CertifiedResultAuthorityCandidate) ||
      options.alreadyTrustedPublication===true)throw new Error('CERTIFICATE_TEST_ONLY_REQUIRED');
    const certified=await options.testOnlyCertificateAuthorityCandidate.readOne(db,seriesId);
    if(!certified)return {ok:false,reason:'TRUST_UNVERIFIED'};
    if(certified.result.playerId!==claimedPlayerId)
      return {ok:false,reason:'OWNERSHIP_MISMATCH',ownerPlayerId:certified.result.playerId};
    return {ok:true,playerId:certified.result.playerId,seriesId:certified.result.seriesId,completedAtMs:certified.completedAtMs};
  }

  if (options.alreadyTrustedPublication === true) {
    const owner = await loadCompletionOwner(db, seriesId);
    if (!owner) return { ok: false, reason: 'SOURCE_MISSING' };
    if (owner.playerId !== claimedPlayerId) {
      return {
        ok: false,
        reason: 'OWNERSHIP_MISMATCH',
        ownerPlayerId: owner.playerId,
      };
    }
    return {
      ok: true,
      playerId: owner.playerId,
      seriesId,
      completedAtMs: owner.completedAtMs,
    };
  }

  const key = options.provenanceKey;
  if (typeof key !== 'string' || key.length < 32) {
    return { ok: false, reason: 'KEY_UNCONFIGURED' };
  }

  const eligibility = await authorizePublishedSeries(db, seriesId, key);
  if (!eligibility.authorized) {
    return { ok: false, reason: 'TRUST_UNVERIFIED' };
  }
  if (eligibility.playerId !== claimedPlayerId) {
    return {
      ok: false,
      reason: 'OWNERSHIP_MISMATCH',
      ownerPlayerId: eligibility.playerId,
    };
  }

  const owner = await loadCompletionOwner(db, seriesId);
  return {
    ok: true,
    playerId: eligibility.playerId,
    seriesId: eligibility.seriesId,
    completedAtMs: owner?.completedAtMs,
  };
}

async function loadCompletionOwner(
  db: pg.Pool | pg.PoolClient,
  seriesId: string,
): Promise<{ playerId: string; completedAtMs: number } | null> {
  try {
    const result = await db.query<{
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
    if (isMissingRelation(error) || isInvalidUuid(error)) return null;
    throw error;
  }
}

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: string }).code === '42P01';
}

function isInvalidUuid(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: string }).code === '22P02';
}
