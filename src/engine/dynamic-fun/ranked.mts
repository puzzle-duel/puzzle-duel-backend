/**
 * PZD-64 Phase 1C — server-authoritative ranked Dynamic Fun contract.
 *
 * Ranked = CORE-001.v3 move physics + Dynamic Fun replenishment of the
 * consumed offer slot only. Mirrors client `tournament_dynamic_fun.dart`.
 *
 * Selection inputs are exclusively the subgame seed, pinned identities,
 * settled board, visible offers, turn index, pool inventory/cycle and recent
 * supply history. No player/account/device/wall-clock/latency/client RNG.
 */
import {
  applyMove,
  canonicalJsonV3,
  deriveTerminalExpectation,
  freezeState,
  parseGameState,
  parseInitialGameState,
  sha256HexOfUtf8,
  stateToJson,
  statesEqual,
  ValidationFailure,
  type GameState,
  type Move,
  type MoveApplied,
  type MoveResult,
  type MoveUnsafe,
  type OfferSlot,
  type Piece,
  type Shape,
} from '../core001v3/index.mts';
import { hasOrthogonalRun } from '../core001v3/board.mts';
import { DFD_CANONICAL_MATH_V1 } from './canonical-math.mts';
import {
  buildPermutationPool,
  DIRECTIONS,
  FATIGUE_HISTORY,
  generateDynamicFunCore,
  piecesEqual,
  placeholderSupply,
  selectDynamicFunPiece,
  SHAPES,
  waveMatchGroupCounts,
  type DfdBalance,
  type DfdSupply,
} from './director.mts';

export const DYNAMIC_FUN_RULES_V1 = 'core-001.v3.dynamic-fun.v1' as const;
export const DYNAMIC_FUN_GENERATOR_V1 = 'gen-001.tournament.dynamic-fun.v1' as const;
export const DYNAMIC_FUN_BALANCE_V1 = 'tournament.dynamic-fun.balance.v1' as const;
export const DYNAMIC_FUN_MAX_CYCLE = 64;

export type DynamicFunDifficulty = 'easy' | 'medium' | 'hard';

export const DYNAMIC_FUN_BALANCE: Readonly<Record<DynamicFunDifficulty, DfdBalance>> = Object.freeze({
  easy: Object.freeze({ boardSize: 5, moveLimit: 25, occupiedCount: 10, obstacleCount: 1 }),
  medium: Object.freeze({ boardSize: 6, moveLimit: 22, occupiedCount: 15, obstacleCount: 2 }),
  hard: Object.freeze({ boardSize: 7, moveLimit: 20, occupiedCount: 22, obstacleCount: 4 }),
});

export function balanceForBoardSize(boardSize: number): DfdBalance | null {
  if (boardSize === 5) return DYNAMIC_FUN_BALANCE.easy;
  if (boardSize === 6) return DYNAMIC_FUN_BALANCE.medium;
  if (boardSize === 7) return DYNAMIC_FUN_BALANCE.hard;
  return null;
}

export class DynamicFunFormatError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`DynamicFunFormatError(${code})`);
    this.name = 'DynamicFunFormatError';
    this.code = code;
  }
}

export type DynamicFunState = Readonly<{
  subgameSeed: number;
  board: GameState;
  cycleIndex: number;
  remainingPool: readonly Piece[];
  recentShapes: readonly Shape[];
  generatedCount: number;
}>;

function toSupply(state: DynamicFunState): DfdSupply {
  return {
    sessionSeed: state.subgameSeed,
    cycleIndex: state.cycleIndex,
    remainingPool: state.remainingPool,
    recentShapes: state.recentShapes,
    generatedCount: state.generatedCount,
  };
}

function fromSupply(board: GameState, supply: DfdSupply): DynamicFunState {
  return Object.freeze({
    subgameSeed: supply.sessionSeed,
    board,
    cycleIndex: supply.cycleIndex,
    remainingPool: Object.freeze([...supply.remainingPool]),
    recentShapes: Object.freeze([...supply.recentShapes]),
    generatedCount: supply.generatedCount,
  });
}

export function dynamicFunStateToJson(state: DynamicFunState): Record<string, unknown> {
  return {
    contract: DYNAMIC_FUN_RULES_V1,
    generatorVersion: DYNAMIC_FUN_GENERATOR_V1,
    balanceVersion: DYNAMIC_FUN_BALANCE_V1,
    mathVersion: DFD_CANONICAL_MATH_V1,
    subgameSeed: state.subgameSeed,
    board: stateToJson(state.board),
    supply: {
      cycleIndex: state.cycleIndex,
      remainingPool: state.remainingPool.map((p) => ({ shape: p.shape, direction: p.direction })),
      recentShapes: [...state.recentShapes],
      generatedCount: state.generatedCount,
    },
  };
}

/** SHA-256 of canonical JSON (ADR-E01 §8 bytes) of the full ranked envelope. */
export function dynamicFunStateHash(state: DynamicFunState): string {
  return sha256HexOfUtf8(canonicalJsonV3(dynamicFunStateToJson(state)));
}

export type DynamicFunChallenge = Readonly<{
  difficulty: DynamicFunDifficulty;
  state: DynamicFunState;
  candidateIndex: number;
  selectedScore: number;
}>;

/** Shared daily subgame generation. Inputs: difficulty + subgame seed only. */
export function generateDynamicFunChallenge(
  difficulty: DynamicFunDifficulty,
  subgameSeed: number,
): DynamicFunChallenge | { error: 'invalid_config' | 'generation_exhausted' } {
  if (!Number.isInteger(subgameSeed) || subgameSeed < 0 || subgameSeed > 0xffffffff) {
    return { error: 'invalid_config' };
  }
  const best = generateDynamicFunCore(DYNAMIC_FUN_BALANCE[difficulty], subgameSeed);
  if (best === null) return { error: 'generation_exhausted' };
  return {
    difficulty,
    state: fromSupply(best.state, best.supply),
    candidateIndex: best.candidateIndex,
    selectedScore: best.score,
  };
}

export type DynamicFunApplyResult = Readonly<{
  result: MoveResult;
  state: DynamicFunState;
  replenished: Piece | null;
  matchGroupCounts: readonly number[];
}>;

function offersEqual(a: OfferSlot, b: OfferSlot): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'spent' || b.kind === 'spent') return true;
  return a.shape === b.shape && a.direction === b.direction;
}

/**
 * placement → match groups → clear/shift waves → score → settled board →
 * replenish only the consumed slot → pool/history → terminal on real offers.
 * Rejected/unsafe moves leave pool, history and board unchanged.
 */
export function applyDynamicFunMove(state: DynamicFunState, move: Move): DynamicFunApplyResult {
  const board = state.board;
  const result = applyMove(board, move);
  if (result.kind !== 'applied') {
    return { result, state, replenished: null, matchGroupCounts: [] };
  }
  const unsafe = (): DynamicFunApplyResult => ({
    result: { ok: false, kind: 'unsafe', reason: 'invalid_final_state', state: board } as MoveUnsafe,
    state,
    replenished: null,
    matchGroupCounts: [],
  });

  const fillIndex = move.offerIndex;
  const placed = board.offers[fillIndex]!;
  if (placed.kind !== 'piece') return unsafe();
  let matchGroupCounts: number[];
  try {
    matchGroupCounts = waveMatchGroupCounts(
      board,
      { shape: placed.shape, direction: placed.direction },
      result,
    );
  } catch {
    return unsafe();
  }

  const after = result.finalState;
  for (let i = 0; i < board.offers.length; i++) {
    if (i === fillIndex) continue;
    if (!offersEqual(after.offers[i]!, board.offers[i]!)) return unsafe();
  }

  const filled = after.offers[fillIndex]!;
  if (filled.kind !== 'piece') {
    return {
      result,
      state: Object.freeze({ ...state, board: after }),
      replenished: null,
      matchGroupCounts,
    };
  }

  const selection = selectDynamicFunPiece(after, fillIndex, toSupply(state));
  const offers = after.offers.map((slot, i) =>
    i === fillIndex
      ? { kind: 'piece' as const, shape: selection.piece.shape, direction: selection.piece.direction }
      : slot,
  ) as unknown as GameState['offers'];
  const provisional = freezeState({ ...after, offers, status: 'in_progress', terminalReason: null });
  const terminal = deriveTerminalExpectation({
    turnsUsed: after.turnsUsed,
    moveLimit: after.moveLimit,
    candidate: provisional,
  });
  if (terminal.status !== after.status || terminal.reason !== after.terminalReason) return unsafe();
  try {
    const rewritten = freezeState({
      ...after,
      offers,
      status: terminal.status,
      terminalReason: terminal.reason,
    });
    if (hasOrthogonalRun(rewritten.cells)) return unsafe();
    const parsed = parseGameState(stateToJson(rewritten));
    if (!statesEqual(parsed, rewritten)) return unsafe();
    const applied: MoveApplied = {
      ok: true,
      kind: 'applied',
      landing: result.landing,
      turnsUsed: result.turnsUsed,
      scoreDelta: result.scoreDelta,
      waves: result.waves,
      finalState: rewritten,
    };
    return {
      result: applied,
      state: fromSupply(rewritten, selection.nextSupply),
      replenished: selection.piece,
      matchGroupCounts,
    };
  } catch (error) {
    if (error instanceof ValidationFailure || error instanceof Error) return unsafe();
    throw error;
  }
}

export type DynamicFunMoveTrace = Readonly<{
  landing: [number, number];
  scoreDelta: number;
  waves: { wave: number; cleared: [number, number][]; scoreDelta: number; matchGroupCount: number }[];
  comboCount: number;
  cumulativeComboByWave: number[];
  replenished: { shape: string; direction: string } | null;
}>;

/** Wire trace for one accepted ranked move (presentation + audit). */
export function dynamicFunMoveTrace(outcome: DynamicFunApplyResult): DynamicFunMoveTrace {
  const applied = outcome.result;
  if (applied.kind !== 'applied') throw new Error('trace requires an applied move');
  const cumulative: number[] = [];
  let running = 0;
  for (const g of outcome.matchGroupCounts) {
    running += g;
    cumulative.push(running);
  }
  return {
    landing: [applied.landing.row, applied.landing.column],
    scoreDelta: applied.scoreDelta,
    waves: applied.waves.map((w, i) => ({
      wave: w.wave,
      cleared: w.cleared.map((c) => [c.row, c.column] as [number, number]),
      scoreDelta: w.scoreDelta,
      matchGroupCount: outcome.matchGroupCounts[i]!,
    })),
    comboCount: running,
    cumulativeComboByWave: cumulative,
    replenished: outcome.replenished
      ? { shape: outcome.replenished.shape, direction: outcome.replenished.direction }
      : null,
  };
}

export type DynamicFunReplay = Readonly<{
  finalState: DynamicFunState;
  stateHash: string;
  steps: readonly DynamicFunApplyResult[];
}>;

/** Replays ordered accepted moves from a pinned initial envelope (fail closed). */
export function replayDynamicFun(initialState: unknown, moves: readonly Move[]): DynamicFunReplay {
  let state = parseDynamicFunState(initialState, { initial: true });
  const steps: DynamicFunApplyResult[] = [];
  if (moves.length > state.board.moveLimit) throw new DynamicFunFormatError('replay_move_limit_exceeded');
  for (const move of moves) {
    if (state.board.status !== 'in_progress') throw new DynamicFunFormatError('post_terminal_move');
    const outcome = applyDynamicFunMove(state, move);
    if (outcome.result.kind !== 'applied') {
      throw new DynamicFunFormatError(outcome.result.kind === 'rejected' ? 'move_rejected' : 'move_unsafe');
    }
    steps.push(outcome);
    state = outcome.state;
  }
  return { finalState: state, stateHash: dynamicFunStateHash(state), steps };
}

const ENVELOPE_KEYS = new Set([
  'contract',
  'generatorVersion',
  'balanceVersion',
  'mathVersion',
  'subgameSeed',
  'board',
  'supply',
]);
const SUPPLY_KEYS = new Set(['cycleIndex', 'remainingPool', 'recentShapes', 'generatedCount']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function parseShape(v: unknown): Shape | null {
  return typeof v === 'string' && (SHAPES as readonly string[]).includes(v) ? (v as Shape) : null;
}

/**
 * Closed-schema parse of a ranked envelope. Provenance is never proven by
 * parsing; only replay from a server-pinned initial state is authoritative.
 */
export function parseDynamicFunState(json: unknown, opts: { initial?: boolean } = {}): DynamicFunState {
  const fail = (code: string): never => {
    throw new DynamicFunFormatError(code);
  };
  if (!isPlainObject(json)) fail('malformed_envelope');
  const env = json as Record<string, unknown>;
  for (const key of Object.keys(env)) if (!ENVELOPE_KEYS.has(key)) fail('unknown_envelope_field');
  if (Object.keys(env).length !== ENVELOPE_KEYS.size) fail('missing_envelope_field');
  if (env.contract !== DYNAMIC_FUN_RULES_V1) fail('contract_mismatch');
  if (env.generatorVersion !== DYNAMIC_FUN_GENERATOR_V1) fail('generator_mismatch');
  if (env.balanceVersion !== DYNAMIC_FUN_BALANCE_V1) fail('balance_mismatch');
  if (env.mathVersion !== DFD_CANONICAL_MATH_V1) fail('math_mismatch');
  const seed = env.subgameSeed;
  if (!isInt(seed) || seed < 0 || seed > 0xffffffff) fail('invalid_seed');

  let board: GameState;
  try {
    board = opts.initial ? parseInitialGameState(env.board) : parseGameState(env.board);
  } catch {
    return fail('invalid_board');
  }
  if (board.rulesVersion !== 'core-001.v3') fail('board_rules_mismatch');
  const balance = balanceForBoardSize(board.boardSize);
  if (
    balance === null ||
    board.moveLimit !== balance.moveLimit ||
    board.blocked.length !== balance.obstacleCount
  ) {
    fail('balance_profile_mismatch');
  }
  const placeholders = placeholderSupply(board.moveLimit);
  const consumed = Math.min(board.turnsUsed, placeholders.length);
  const expectedFuture = placeholders.slice(consumed);
  if (board.futurePieces.length !== expectedFuture.length) fail('future_budget_mismatch');
  for (let i = 0; i < expectedFuture.length; i++) {
    if (!piecesEqual(board.futurePieces[i]!, expectedFuture[i]!)) fail('future_placeholder_mismatch');
  }

  const supply = env.supply;
  if (!isPlainObject(supply)) fail('malformed_supply');
  const sup = supply as Record<string, unknown>;
  for (const key of Object.keys(sup)) if (!SUPPLY_KEYS.has(key)) fail('unknown_supply_field');
  if (Object.keys(sup).length !== SUPPLY_KEYS.size) fail('missing_supply_field');
  const cycle = sup.cycleIndex;
  const generated = sup.generatedCount;
  const poolRaw = sup.remainingPool;
  const recentRaw = sup.recentShapes;
  if (!isInt(cycle) || cycle < 0 || cycle > DYNAMIC_FUN_MAX_CYCLE) fail('invalid_cycle');
  if (!isInt(generated)) fail('invalid_generated_count');
  if (!Array.isArray(poolRaw) || poolRaw.length > 12) fail('invalid_pool');
  if (!Array.isArray(recentRaw)) fail('invalid_recent');

  const pool: Piece[] = [];
  for (const raw of poolRaw as unknown[]) {
    if (!isPlainObject(raw) || Object.keys(raw).length !== 2 || !('shape' in raw) || !('direction' in raw)) {
      fail('invalid_pool_piece');
    }
    const r = raw as Record<string, unknown>;
    const shape = parseShape(r.shape);
    const direction =
      typeof r.direction === 'string' && (DIRECTIONS as readonly string[]).includes(r.direction)
        ? (r.direction as Piece['direction'])
        : null;
    if (shape === null || direction === null) return fail('invalid_pool_piece');
    pool.push(Object.freeze({ shape, direction }));
  }
  const permutation = buildPermutationPool(seed as number, cycle as number);
  let cursor = 0;
  for (const piece of pool) {
    while (cursor < permutation.length && !piecesEqual(permutation[cursor]!, piece)) cursor += 1;
    if (cursor >= permutation.length) fail('pool_not_cycle_subsequence');
    cursor += 1;
  }
  if (generated !== 12 * (cycle as number) + 12 - pool.length) fail('pool_accounting_mismatch');
  const replenishments = Math.min(board.turnsUsed, board.moveLimit - 1);
  if (generated !== 3 + replenishments) fail('generated_count_mismatch');

  const recent: Shape[] = [];
  for (const raw of recentRaw as unknown[]) {
    const shape = parseShape(raw);
    if (shape === null) return fail('invalid_recent_shape');
    recent.push(shape);
  }
  const expectedRecent = Math.min(generated as number, FATIGUE_HISTORY);
  if (recent.length !== expectedRecent) fail('recent_history_length_mismatch');

  return Object.freeze({
    subgameSeed: seed as number,
    board,
    cycleIndex: cycle as number,
    remainingPool: Object.freeze(pool),
    recentShapes: Object.freeze(recent),
    generatedCount: generated as number,
  });
}
