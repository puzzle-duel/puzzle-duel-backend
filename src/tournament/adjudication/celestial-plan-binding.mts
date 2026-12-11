/** Resolve a ranked plan exclusively through the owned server claim and
 * pinned manifest. No client-supplied plan digest is authoritative.
 */
import type pg from 'pg';
import {
  bindCelestialRankedEngine, celestialRankedStateHash,
  CELESTIAL_RANKED_RULES, CELESTIAL_RANKED_GENERATOR,
  type BoundCelestialRankedEngine, type CelestialDifficulty,
} from '../../engine/dynamic-fun/celestial-ranked.mts';
import { privateCelestialPlanDigest } from '../../engine/dynamic-fun/celestial-row-plan.mts';
import { loadCelestialPlan } from '../uat/celestial-manifest-store.mts';
import { findUtcDailyManifestByDigest } from '../uat/postgres-utc-daily-manifests.mts';
import type { TrustedChallengeBinding } from './trusted-challenge.mts';

/** Read within the caller's transaction; immutable plan and manifest. */
export async function loadBoundCelestialEngine(
  db: pg.Pool | pg.PoolClient, binding: TrustedChallengeBinding,
): Promise<BoundCelestialRankedEngine> {
  if (binding.rulesVersion !== CELESTIAL_RANKED_RULES ||
      binding.generatorVersion !== CELESTIAL_RANKED_GENERATOR ||
      !Number.isInteger(binding.subgameOrdinal) || binding.subgameOrdinal < 1 ||
      binding.subgameOrdinal > 6 || !binding.rankedInitialJson) {
    throw new Error('CELESTIAL_CHALLENGE_INVALID');
  }
  const claim = await db.query<{ manifest_digest: string }>(
    'SELECT manifest_digest FROM public.tournament_daily_claim WHERE series_id=$1 AND player_id=$2',
    [binding.seriesKey, binding.playerId],
  );
  if (claim.rowCount !== 1) throw new Error('CELESTIAL_CLAIM_UNBOUND');
  const manifest = await findUtcDailyManifestByDigest(db, claim.rows[0]!.manifest_digest.trim());
  const subgame = manifest?.subgames[binding.subgameOrdinal - 1];
  if (!manifest || !subgame || subgame.ordinal !== binding.subgameOrdinal ||
      subgame.challengeId !== binding.challengeId || subgame.generatorVersion !== binding.generatorVersion ||
      subgame.contentVersion !== binding.contentVersion) {
    throw new Error('CELESTIAL_MANIFEST_BINDING_INVALID');
  }
  const plan = await loadCelestialPlan(db, manifest, binding.subgameOrdinal);
  const difficulty: CelestialDifficulty = binding.subgameOrdinal <= 3 ? 'easy' :
    binding.subgameOrdinal <= 5 ? 'medium' : 'hard';
  const engine = bindCelestialRankedEngine(plan, privateCelestialPlanDigest(plan), difficulty);
  const pinned = engine.restore(subgame.initialState, true);
  const bound = engine.restore(binding.rankedInitialJson, true);
  if (celestialRankedStateHash(pinned) !== binding.initialStateDigest ||
      celestialRankedStateHash(bound) !== binding.initialStateDigest) {
    throw new Error('CELESTIAL_CHALLENGE_DIGEST_MISMATCH');
  }
  return engine;
}
