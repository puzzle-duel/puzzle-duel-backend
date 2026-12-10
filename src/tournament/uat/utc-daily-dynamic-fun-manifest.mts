/**
 * PZD-64 Phase 1C — shared UTC daily Dynamic Fun manifest.
 *
 * Inputs: UTC date, subgame ordinal, attempt and pinned identities only.
 * Every player claiming the day receives identical envelopes per subgame.
 */
import { createHash } from 'node:crypto';
import {
  DYNAMIC_FUN_BALANCE_V1,
  DYNAMIC_FUN_GENERATOR_V1,
  dynamicFunStateToJson,
  generateDynamicFunChallenge,
  type DynamicFunDifficulty,
} from '../../engine/dynamic-fun/ranked.mts';
import { canonicalJsonV3 } from '../../engine/core001v3/index.mts';
import {
  digestManifestPayload,
  type PinnedDailyManifest,
  type PinnedSubgameChallenge,
} from '../claims/pinned-manifest-registry.mts';

export const DYNAMIC_FUN_DAILY_VERSION = 'pzd-daily-dfd-v1';
const PROFILES: readonly DynamicFunDifficulty[] = ['easy', 'easy', 'easy', 'medium', 'medium', 'hard'];
const ATTEMPTS = 64;

function validUtcDate(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const millis = Date.parse(day + 'T00:00:00.000Z');
  return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === day;
}

function previousDay(day: string): string {
  return new Date(Date.parse(day + 'T00:00:00.000Z') - 86400000).toISOString().slice(0, 10);
}

export function dynamicFunDailySeed(day: string, ordinal: number, attempt: number): number {
  return createHash('sha256')
    .update(
      [
        'PZD-DAILY-001',
        DYNAMIC_FUN_DAILY_VERSION,
        DYNAMIC_FUN_GENERATOR_V1,
        DYNAMIC_FUN_BALANCE_V1,
        day,
        ordinal,
        attempt,
      ].join('|'),
    )
    .digest()
    .readUInt32BE(0);
}

/** Board-only fingerprint: same-slot adjacent days never share a start board. */
function boardFingerprint(initialState: unknown): string {
  const board =
    typeof initialState === 'object' && initialState !== null && 'board' in initialState
      ? (initialState as { board: unknown }).board
      : initialState;
  return createHash('sha256').update(canonicalJsonV3(board)).digest('hex');
}

export function generateUtcDailyDynamicFunManifest(
  utcDate: string,
  pinnedNeighbors: readonly PinnedDailyManifest[] = [],
): PinnedDailyManifest {
  if (!validUtcDate(utcDate)) throw new Error('DAILY_MANIFEST_INVALID_DATE');
  const seen = new Set<string>();
  const contentVersion = DYNAMIC_FUN_DAILY_VERSION + ':' + utcDate;
  const subgames: PinnedSubgameChallenge[] = PROFILES.map((profile, index) => {
    const ordinal = index + 1;
    const prior = generateDynamicFunChallenge(profile, dynamicFunDailySeed(previousDay(utcDate), ordinal, 0));
    if (!('error' in prior)) seen.add(boardFingerprint(dynamicFunStateToJson(prior.state)));
    for (const neighbor of pinnedNeighbors) {
      const comparison = neighbor.subgames[index];
      if (neighbor.subgames.length !== 6 || !comparison || comparison.ordinal !== ordinal) {
        throw new Error('DAILY_MANIFEST_NEIGHBOR_CORRUPT');
      }
      seen.add(boardFingerprint(comparison.initialState));
    }
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const candidate = generateDynamicFunChallenge(profile, dynamicFunDailySeed(utcDate, ordinal, attempt));
      if ('error' in candidate) continue;
      const initialState = dynamicFunStateToJson(candidate.state);
      const hash = boardFingerprint(initialState);
      if (seen.has(hash)) continue;
      seen.add(hash);
      return {
        ordinal,
        challengeId: 'daily-dfd-' + utcDate + '-' + ordinal,
        generatorVersion: DYNAMIC_FUN_GENERATOR_V1,
        contentVersion,
        initialState,
      };
    }
    throw new Error('DAILY_MANIFEST_GENERATION_EXHAUSTED');
  });
  return { digest: digestManifestPayload(contentVersion, subgames), contentVersion, subgames };
}
