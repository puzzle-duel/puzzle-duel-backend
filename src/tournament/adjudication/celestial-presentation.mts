/** Immutable public move receipt for future ranked Celestial UI.
 * Never serialize rankedStateJson, engine, plan bytes or adaptive supply.
 */
import { type Move } from '../../engine/core001v3/index.mts';
import { FINAL_CELESTIAL_RANKED_RULES, type BoundCelestialRankedEngine, type CelestialRankedEvent } from '../../engine/dynamic-fun/celestial-ranked.mts';
import type { PreparedRankedMove } from './ranked-move-core.mts';

export const CELESTIAL_PRESENTATION_VERSION = 'celestial-flow.presentation.v1' as const;
export const FINAL_CELESTIAL_PRESENTATION_VERSION = 'celestial-flow.presentation.geometric.v2' as const;
export type CelestialPresentation = Readonly<{
  version: typeof CELESTIAL_PRESENTATION_VERSION | typeof FINAL_CELESTIAL_PRESENTATION_VERSION;
  beforeHash: string;
  afterHash: string;
  placement: Readonly<{
    offerIndex: number;
    tap: readonly [number, number];
    landing: readonly [number, number];
  }>;
  comboCount: number;
  scoreDelta: number;
  events: readonly CelestialRankedEvent[];
  snapshot: ReturnType<BoundCelestialRankedEngine['publicSnapshot']>;
}>;

export function buildCelestialPresentation(
  engine: BoundCelestialRankedEngine,
  move: Move,
  prepared: Extract<PreparedRankedMove, { ok: true }>,
): CelestialPresentation {
  if (!prepared.next.celestial || !prepared.celestialEvents ||
      prepared.celestialComboCount === undefined) {
    throw new Error('CELESTIAL_PRESENTATION_MISSING');
  }
  const snapshot = engine.publicSnapshot(prepared.next.celestial);
  if (snapshot.stateHash !== prepared.afterHash) throw new Error('CELESTIAL_PRESENTATION_HASH');
  // All events are produced by the bound engine; row preview exposes at most
  // the four entries legitimately visible after that accepted row.
  return Object.freeze({
    version: snapshot.contract === FINAL_CELESTIAL_RANKED_RULES ? FINAL_CELESTIAL_PRESENTATION_VERSION : CELESTIAL_PRESENTATION_VERSION,
    beforeHash: prepared.beforeHash,
    afterHash: prepared.afterHash,
    placement: Object.freeze({
      offerIndex: move.offerIndex,
      tap: Object.freeze([move.tap.row, move.tap.column] as const),
      landing: Object.freeze([prepared.applied.landing.row, prepared.applied.landing.column] as const),
    }),
    comboCount: prepared.celestialComboCount,
    scoreDelta: prepared.applied.scoreDelta,
    events: prepared.celestialEvents,
    snapshot,
  });
}
