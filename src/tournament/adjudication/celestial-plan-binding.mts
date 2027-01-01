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
import { loadValidatedCelestialEngine,validateFreshCelestialPlanRow,type CelestialPlanRow } from '../uat/celestial-manifest-store.mts';
import { parseStored } from '../uat/postgres-utc-daily-manifests.mts';
import { ExactCelestialPlanCache } from './exact-celestial-plan-cache.mts';
import type { TrustedChallengeBinding } from './trusted-challenge.mts';
import type { PinnedDailyManifest } from '../claims/pinned-manifest-registry.mts';

const validatedMovePlans=new ExactCelestialPlanCache<BoundCelestialRankedEngine>(48);

/** One owned DB lookup each move instead of three round trips. Exact bytes
 * and trusted binding identity must match the prevalidated computation
 * before reusing the immutable engine. Proof replay keeps its independent
 * strict durable checks and never uses this move-path cache. */
export async function loadBoundCelestialEngine(
  db: pg.Pool | pg.PoolClient, binding: TrustedChallengeBinding,
): Promise<BoundCelestialRankedEngine> {
  assertBindingShape(binding);
  const result=await db.query<CelestialPlanRow&{claim_digest:string;manifest_digest:string;content_version:string;manifest_text:string}>(`
    SELECT c.manifest_digest AS claim_digest,m.manifest_digest,m.content_version,m.manifest_text,
      p.manifest_id,p.row_plan_version,p.board_size,p.move_limit,p.row_capacity,p.row_payload,p.row_plan_digest
    FROM public.tournament_daily_claim c
    JOIN public.tournament_utc_daily_manifest m ON m.manifest_digest=c.manifest_digest
    JOIN public.tournament_celestial_row_plan p ON p.manifest_digest=c.manifest_digest AND p.subgame_ordinal=$3
    WHERE c.series_id=$1 AND c.player_id=$2
  `,[binding.seriesKey,binding.playerId,binding.subgameOrdinal]);
  if(result.rowCount!==1||!result.rows[0])throw new Error('CELESTIAL_PLAN_BINDING_INVALID');
  const row=result.rows[0];
  const digest=row.claim_digest.trim();
  if(!/^[a-f0-9]{64}$/.test(digest)||row.manifest_digest.trim()!==digest)throw new Error('CELESTIAL_MANIFEST_BINDING_INVALID');
  return validatedMovePlans.resolve({
    key:digest+':'+binding.subgameOrdinal,
    manifestText:row.manifest_text,
    planBytes:row.row_payload,
    rowIdentity:JSON.stringify([row.content_version,row.manifest_id,row.row_plan_version,row.board_size,
      row.move_limit,row.row_capacity,row.row_plan_digest]),
    bindingIdentity:JSON.stringify([binding.subgameOrdinal,binding.challengeId,binding.rulesVersion,
      binding.generatorVersion,binding.contentVersion,binding.initialStateDigest,binding.rankedInitialJson]),
  },()=>{
    const manifest=parseStored(row.manifest_text,digest,row.content_version);
    const engine=validateFreshCelestialPlanRow(manifest,binding.subgameOrdinal,row);
    return verifyCelestialProofEngine(binding,digest,manifest,engine);
  });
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
