/**
 * PZD-64 Phase 1C — ranked ruleset dispatch.
 *
 * `core-001.v3` remains byte-identical (full replay per move, unchanged
 * hashes). `core-001.v3.dynamic-fun.v1` wraps the v3 board in the ranked
 * Dynamic Fun envelope whose hash covers the adaptive supply state.
 */
import {
  applyMove,
  parseGameState,
  parseInitialGameState,
  replayCore001V3,
  stateHashV3,
  stateToJson,
  type GameState,
  type Move,
  type MoveApplied,
} from '../../engine/core001v3/index.mts';
import {
  applyDynamicFunMove,
  dynamicFunMoveTrace,
  dynamicFunStateHash,
  dynamicFunStateToJson,
  DYNAMIC_FUN_RULES_V1,
  parseDynamicFunState,
  type DynamicFunMoveTrace,
  type DynamicFunState,
} from '../../engine/dynamic-fun/ranked.mts';

import {
  CELESTIAL_RANKED_RULES, FINAL_CELESTIAL_RANKED_RULES, celestialRulesOf, isCelestialRankedRules,
  parseCelestialRankedState, celestialRankedStateHash,
  celestialRankedStateToJson, type CelestialRankedState,
  type BoundCelestialRankedEngine, type CelestialRankedEvent,
} from '../../engine/dynamic-fun/celestial-ranked.mts';

export const CELESTIAL_FLOW_RANKED_RULES = CELESTIAL_RANKED_RULES;
export const FINAL_CELESTIAL_FLOW_RANKED_RULES = FINAL_CELESTIAL_RANKED_RULES;
export { isCelestialRankedRules };
export const LEGACY_RANKED_RULES = 'core-001.v3' as const;
export const DYNAMIC_FUN_RANKED_RULES = DYNAMIC_FUN_RULES_V1;
export type RankedRulesVersion = typeof LEGACY_RANKED_RULES | typeof DYNAMIC_FUN_RANKED_RULES | typeof CELESTIAL_FLOW_RANKED_RULES | typeof FINAL_CELESTIAL_FLOW_RANKED_RULES;

export function isRankedRulesVersion(value: unknown): value is RankedRulesVersion {
  return value === LEGACY_RANKED_RULES || value === DYNAMIC_FUN_RANKED_RULES || isCelestialRankedRules(value);
}

/** Explicit rules column value, never inferred from client input. */
export function requireRankedRulesVersion(value: unknown): RankedRulesVersion {
  if (!isRankedRulesVersion(value)) throw new Error('RULES_VERSION_UNSUPPORTED');
  return value;
}

/** Server-owned manifest payload → rules (envelope carries `contract`). */
export function rulesOfManifestState(raw: unknown): RankedRulesVersion {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && 'contract' in raw) {
    if ((raw as { contract?: unknown }).contract === DYNAMIC_FUN_RANKED_RULES) {
      return DYNAMIC_FUN_RANKED_RULES;
    }
    const contract = (raw as { contract?: unknown }).contract;
    if (isCelestialRankedRules(contract)) return contract;
    throw new Error('RULES_VERSION_UNSUPPORTED');
  }
  return LEGACY_RANKED_RULES;
}

export type RankedRuntime = Readonly<{
  rulesVersion: RankedRulesVersion;
  /** CORE-001.v3 board view (status, score, offers, cells). */
  board: GameState;
  /** Present only for the Dynamic Fun ruleset. */
  dynamicFun: DynamicFunState | null;
  celestial?: CelestialRankedState;
}>;

function legacy(board: GameState): RankedRuntime {
  return Object.freeze({ rulesVersion: LEGACY_RANKED_RULES, board, dynamicFun: null });
}

function dynamic(state: DynamicFunState): RankedRuntime {
  return Object.freeze({ rulesVersion: DYNAMIC_FUN_RANKED_RULES, board: state.board, dynamicFun: state });
}

function celestial(state: CelestialRankedState): RankedRuntime {
  return Object.freeze({ rulesVersion: celestialRulesOf(state), board: state.board, dynamicFun: null, celestial: state });
}

export function parseRankedInitial(rules: RankedRulesVersion, raw: unknown): RankedRuntime {
  if (rules === LEGACY_RANKED_RULES) return legacy(parseInitialGameState(raw));
  if (isCelestialRankedRules(rules)) {
    const result = celestial(parseCelestialRankedState(raw, true));
    if (result.rulesVersion !== rules) throw new Error('RULES_VERSION_UNSUPPORTED');
    return result;
  }
  return dynamic(parseDynamicFunState(raw, { initial: true }));
}

export function parseRankedState(rules: RankedRulesVersion, raw: unknown): RankedRuntime {
  if (rules === LEGACY_RANKED_RULES) return legacy(parseGameState(raw));
  if (isCelestialRankedRules(rules)) {
    const result = celestial(parseCelestialRankedState(raw));
    if (result.rulesVersion !== rules) throw new Error('RULES_VERSION_UNSUPPORTED');
    return result;
  }
  return dynamic(parseDynamicFunState(raw));
}

/** Persisted / wire JSON (legacy = v3 GameState JSON; DFD = envelope). */
export function rankedToJson(state: RankedRuntime): Record<string, unknown> {
  if (state.celestial) return celestialRankedStateToJson(state.celestial);
  return state.dynamicFun ? dynamicFunStateToJson(state.dynamicFun) : stateToJson(state.board);
}

export function rankedHash(state: RankedRuntime): string {
  if (state.celestial) return celestialRankedStateHash(state.celestial);
  return state.dynamicFun ? dynamicFunStateHash(state.dynamicFun) : stateHashV3(state.board);
}

export type RankedApply =
  | Readonly<{
      kind: 'applied';
      applied: MoveApplied;
      next: RankedRuntime;
      /** Authoritative presentation trace (DFD only). */
      trace: DynamicFunMoveTrace | null;
      celestialEvents?: readonly CelestialRankedEvent[];
      celestialComboCount?: number;
    }>
  | Readonly<{ kind: 'rejected' | 'unsafe' }>;

export function applyRankedMove(state: RankedRuntime, move: Move, engine?: BoundCelestialRankedEngine): RankedApply {
  if (isCelestialRankedRules(state.rulesVersion)) {
    if (!engine || !state.celestial || celestialRulesOf(state.celestial) !== state.rulesVersion) return { kind: 'unsafe' };
    try {
      const outcome = engine.apply(engine.restore(celestialRankedStateToJson(state.celestial)), move);
      if (outcome.result.kind !== 'applied') return { kind: outcome.result.kind };
      return { kind: 'applied', applied: outcome.result, next: celestial(outcome.state),
        trace: null, celestialEvents: outcome.events, celestialComboCount: outcome.comboCount };
    } catch { return { kind: 'unsafe' }; }
  }
  if (state.dynamicFun === null) {
    const r = applyMove(state.board, move);
    if (r.kind !== 'applied') return { kind: r.kind };
    return { kind: 'applied', applied: r, next: legacy(r.finalState), trace: null };
  }
  const outcome = applyDynamicFunMove(state.dynamicFun, move);
  if (outcome.result.kind !== 'applied') return { kind: outcome.result.kind };
  return {
    kind: 'applied',
    applied: outcome.result,
    next: dynamic(outcome.state),
    trace: dynamicFunMoveTrace(outcome),
  };
}

export type RankedReplayStep = Readonly<{
  applied: MoveApplied;
  beforeHash: string;
  afterHash: string;
}>;

export type RankedReplay =
  | Readonly<{ ok: true; finalState: RankedRuntime; stateHash: string; steps: readonly RankedReplayStep[] }>
  | Readonly<{ ok: false }>;

/** Full deterministic replay from the server-pinned initial state. */
export function replayRanked(
  rules: RankedRulesVersion,
  initialRaw: unknown,
  moves: readonly Move[],
  engine?: BoundCelestialRankedEngine,
): RankedReplay {
  if (isCelestialRankedRules(rules) && !engine) return { ok: false };
  if (rules === LEGACY_RANKED_RULES) {
    const r = replayCore001V3({
      initialState: initialRaw,
      moves: moves.map((m) => ({ offerIndex: m.offerIndex, tap: [m.tap.row, m.tap.column] })),
    });
    if (!r.ok) return { ok: false };
    const steps: RankedReplayStep[] = [];
    let before = stateHashV3(parseInitialGameState(initialRaw));
    for (const applied of r.applied) {
      const after = stateHashV3(applied.finalState);
      steps.push({ applied, beforeHash: before, afterHash: after });
      before = after;
    }
    return { ok: true, finalState: legacy(r.finalState), stateHash: r.stateHash, steps };
  }
  let state: RankedRuntime;
  try {
    state = isCelestialRankedRules(rules) && engine
      ? celestial(engine.restore(initialRaw, true)) : parseRankedInitial(rules, initialRaw);
    if (state.rulesVersion !== rules) return { ok: false };
  } catch {
    return { ok: false };
  }
  if (moves.length > state.board.moveLimit) return { ok: false };
  const steps: RankedReplayStep[] = [];
  let before = rankedHash(state);
  for (const move of moves) {
    if (state.board.status !== 'in_progress') return { ok: false };
    // Celestial full replay starts with engine.restore above. Every following
    // state is the immutable output of this same bound engine (which validates
    // its final board and binding). Do not serialize and parse that trusted
    // in-memory state again. External/persisted per-move inputs still use
    // applyRankedMove and its strict restore path.
    if (isCelestialRankedRules(rules) && engine && state.celestial) {
      try {
        const outcome = engine.apply(state.celestial, move);
        if (outcome.result.kind !== 'applied') return { ok: false };
        const next = celestial(outcome.state);
        const after = rankedHash(next);
        steps.push({ applied: outcome.result, beforeHash: before, afterHash: after });
        before = after;
        state = next;
      } catch {
        return { ok: false };
      }
    } else {
      const r = applyRankedMove(state, move, engine);
      if (r.kind !== 'applied') return { ok: false };
      const after = rankedHash(r.next);
      steps.push({ applied: r.applied, beforeHash: before, afterHash: after });
      before = after;
      state = r.next;
    }
  }
  return { ok: true, finalState: state, stateHash: before, steps };
}

/**
 * Per-move resume for the Dynamic Fun ruleset: the server-written snapshot
 * is accepted only if its recomputed envelope hash equals the latest ledger
 * watermark (or the pinned initial digest before the first move) and its
 * cursor equals the ledger length. Publication still performs full replay.
 */
export function resumeRankedFromSnapshot(args: {
  rules: RankedRulesVersion;
  snapshotStateJson: unknown;
  snapshotStateHash: string;
  snapshotMoveCursor: number;
  ledgerLength: number;
  expectedHash: string;
}): RankedRuntime | null {
  if (args.snapshotMoveCursor !== args.ledgerLength) return null;
  if (args.snapshotStateHash !== args.expectedHash) return null;
  let state: RankedRuntime;
  try {
    state =
      args.ledgerLength === 0
        ? parseRankedInitial(args.rules, args.snapshotStateJson)
        : parseRankedState(args.rules, args.snapshotStateJson);
  } catch {
    return null;
  }
  if (rankedHash(state) !== args.expectedHash) return null;
  return state;
}