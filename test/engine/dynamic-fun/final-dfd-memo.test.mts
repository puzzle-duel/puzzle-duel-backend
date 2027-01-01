import assert from 'node:assert/strict';
import test from 'node:test';
import { freezeState } from '../../../src/engine/core001v3/index.mts';
import {
  buildPermutationPool,
  selectFinalGeometricDynamicFunPiece,
  selectFinalGeometricDynamicFunPieceUncached,
  type DfdSupply,
} from '../../../src/engine/dynamic-fun/director.mts';
import {
  bindFinalCelestialRankedEngine,
  CELESTIAL_RANKED_BALANCE,
} from '../../../src/engine/dynamic-fun/celestial-ranked.mts';
import {
  generatePrivateCelestialRowPlan,
  privateCelestialPlanDigest,
} from '../../../src/engine/dynamic-fun/celestial-row-plan.mts';

test('exact bounded final-selector memo preserves order, seed, fill slot, state and independent returns', () => {
  for (const [difficulty, seed, ordinal] of [
    ['easy', 30711, 1],
    ['medium', 94172, 4],
    ['hard', 74291, 6],
  ] as const) {
    const balance = CELESTIAL_RANKED_BALANCE[difficulty];
    const plan = generatePrivateCelestialRowPlan(
      Buffer.alloc(32, 13), 'dfd-memo-regression', ordinal, balance.boardSize, balance.moveLimit,
    );
    const engine = bindFinalCelestialRankedEngine(plan, privateCelestialPlanDigest(plan), difficulty);
    const { board, supply } = engine.start(seed);
    const variants: readonly DfdSupply[] = [
      supply,
      { ...supply, sessionSeed: supply.sessionSeed ^ 42 },
      { ...supply, remainingPool: [...supply.remainingPool].reverse() },
      { ...supply, remainingPool: buildPermutationPool(supply.sessionSeed, supply.cycleIndex + 1) },
      { ...supply, recentShapes: ['circle', 'diamond'] },
      { ...supply, generatedCount: supply.generatedCount + 1 },
      { ...supply, cycleIndex: supply.cycleIndex + 1, remainingPool: [] },
    ];
    for (const s of variants) {
      for (const slot of [0, 1, 2] as const) {
        const cold = selectFinalGeometricDynamicFunPieceUncached(board, slot, s);
        const actual = selectFinalGeometricDynamicFunPiece(board, slot, s);
        assert.deepEqual(actual, cold);
        const hit = selectFinalGeometricDynamicFunPiece(board, slot, s);
        assert.deepEqual(hit, cold);
        assert.notStrictEqual(hit, actual);
        assert.notStrictEqual(hit.nextSupply, actual.nextSupply);
        assert.notStrictEqual(hit.nextSupply.remainingPool, actual.nextSupply.remainingPool);
        // Mutating a caller's copy cannot poison a later identical lookup.
        (hit.nextSupply.remainingPool as unknown[]).splice(0);
        assert.deepEqual(selectFinalGeometricDynamicFunPiece(board, slot, s), cold);
      }
    }
    const changed = freezeState({ ...board, score: board.score + 1, turnsUsed: board.turnsUsed + 1 });
    assert.deepEqual(
      selectFinalGeometricDynamicFunPiece(changed, 0, supply),
      selectFinalGeometricDynamicFunPieceUncached(changed, 0, supply),
    );
  }
});
