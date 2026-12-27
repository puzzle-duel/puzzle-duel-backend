/** PZD-64 Phase 1E — isolated server-authoritative Celestial Flow candidate.
 * No live registry/HTTP/persistence wiring. Never trust client state or traces.
 */
import {
  applyPlacement, applyShift, clearMatches, canonicalJsonV3,
  deriveTerminalExpectation, freezeState, parseGameState, parseInitialGameState,
  sha256HexOfUtf8, stateToJson, statesEqual,
  type Coordinate, type GameState, type Move, type MoveResult, type MoveUnsafe,
  type Piece, type WaveResult, type OfferSlot,
} from '../core001v3/index.mts';
import { freezeOffers } from '../core001v3/types.mts';
import { hasOrthogonalRun, occupiedCount } from '../core001v3/board.mts';
import {
  generateDynamicFunCore, scanMatchGroups, selectDynamicFunPiece,
  generateGeometricDynamicFunCore, selectGeometricDynamicFunPiece,
  generateFinalGeometricDynamicFunCore, selectFinalGeometricDynamicFunPiece,
  placeholderSupply, buildPermutationPool, piecesEqual, FATIGUE_HISTORY, SHAPES, DIRECTIONS,
  type DfdBalance, type DfdSupply,
} from './director.mts';
import { clearGeometricPieceMatches, hasGeometricMatch, scanGeometricPieceGroups, clearGeometricPieceMatchesV2, hasGeometricMatchV2, scanGeometricPieceGroupsV2 } from '../shared/geometric-piece.mts';
import {
  CELESTIAL_MAX_ROWS_PER_TURN, CELESTIAL_MAX_WAVES_PER_TURN,
  CELESTIAL_PRIVATE_ROW_PLAN_VERSION, celestialRankedRowCapacity,
  privateCelestialPlanDigest, privateCelestialPreviewAt,
  type PrivateCelestialRowPlan, type CelestialRow,
} from './celestial-row-plan.mts';

export const CELESTIAL_RANKED_RULES = 'core-001.v3.celestial-flow.v1' as const;
export const CELESTIAL_RANKED_GENERATOR = 'gen-001.tournament.celestial-flow.v1' as const;
export const CELESTIAL_RANKED_BALANCE_VERSION = 'tournament.celestial-flow.balance.v1' as const;
export type CelestialDifficulty = 'easy' | 'medium' | 'hard';
export const CELESTIAL_RANKED_BALANCE: Readonly<Record<CelestialDifficulty, DfdBalance>> = Object.freeze({
  easy: Object.freeze({ boardSize: 7, moveLimit: 21, obstacleCount: 4, occupiedCount: 22 }),
  medium: Object.freeze({ boardSize: 6, moveLimit: 18, obstacleCount: 2, occupiedCount: 15 }),
  hard: Object.freeze({ boardSize: 5, moveLimit: 15, obstacleCount: 1, occupiedCount: 10 }),
});

export const GEOMETRIC_RANKED_EXPERIMENT = 'core-001.v3.celestial-flow.geometric.candidate.v1' as const;

/** Final candidate is intentionally not a legacy wire contract. */
export const FINAL_GEOMETRIC_RANKED_EXPERIMENT = 'core-001.v3.celestial-flow.geometric.candidate.v2' as const;
// Promoted identity uses the exact simulated resolver, but a distinct durable
// contract; offline experimental snapshots can never enter this wire epoch.
export const FINAL_CELESTIAL_RANKED_RULES = 'core-001.v3.celestial-flow.geometric.v2' as const;
export const FINAL_CELESTIAL_RANKED_GENERATOR = 'gen-001.tournament.celestial-flow.geometric.v2' as const;
export const FINAL_CELESTIAL_RANKED_BALANCE = 'tournament.celestial-flow.balance.geometric.v2' as const;
type RankedExperiment = typeof GEOMETRIC_RANKED_EXPERIMENT | typeof FINAL_GEOMETRIC_RANKED_EXPERIMENT | typeof FINAL_CELESTIAL_RANKED_RULES;

export function isCelestialRankedRules(value: unknown): value is typeof CELESTIAL_RANKED_RULES | typeof FINAL_CELESTIAL_RANKED_RULES {
  return value === CELESTIAL_RANKED_RULES || value === FINAL_CELESTIAL_RANKED_RULES;
}
export function celestialGeneratorFor(rules: unknown): typeof CELESTIAL_RANKED_GENERATOR | typeof FINAL_CELESTIAL_RANKED_GENERATOR {
  if (rules === FINAL_CELESTIAL_RANKED_RULES) return FINAL_CELESTIAL_RANKED_GENERATOR;
  if (rules === CELESTIAL_RANKED_RULES) return CELESTIAL_RANKED_GENERATOR;
  throw new Error('CELESTIAL_RULES_UNSUPPORTED');
}
export function celestialRulesOf(state: CelestialRankedState) {
  if (state.experiment === FINAL_CELESTIAL_RANKED_RULES) return FINAL_CELESTIAL_RANKED_RULES;
  if (state.experiment !== undefined) throw new Error('geometric_experiment_not_wire_eligible');
  return CELESTIAL_RANKED_RULES;
}

export type CelestialRankedState = Readonly<{
  /** Only present for offline candidate; never serialized by the legacy contract. */
  experiment?: RankedExperiment;
  board: GameState;
  supply: DfdSupply;
  planDigest: string;
  cursor: number;
}>;

export type CelestialRankedEvent =
  | Readonly<{ kind: 'wave'; rowNumber: number; wave: WaveResult; matchGroupCount: number }>
  | Readonly<{ kind: 'row'; rowIndex: number; entered: CelestialRow; exited: CelestialRow;
      blockedAfter: readonly Coordinate[]; preview: readonly CelestialRow[] }>;

export type CelestialRankedOutcome = Readonly<{
  result: MoveResult;
  state: CelestialRankedState;
  events: readonly CelestialRankedEvent[];
  comboCount: number;
  replenished: Piece | null;
}>;

function freezeSupply(supply: DfdSupply): DfdSupply {
  return Object.freeze({
    ...supply,
    remainingPool: Object.freeze(supply.remainingPool.map(piece => Object.freeze({ ...piece }))),
    recentShapes: Object.freeze([...supply.recentShapes]),
  });
}

export function celestialRankedStateToJson(state: CelestialRankedState): Record<string, unknown> {
  const contract = celestialRulesOf(state);
  return {
    contract,
    generatorVersion: celestialGeneratorFor(contract),
    balanceVersion: contract === FINAL_CELESTIAL_RANKED_RULES ? FINAL_CELESTIAL_RANKED_BALANCE : CELESTIAL_RANKED_BALANCE_VERSION,
    rowPlanVersion: CELESTIAL_PRIVATE_ROW_PLAN_VERSION,
    rowPlanDigest: state.planDigest,
    cursor: state.cursor,
    board: stateToJson(state.board),
    supply: state.supply,
  };
}

export function celestialRankedStateHash(state: CelestialRankedState): string {
  return sha256HexOfUtf8(canonicalJsonV3(celestialRankedStateToJson(state)));
}

/** Server-only structural parser. Never establishes plan provenance by itself. */
export function parseCelestialRankedState(raw: unknown, initial = false): CelestialRankedState {
  const object = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== keys.length ||
        keys.some(key => !Object.hasOwn(value, key))) throw new Error('CELESTIAL_SNAPSHOT_SCHEMA');
    return value as Record<string, unknown>;
  };
  const integer = (value: unknown, min: number, max: number): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error('CELESTIAL_SNAPSHOT_INTEGER');
    }
    return value;
  };
  const env = object(raw, ['contract', 'generatorVersion', 'balanceVersion', 'rowPlanVersion',
    'rowPlanDigest', 'cursor', 'board', 'supply']);
  if (!isCelestialRankedRules(env.contract) ||
      env.generatorVersion !== celestialGeneratorFor(env.contract) ||
      env.balanceVersion !== (env.contract === FINAL_CELESTIAL_RANKED_RULES ? FINAL_CELESTIAL_RANKED_BALANCE : CELESTIAL_RANKED_BALANCE_VERSION) ||
      env.rowPlanVersion !== CELESTIAL_PRIVATE_ROW_PLAN_VERSION ||
      typeof env.rowPlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(env.rowPlanDigest)) throw new Error('CELESTIAL_SNAPSHOT_CONTRACT');
  const board = initial ? parseInitialGameState(env.board) : parseGameState(env.board);
  const balance = Object.values(CELESTIAL_RANKED_BALANCE).find(b => b.boardSize === board.boardSize);
  if (!balance) throw new Error('CELESTIAL_SNAPSHOT_BALANCE');
  const final = env.contract === FINAL_CELESTIAL_RANKED_RULES;
  const obstacles = final ? 0 : balance.obstacleCount;
  const digest = env.rowPlanDigest as string;
  const cursor = integer(env.cursor, 0, board.turnsUsed * CELESTIAL_MAX_ROWS_PER_TURN);
  if (board.boardSize !== balance.boardSize || board.moveLimit !== balance.moveLimit ||
      (final ? hasGeometricMatchV2(board.cells) : hasOrthogonalRun(board.cells)) || board.blocked.length > obstacles ||
      (initial && (cursor !== 0 || board.blocked.length !== obstacles ||
        occupiedCount(board.cells) !== balance.occupiedCount))) throw new Error('CELESTIAL_SNAPSHOT_BOARD');
  const expectedFuture = placeholderSupply(board.moveLimit).slice(Math.min(board.turnsUsed, board.moveLimit - 1));
  if (board.futurePieces.length !== expectedFuture.length ||
      expectedFuture.some((piece, idx) => !piecesEqual(piece, board.futurePieces[idx]!))) {
    throw new Error('CELESTIAL_SNAPSHOT_FUTURE');
  }
  const sup = object(env.supply, ['sessionSeed', 'cycleIndex', 'remainingPool', 'recentShapes', 'generatedCount']);
  const sessionSeed = integer(sup.sessionSeed, 0, 0xffffffff);
  const cycleIndex = integer(sup.cycleIndex, 0, 64);
  const generatedCount = integer(sup.generatedCount, 3, 3 + balance.moveLimit - 1);
  if (!Array.isArray(sup.remainingPool) || sup.remainingPool.length > 12 ||
      !Array.isArray(sup.recentShapes)) throw new Error('CELESTIAL_SNAPSHOT_SUPPLY');
  const remainingPool = sup.remainingPool.map(value => {
    const p = object(value, ['shape', 'direction']);
    if (!SHAPES.includes(p.shape as Piece['shape']) || !DIRECTIONS.includes(p.direction as Piece['direction'])) {
      throw new Error('CELESTIAL_SNAPSHOT_PIECE');
    }
    return Object.freeze({ shape: p.shape as Piece['shape'], direction: p.direction as Piece['direction'] });
  });
  const recentShapes = sup.recentShapes.map(value => {
    if (!SHAPES.includes(value as Piece['shape'])) throw new Error('CELESTIAL_SNAPSHOT_SHAPE');
    return value as Piece['shape'];
  });
  const permutation = buildPermutationPool(sessionSeed, cycleIndex);
  let poolCursor = 0;
  for (const piece of remainingPool) {
    while (poolCursor < permutation.length && !piecesEqual(permutation[poolCursor]!, piece)) poolCursor++;
    if (poolCursor >= permutation.length) throw new Error('CELESTIAL_SNAPSHOT_POOL');
    poolCursor++;
  }
  if (generatedCount !== 12 * cycleIndex + 12 - remainingPool.length ||
      recentShapes.length !== Math.min(generatedCount, FATIGUE_HISTORY)) throw new Error('CELESTIAL_SNAPSHOT_ACCOUNTING');
  const state = Object.freeze({
    board, cursor, planDigest: digest,
    ...(final ? { experiment: FINAL_CELESTIAL_RANKED_RULES } as const : {}),
    supply: freezeSupply({ sessionSeed, cycleIndex, remainingPool, recentShapes, generatedCount }),
  });
  if (generatedCount !== 3 + Math.min(board.turnsUsed, balance.moveLimit - 1)) throw new Error('CELESTIAL_SNAPSHOT_GENERATED');
  return state;
}


/** A bound immutable plan is shared by all players of one subgame.
 * The digest must come from the trusted manifest, not a client.
 * This primitive receives only trusted internal snapshots; persistence parsing
 * and command idempotency belong to the later adjudication integration.
 */
type RankedGeometry = Readonly<{
  experiment?: RankedExperiment;
  generate: typeof generateDynamicFunCore;
  select: typeof selectDynamicFunPiece;
  hasMatch: typeof hasOrthogonalRun;
  clear: typeof clearMatches;
  scan: typeof scanMatchGroups;
}>;
const legacyGeometry: RankedGeometry = {
  generate: generateDynamicFunCore, select: selectDynamicFunPiece, hasMatch: hasOrthogonalRun,
  clear: clearMatches, scan: scanMatchGroups,
};
const sharedGeometry: RankedGeometry = {
  experiment: GEOMETRIC_RANKED_EXPERIMENT, generate: generateGeometricDynamicFunCore,
  select: selectGeometricDynamicFunPiece, hasMatch: hasGeometricMatch,
  clear: clearGeometricPieceMatches, scan: scanGeometricPieceGroups,
};

const finalGeometry: RankedGeometry = {
  experiment: FINAL_GEOMETRIC_RANKED_EXPERIMENT, generate: generateFinalGeometricDynamicFunCore,
  select: selectFinalGeometricDynamicFunPiece, hasMatch: hasGeometricMatchV2,
  clear: clearGeometricPieceMatchesV2, scan: scanGeometricPieceGroupsV2,
};

/** Separate final offline epoch; no legacy serialization or live registry. */
export function bindFinalGeometricRankedExperiment(plan: PrivateCelestialRowPlan, expectedDigest: string, difficulty: CelestialDifficulty) {
  const engine = bindWithGeometry(plan, expectedDigest, difficulty, finalGeometry);
  return Object.freeze({ start: engine.start, apply: engine.apply });
}

export function bindFinalCelestialRankedEngine(plan: PrivateCelestialRowPlan, expectedDigest: string, difficulty: CelestialDifficulty) {
  return bindWithGeometry(plan, expectedDigest, difficulty, { ...finalGeometry, experiment: FINAL_CELESTIAL_RANKED_RULES });
}

export function bindCelestialRankedEngine(
  plan: PrivateCelestialRowPlan,
  expectedDigest: string,
  difficulty: CelestialDifficulty,
) {
  return bindWithGeometry(plan, expectedDigest, difficulty, legacyGeometry);
}

/** Offline-only candidate: no snapshot, recovery, hash, or ranked publication. */
export function bindGeometricRankedExperiment(plan: PrivateCelestialRowPlan, expectedDigest: string, difficulty: CelestialDifficulty) {
  const engine = bindWithGeometry(plan, expectedDigest, difficulty, sharedGeometry);
  return Object.freeze({ start: engine.start, apply: engine.apply });
}

function bindWithGeometry(plan: PrivateCelestialRowPlan, expectedDigest: string, difficulty: CelestialDifficulty, geometry: RankedGeometry) {
  const balance = CELESTIAL_RANKED_BALANCE[difficulty];
  if (!balance || plan.version !== CELESTIAL_PRIVATE_ROW_PLAN_VERSION ||
      plan.boardSize !== balance.boardSize || plan.moveLimit !== balance.moveLimit ||
      plan.rows.length !== celestialRankedRowCapacity(balance.moveLimit)) {
    throw new Error('celestial_plan_contract_mismatch');
  }
  // Copy and freeze once: caller mutation cannot change a pinned plan.
  const pinned: PrivateCelestialRowPlan = Object.freeze({
    ...plan,
    rows: Object.freeze(plan.rows.map(row => {
      if (row.length !== balance.boardSize ||
          row.filter(p => p !== null).length < balance.boardSize - 2 ||
          row.filter(p => p !== null).length > balance.boardSize - 1 ||
          row.some(p => p !== null && (!['circle', 'diamond', 'triangle'].includes(p.shape) ||
            !['up', 'right', 'down', 'left'].includes(p.direction))) ||
          row.some((p, i) => p !== null && i >= 2 &&
            row[i - 1]?.shape === p.shape && row[i - 2]?.shape === p.shape)) {
        throw new Error('celestial_plan_invalid_row');
      }
      return Object.freeze(row.map(p => p === null ? null : Object.freeze({ ...p })));
    })),
  });
  const digest = privateCelestialPlanDigest(pinned);
  if (digest !== expectedDigest) throw new Error('celestial_plan_digest_mismatch');

  function start(subgameSeed: number): CelestialRankedState {
    const generated = geometry.generate(balance, subgameSeed);
    if (generated === null) throw new Error('celestial_initial_generation_failed');
    const board = parseInitialGameState(stateToJson(generated.state));
    return Object.freeze({ board, supply: freezeSupply(generated.supply), planDigest: digest, cursor: 0, ...(geometry.experiment === undefined ? {} : { experiment: geometry.experiment }) });
  }

  function requireBound(state: CelestialRankedState): void {
    if (state.experiment !== geometry.experiment ||
        ((geometry.experiment === FINAL_GEOMETRIC_RANKED_EXPERIMENT || geometry.experiment === FINAL_CELESTIAL_RANKED_RULES) && state.board.blocked.length !== 0) || state.planDigest !== digest || state.board.boardSize !== balance.boardSize ||
        state.board.moveLimit !== balance.moveLimit || !Number.isSafeInteger(state.cursor) ||
        state.cursor < 0 || state.cursor > state.board.turnsUsed * CELESTIAL_MAX_ROWS_PER_TURN ||
        state.supply.generatedCount !== 3 + Math.min(state.board.turnsUsed, balance.moveLimit - 1)) {
      throw new Error('celestial_state_binding_invalid');
    }
  }

  /** Strict server-only persisted snapshot parser. Structural validation is
   * not provenance: caller still checks the ledger/replay hash and binding.
   */
  function restore(raw: unknown, initial = false): CelestialRankedState {
    const state = parseCelestialRankedState(raw, initial);
    requireBound(state);
    return state;
  }

  /** Explicit allowlist: no plan, key, future rows or adaptive supply inventory. */
  function publicSnapshot(state: CelestialRankedState) {
    requireBound(state);
    const { futurePieces: _future, ...visibleBoard } = stateToJson(state.board);
    const contract = celestialRulesOf(state);
    return {
      contract,
      generatorVersion: celestialGeneratorFor(contract),
      balanceVersion: contract === FINAL_CELESTIAL_RANKED_RULES ? FINAL_CELESTIAL_RANKED_BALANCE : CELESTIAL_RANKED_BALANCE_VERSION,
      rowPlanDigest: digest,
      cursor: state.cursor,
      preview: privateCelestialPreviewAt(pinned, state.cursor),
      board: visibleBoard,
      stateHash: celestialRankedStateHash(state),
    };
  }

  function apply(state: CelestialRankedState, move: Move): CelestialRankedOutcome {
    requireBound(state);
    const original = state.board;
    const empty = (result: MoveResult): CelestialRankedOutcome => ({
      result, state, events: Object.freeze([]), comboCount: 0, replenished: null,
    });
    const unsafe = (reason: MoveUnsafe['reason'] = 'invalid_final_state') =>
      empty({ ok: false, kind: 'unsafe', reason, state: original });
    if (!Number.isInteger(move.offerIndex) || move.offerIndex < 0 || move.offerIndex > 2 ||
        !Number.isInteger(move.tap.row) || !Number.isInteger(move.tap.column)) {
      return unsafe('tap_out_of_bounds');
    }
    if (geometry.hasMatch(original.cells)) return unsafe('unresolved_pre_move_match');
    const placed = applyPlacement(original, move);
    if (placed.kind !== 'applied') return empty(placed);
    let cells = placed.cells;
    let blocked = original.blocked;
    let cursor = state.cursor;
    let pending = 0;
    let comboCount = 0;
    let scoreDelta = 0;
    const waves: WaveResult[] = [];
    const events: CelestialRankedEvent[] = [];
    function settle(rowNumber: number): boolean {
      const localBound = Math.floor(occupiedCount(cells) / 3);
      let localWaves = 0;
      for (;;) {
        const match = geometry.clear(cells);
        if (!match.foundMatch) return true;
        if (waves.length >= CELESTIAL_MAX_WAVES_PER_TURN || localWaves >= localBound) return false;
        const scan = geometry.scan(cells);
        if (scan.groups < 1 || scan.cleared.size !== match.uniqueClearedCount ||
            match.cleared.some(c => !scan.cleared.has(`${c.row},${c.column}`))) {
          throw new Error('celestial_match_group_corrupt');
        }
        const shift = applyShift(match.cells, blocked);
        if (occupiedCount(shift.cells) !== occupiedCount(cells) - match.uniqueClearedCount) {
          throw new Error('celestial_shift_corrupt');
        }
        const wave = waves.length + 1;
        const delta = match.uniqueClearedCount * 100 * wave;
        scoreDelta += delta;
        if (!Number.isSafeInteger(scoreDelta) || !Number.isSafeInteger(original.score + scoreDelta)) {
          throw new Error('celestial_score_overflow');
        }
        const reward: WaveResult = Object.freeze({
          wave, cleared: match.cleared, moved: shift.moved, scoreDelta: delta,
        });
        waves.push(reward);
        events.push(Object.freeze({ kind: 'wave', rowNumber, wave: reward, matchGroupCount: scan.groups }));
        pending += scan.groups;
        comboCount += scan.groups;
        cells = shift.cells;
        localWaves++;
      }
    }

    try {
      if (!settle(0)) return unsafe('cascade_bound_exceeded');
      while (pending > 0) {
        const consumed = cursor - state.cursor;
        if (consumed + pending > CELESTIAL_MAX_ROWS_PER_TURN) return unsafe('cascade_bound_exceeded');
        pending--;
        const entered = pinned.rows[cursor];
        if (!entered) throw new Error('celestial_plan_exhausted');
        const exited = cells[cells.length - 1]!;
        const rowIndex = cursor++;
        cells = [entered, ...cells.slice(0, -1)];
        blocked = Object.freeze(blocked.filter(c => c.row + 1 < balance.boardSize)
          .map(c => Object.freeze({ row: c.row + 1, column: c.column })));
        events.push(Object.freeze({
          kind: 'row', rowIndex, entered, exited, blockedAfter: blocked,
          preview: privateCelestialPreviewAt(pinned, cursor),
        }));
        if (!settle(cursor - state.cursor)) return unsafe('cascade_bound_exceeded');
      }
      if (cursor - state.cursor !== comboCount) return unsafe();
      const consumption = placed.offerConsumption;
      let supply = state.supply;
      let replenished: Piece | null = null;
      const offers: OfferSlot[] = [...original.offers];
      const futurePieces = consumption.kind === 'replace' ? consumption.remainingFuture : [];
      offers[move.offerIndex] = consumption.kind === 'replace'
        ? { kind: 'piece', ...consumption.replacement } : { kind: 'spent' };
      let board = freezeState({
        ...original, cells, blocked, turnsUsed: placed.turnsUsed,
        score: original.score + scoreDelta, offers: freezeOffers(offers), futurePieces,
        status: 'in_progress', terminalReason: null,
      });
      if (consumption.kind === 'replace') {
        const pick = geometry.select(board, move.offerIndex, supply);
        replenished = pick.piece;
        supply = freezeSupply(pick.nextSupply);
        offers[move.offerIndex] = { kind: 'piece', ...replenished };
        board = freezeState({ ...board, offers: freezeOffers(offers) });
      }
      const terminal = deriveTerminalExpectation({ turnsUsed: board.turnsUsed, moveLimit: board.moveLimit, candidate: board });
      const finalState = freezeState({ ...board, status: terminal.status, terminalReason: terminal.reason });
      if (geometry.hasMatch(finalState.cells) ||
          !statesEqual(parseGameState(stateToJson(finalState)), finalState)) return unsafe();
      const next: CelestialRankedState = Object.freeze({ board: finalState, supply, planDigest: digest, cursor, ...(geometry.experiment === undefined ? {} : { experiment: geometry.experiment }) });
      requireBound(next);
      return {
        result: Object.freeze({
          ok: true, kind: 'applied', landing: placed.landing, turnsUsed: placed.turnsUsed,
          scoreDelta, waves: Object.freeze(waves), finalState,
        }),
        state: next, events: Object.freeze(events), comboCount, replenished,
      };
    } catch {
      // Atomic failure, never truncate a reward or consume a row on rejection.
      return unsafe();
    }
  }

  /** Replay from server-owned initial seed and plan, not from a claimed score. */
  function replay(subgameSeed: number, moves: readonly Move[]) {
    let state = start(subgameSeed);
    if (moves.length > balance.moveLimit) throw new Error('celestial_replay_move_limit');
    const outcomes: CelestialRankedOutcome[] = [];
    for (const move of moves) {
      const outcome = apply(state, move);
      if (outcome.result.kind !== 'applied') throw new Error('celestial_replay_nonaccepted_move');
      outcomes.push(outcome);
      state = outcome.state;
    }
    return { state, stateHash: celestialRankedStateHash(state), outcomes: Object.freeze(outcomes) };
  }
  /** Recovery/replay from the exact pinned initial envelope, not a regenerated seed. */
  function replayPinned(initial: unknown, moves: readonly Move[]) {
    let state = restore(initial, true);
    if (moves.length > balance.moveLimit) throw new Error('celestial_replay_move_limit');
    const outcomes: CelestialRankedOutcome[] = [];
    for (const move of moves) {
      const outcome = apply(state, move);
      if (outcome.result.kind !== 'applied') throw new Error('celestial_replay_nonaccepted_move');
      outcomes.push(outcome);
      state = outcome.state;
    }
    return { state, stateHash: celestialRankedStateHash(state), outcomes: Object.freeze(outcomes) };
  }

  return Object.freeze({ start, apply, replay, restore, replayPinned, publicSnapshot });
}

export type BoundCelestialRankedEngine = ReturnType<typeof bindCelestialRankedEngine>;
