import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyDynamicFunMove,
  balanceForBoardSize,
  dynamicFunStateHash,
  dynamicFunStateToJson,
  DYNAMIC_FUN_BALANCE,
  DYNAMIC_FUN_BALANCE_V1,
  DYNAMIC_FUN_GENERATOR_V1,
  DYNAMIC_FUN_RULES_V1,
  DynamicFunFormatError,
  generateDynamicFunChallenge,
  parseDynamicFunState,
  replayDynamicFun,
  type DynamicFunState,
} from '../../../src/engine/dynamic-fun/ranked.mts';
import {
  comboUtilityMilli,
  DFD_CANONICAL_MATH_V1,
  fatigueWeight,
  fdlibmExp,
  fdlibmLog,
} from '../../../src/engine/dynamic-fun/canonical-math.mts';
import { buildPermutationPool, regularCatalog12 } from '../../../src/engine/dynamic-fun/director.mts';
import type { Move } from '../../../src/engine/core001v3/index.mts';

function gen(difficulty: 'easy' | 'medium' | 'hard', seed: number): DynamicFunState {
  const g = generateDynamicFunChallenge(difficulty, seed);
  assert.ok(!('error' in g), 'generation must succeed');
  return g.state;
}

function legalMoves(state: DynamicFunState): Move[] {
  const out: Move[] = [];
  const b = state.board;
  for (let o = 0; o < 3; o++) {
    if (b.offers[o]!.kind !== 'piece') continue;
    for (let r = 0; r < b.boardSize; r++) {
      for (let c = 0; c < b.boardSize; c++) {
        if (b.cells[r]![c] !== null) continue;
        if (b.blocked.some((x) => x.row === r && x.column === c)) continue;
        out.push({ offerIndex: o as 0 | 1 | 2, tap: { row: r, column: c } });
      }
    }
  }
  return out;
}

function playFirstLegal(state: DynamicFunState, n: number): { state: DynamicFunState; moves: Move[] } {
  const moves: Move[] = [];
  for (let i = 0; i < n && state.board.status === 'in_progress'; i++) {
    const legal = legalMoves(state);
    const move = legal[(i * 7) % legal.length]!;
    const out = applyDynamicFunMove(state, move);
    assert.equal(out.result.kind, 'applied');
    moves.push(move);
    state = out.state;
  }
  return { state, moves };
}

describe('PZD-64 1C ranked Dynamic Fun contract identities', () => {
  it('pins rules, generator, balance and math identities without colliding with v3/v4', () => {
    assert.equal(DYNAMIC_FUN_RULES_V1, 'core-001.v3.dynamic-fun.v1');
    assert.equal(DYNAMIC_FUN_GENERATOR_V1, 'gen-001.tournament.dynamic-fun.v1');
    assert.equal(DYNAMIC_FUN_BALANCE_V1, 'tournament.dynamic-fun.balance.v1');
    assert.equal(DFD_CANONICAL_MATH_V1, 'dfd-math.v1');
    assert.notEqual(DYNAMIC_FUN_RULES_V1, 'core-001.v3');
    assert.notEqual(DYNAMIC_FUN_RULES_V1, 'core-001.v4');
  });

  it('balance profiles are the owner-specified E/M/H tournament values (139 move budget)', () => {
    assert.deepEqual(DYNAMIC_FUN_BALANCE.easy, { boardSize: 5, moveLimit: 25, occupiedCount: 10, obstacleCount: 1 });
    assert.deepEqual(DYNAMIC_FUN_BALANCE.medium, { boardSize: 6, moveLimit: 22, occupiedCount: 15, obstacleCount: 2 });
    assert.deepEqual(DYNAMIC_FUN_BALANCE.hard, { boardSize: 7, moveLimit: 20, occupiedCount: 22, obstacleCount: 4 });
    const series = ['easy', 'easy', 'easy', 'medium', 'medium', 'hard'] as const;
    assert.equal(series.reduce((a, d) => a + DYNAMIC_FUN_BALANCE[d].moveLimit, 0), 139);
    assert.equal(balanceForBoardSize(8), null);
  });

  it('canonical math anchors are bit-stable', () => {
    assert.equal(fdlibmExp(0), 1);
    assert.equal(fdlibmLog(1), 0);
    assert.equal(fatigueWeight(0), 1);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(comboUtilityMilli), [0, 387, 613, 774, 898, 1000]);
  });
});

describe('PZD-64 1C fairness invariant', () => {
  it('same seed + same ordered moves => identical offers, pool, board, score and hash', () => {
    for (const [d, seed] of [['easy', 11], ['medium', 4242], ['hard', 0xdeadbeef]] as const) {
      const a = playFirstLegal(gen(d, seed), 40);
      const b = playFirstLegal(gen(d, seed), 40);
      assert.deepEqual(a.moves, b.moves);
      assert.equal(dynamicFunStateHash(a.state), dynamicFunStateHash(b.state));
      assert.deepEqual(dynamicFunStateToJson(a.state), dynamicFunStateToJson(b.state));
    }
  });

  it('generation ignores process identity / clock context (pure function of seed)', () => {
    const before = dynamicFunStateHash(gen('medium', 77));
    const saved = { ...process.env };
    process.env.PZD_PLAYER_ID = 'player-x';
    process.env.TZ = 'Pacific/Kiritimati';
    try {
      assert.equal(dynamicFunStateHash(gen('medium', 77)), before);
    } finally {
      process.env = saved;
    }
  });

  it('pool is a 12-piece permutation per cycle (each unique piece exactly once)', () => {
    for (const cycle of [0, 1, 7, 64]) {
      const pool = buildPermutationPool(123456, cycle);
      assert.equal(pool.length, 12);
      assert.equal(new Set(pool.map((p) => p.shape + '/' + p.direction)).size, 12);
    }
    assert.equal(regularCatalog12().length, 12);
  });
});

describe('PZD-64 1C authoritative transition order', () => {
  it('rejected moves never consume the pool nor change board/history', () => {
    const s = gen('easy', 5);
    let occupied: { row: number; column: number } | null = null;
    for (let r = 0; r < 5 && !occupied; r++) {
      for (let c = 0; c < 5; c++) if (s.board.cells[r]![c] !== null) { occupied = { row: r, column: c }; break; }
    }
    assert.ok(occupied);
    const out = applyDynamicFunMove(s, { offerIndex: 0, tap: occupied! });
    assert.equal(out.result.kind, 'rejected');
    assert.equal(out.state, s);
    assert.equal(dynamicFunStateHash(out.state), dynamicFunStateHash(s));
  });

  it('only the consumed slot changes; unselected offers are never replaced', () => {
    let s = gen('hard', 99);
    for (let i = 0; i < 12 && s.board.status === 'in_progress'; i++) {
      const legal = legalMoves(s);
      const move = legal[(i * 13) % legal.length]!;
      const out = applyDynamicFunMove(s, move);
      assert.equal(out.result.kind, 'applied');
      for (let o = 0; o < 3; o++) {
        if (o === move.offerIndex) continue;
        assert.deepEqual(out.state.board.offers[o], s.board.offers[o]);
      }
      assert.equal(out.state.generatedCount, s.generatedCount + (out.replenished ? 1 : 0));
      s = out.state;
    }
  });

  it('full replay from the pinned initial envelope reproduces the live hash', () => {
    const init = gen('medium', 31337);
    const live = playFirstLegal(init, 22);
    const replay = replayDynamicFun(dynamicFunStateToJson(init), live.moves);
    assert.equal(replay.stateHash, dynamicFunStateHash(live.state));
  });

  it('post-terminal and over-budget replays fail closed', () => {
    const init = gen('easy', 8);
    const live = playFirstLegal(init, 40);
    assert.equal(live.state.board.status, 'ended');
    assert.throws(
      () => replayDynamicFun(dynamicFunStateToJson(init), [...live.moves, live.moves[0]!]),
      DynamicFunFormatError,
    );
  });
});

describe('PZD-64 1C envelope parse fails closed on forgery', () => {
  const base = dynamicFunStateToJson(playFirstLegal(gen('medium', 2024), 5).state);
  const clone = () => JSON.parse(JSON.stringify(base));
  const expectCode = (json: unknown, code: string) => {
    assert.throws(() => parseDynamicFunState(json), (e: unknown) => e instanceof DynamicFunFormatError && e.code === code);
  };

  it('round-trips the legitimate envelope', () => {
    assert.deepEqual(dynamicFunStateToJson(parseDynamicFunState(clone())), base);
  });
  it('rejects wrong identities', () => {
    expectCode({ ...clone(), contract: 'core-001.v4' }, 'contract_mismatch');
    expectCode({ ...clone(), generatorVersion: 'gen-001.v2' }, 'generator_mismatch');
    expectCode({ ...clone(), balanceVersion: 'practice' }, 'balance_mismatch');
    expectCode({ ...clone(), mathVersion: 'platform' }, 'math_mismatch');
  });
  it('rejects unknown / missing fields', () => {
    expectCode({ ...clone(), extra: 1 }, 'unknown_envelope_field');
    const j = clone();
    delete j.supply;
    expectCode(j, 'missing_envelope_field');
  });
  it('rejects forged seeds, pools and counters', () => {
    expectCode({ ...clone(), subgameSeed: -1 }, 'invalid_seed');
    const swapped = clone();
    const pool = swapped.supply.remainingPool;
    if (pool.length >= 2) {
      [pool[0], pool[1]] = [pool[1], pool[0]];
      expectCode(swapped, 'pool_not_cycle_subsequence');
    }
    const forgedCount = clone();
    forgedCount.supply.generatedCount += 1;
    expectCode(forgedCount, 'pool_accounting_mismatch');
    const forgedRecent = clone();
    forgedRecent.supply.recentShapes = forgedRecent.supply.recentShapes.slice(1);
    expectCode(forgedRecent, 'recent_history_length_mismatch');
    const cycle = clone();
    cycle.supply.cycleIndex = 65;
    expectCode(cycle, 'invalid_cycle');
  });
  it('rejects forged future budget and profile mismatch', () => {
    const fut = clone();
    fut.board.futurePieces = fut.board.futurePieces.slice(1);
    assert.throws(() => parseDynamicFunState(fut), DynamicFunFormatError);
    const prof = clone();
    prof.board.moveLimit = 99;
    assert.throws(() => parseDynamicFunState(prof), DynamicFunFormatError);
  });
  it('hash covers the adaptive supply (different supply => different hash)', () => {
    const s = parseDynamicFunState(clone());
    const h = dynamicFunStateHash(s);
    const other = { ...s, recentShapes: [...s.recentShapes].reverse() };
    if (JSON.stringify(other.recentShapes) !== JSON.stringify(s.recentShapes)) {
      assert.notEqual(dynamicFunStateHash(other), h);
    }
  });
});
