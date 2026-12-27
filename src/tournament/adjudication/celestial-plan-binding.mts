/** Resolve a ranked plan exclusively through the owned server claim and
 * pinned manifest. No client-supplied plan digest is authoritative.
 */
import type pg from 'pg';
import {
  bindCelestialRankedEngine, bindFinalCelestialRankedEngine, celestialRankedStateHash,
  FINAL_CELESTIAL_RANKED_RULES, isCelestialRankedRules, celestialGeneratorFor,
  type BoundCelestialRankedEngine, type CelestialDifficulty,
} from '../../engine/dynamic-fun/celestial-ranked.mts';
import { privateCelestialPlanDigest, type PrivateCelestialRowPlan } from '../../engine/dynamic-fun/celestial-row-plan.mts';
import { loadValidatedCelestialEngine } from '../uat/celestial-manifest-store.mts';
import { findUtcDailyManifestByDigest } from '../uat/postgres-utc-daily-manifests.mts';
import type { TrustedChallengeBinding } from './trusted-challenge.mts';
import type { PinnedDailyManifest } from '../claims/pinned-manifest-registry.mts';

/** Read within the caller's transaction; immutable plan and manifest. */
export async function loadBoundCelestialEngine(
  db: pg.Pool | pg.PoolClient, binding: TrustedChallengeBinding,
): Promise<BoundCelestialRankedEngine> {
  assertBindingShape(binding);
  const claim = await db.query<{ manifest_digest: string }>(
    'SELECT manifest_digest FROM public.tournament_daily_claim WHERE series_id=$1 AND player_id=$2',
    [binding.seriesKey, binding.playerId],
  );
  if (claim.rowCount !== 1) throw new Error('CELESTIAL_CLAIM_UNBOUND');
  const digest = claim.rows[0]!.manifest_digest.trim();
  const manifest = await findUtcDailyManifestByDigest(db, digest);
  if (!manifest) throw new Error('CELESTIAL_MANIFEST_BINDING_INVALID');
  return loadCelestialEngineFromClaimManifest(db, binding, digest, manifest);
}

function assertBindingShape(binding: TrustedChallengeBinding): void {
  if (!isCelestialRankedRules(binding.rulesVersion) ||
      binding.generatorVersion !== celestialGeneratorFor(binding.rulesVersion) ||
      !Number.isInteger(binding.subgameOrdinal) || binding.subgameOrdinal < 1 ||
      binding.subgameOrdinal > 6 || !binding.rankedInitialJson) {
    throw new Error('CELESTIAL_CHALLENGE_INVALID');
  }
}

/** Internal replay helper: caller must have read the exact owned claim and
 * manifest from durable storage in this same proof. Never accepts client data,
 * caches across requests, or grants authorization on its own. Each ordinal's
 * persisted private plan and both initial-state hashes are still verified. */
export async function loadCelestialEngineFromClaimManifest(
  db: pg.Pool | pg.PoolClient, binding: TrustedChallengeBinding,
  ownedClaimDigest: string, manifest: PinnedDailyManifest,
): Promise<BoundCelestialRankedEngine> {
  assertBindingShape(binding);
  const engine = await loadValidatedCelestialEngine(db, manifest, binding.subgameOrdinal);
  return verifyCelestialProofEngine(binding, ownedClaimDigest, manifest, engine);
}

/** Only for durable plans loaded and verified within the current proof. */
export function bindCelestialEngineFromProofPlan(
  binding: TrustedChallengeBinding, ownedClaimDigest: string,
  manifest: PinnedDailyManifest, plan: PrivateCelestialRowPlan,
): BoundCelestialRankedEngine {
  assertBindingShape(binding);
  const subgame = manifest.subgames[binding.subgameOrdinal - 1];
  if (manifest.digest !== ownedClaimDigest.trim() || !subgame || subgame.ordinal !== binding.subgameOrdinal ||
      subgame.challengeId !== binding.challengeId || subgame.generatorVersion !== binding.generatorVersion ||
      subgame.contentVersion !== binding.contentVersion) {
    throw new Error('CELESTIAL_MANIFEST_BINDING_INVALID');
  }
  const expectedDigest = (subgame.initialState as Record<string, unknown>).rowPlanDigest;
  if (plan.ordinal !== binding.subgameOrdinal || plan.manifestId !== manifest.contentVersion ||
      typeof expectedDigest !== 'string' || privateCelestialPlanDigest(plan) !== expectedDigest) {
    throw new Error('CELESTIAL_PLAN_BINDING_INVALID');
  }
  const difficulty: CelestialDifficulty = binding.subgameOrdinal <= 3 ? 'easy' :
    binding.subgameOrdinal <= 5 ? 'medium' : 'hard';
  const engine = (binding.rulesVersion === FINAL_CELESTIAL_RANKED_RULES ? bindFinalCelestialRankedEngine : bindCelestialRankedEngine)(plan, expectedDigest, difficulty);
  return verifyCelestialProofEngine(binding, ownedClaimDigest, manifest, engine);
}

/** The proof engine must be the ordinal-specific engine just built from the
 * durable batch. No cached or client-supplied engine is accepted by callers. */
export function verifyCelestialProofEngine(
  binding: TrustedChallengeBinding, ownedClaimDigest: string,
  manifest: PinnedDailyManifest, engine: BoundCelestialRankedEngine,
): BoundCelestialRankedEngine {
  assertBindingShape(binding);
  const subgame = manifest.subgames[binding.subgameOrdinal - 1];
  if (manifest.digest !== ownedClaimDigest.trim() || !subgame || subgame.ordinal !== binding.subgameOrdinal ||
      subgame.challengeId !== binding.challengeId || subgame.generatorVersion !== binding.generatorVersion ||
      subgame.contentVersion !== binding.contentVersion) {
    throw new Error('CELESTIAL_MANIFEST_BINDING_INVALID');
  }
  const pinned = engine.restore(subgame.initialState, true);
  const bound = engine.restore(binding.rankedInitialJson, true);
  if (celestialRankedStateHash(pinned) !== binding.initialStateDigest ||
      celestialRankedStateHash(bound) !== binding.initialStateDigest) {
    throw new Error('CELESTIAL_CHALLENGE_DIGEST_MISMATCH');
  }
  return engine;
}
