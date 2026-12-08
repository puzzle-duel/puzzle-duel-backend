/**
 * Combo Opportunity Engine (gen-001.v2) — TypeScript port of Dart opportunity_engine.
 * Every applyMoveV4 counts against the deterministic node budget (no double-apply).
 */
import { stateHashV4 } from '../engine/core001v4/canonical.mts';
import { applyMoveV4, type V4MoveApplied } from '../engine/core001v4/resolution.mts';
import { v4Move, type V4GameState, type V4Move } from '../engine/core001v4/types.mts';
import {
  candidateDomainSeed,
  generateChallengeV2Raw,
  type GenV2Result,
  type V4DifficultyProfile,
  type V4DifficultyWire,
} from './gen001v2.mts';

export const COE_MAX_CANDIDATES = 16;
export const COE_BEAM_DEPTH = 5;
export const COE_BEAM_WIDTH = 12;
export const COE_NODE_BUDGET = 10_000;

export type CoeCandidateMetrics = Readonly<{
  ordinal: number;
  fullyProbed: boolean;
  firstMoveScoringOptions: number;
  firstMoveTwoPlusOptions: number;
  earlyTwoPlusDepth: number;
  distinctTwoPlusRoots: number;
  maxWaveInProbe: number;
  totalScoreInProbe: number;
  legalOptionSamples: number;
  nodesExpanded: number;
}>;

function rankKey(m: CoeCandidateMetrics, profile: V4DifficultyWire): number[] {
  const early = m.earlyTwoPlusDepth === 99 ? 0 : 100 - m.earlyTwoPlusDepth;
  const hasEarlyTwoPlus = m.earlyTwoPlusDepth <= COE_BEAM_DEPTH ? 1 : 0;
  if (profile === 'easy') {
    return [
      m.fullyProbed ? 1 : 0,
      m.firstMoveScoringOptions > 0 ? 1 : 0,
      m.firstMoveTwoPlusOptions > 0 ? 1 : 0,
      early,
      m.distinctTwoPlusRoots,
      m.firstMoveTwoPlusOptions,
      m.maxWaveInProbe,
      m.totalScoreInProbe,
      m.firstMoveScoringOptions,
      m.legalOptionSamples,
      -m.ordinal,
    ];
  }
  if (profile === 'medium') {
    // Strategic: early reachable 2+, but do not maximize free first-move combos
    // as hard as Easy (supports Easy > Medium casual accessibility).
    return [
      m.fullyProbed ? 1 : 0,
      m.firstMoveScoringOptions > 0 ? 1 : 0,
      hasEarlyTwoPlus,
      early,
      m.distinctTwoPlusRoots,
      m.firstMoveScoringOptions,
      -Math.min(m.firstMoveTwoPlusOptions, 8),
      m.maxWaveInProbe,
      -m.ordinal,
    ];
  }
  // Hard: keep a reachable early 2+ path, but prefer lower cascade density so
  // casual bots do not outpace Easy/Medium (skill-dependent, not free chains).
  const skillGap =
    m.distinctTwoPlusRoots > 0 && m.firstMoveTwoPlusOptions === 0
      ? 2
      : m.distinctTwoPlusRoots > 0
        ? 1
        : 0;
  return [
    m.fullyProbed ? 1 : 0,
    m.firstMoveScoringOptions > 0 ? 1 : 0,
    hasEarlyTwoPlus,
    skillGap,
    early,
    -m.firstMoveTwoPlusOptions,
    -m.maxWaveInProbe,
    -m.totalScoreInProbe,
    m.distinctTwoPlusRoots,
    m.firstMoveScoringOptions,
    -m.ordinal,
  ];
}

function compareRank(
  a: CoeCandidateMetrics,
  b: CoeCandidateMetrics,
  profile: V4DifficultyWire,
): number {
  const ka = rankKey(a, profile);
  const kb = rankKey(b, profile);
  for (let i = 0; i < ka.length; i += 1) {
    if (ka[i]! !== kb[i]!) return ka[i]! - kb[i]!;
  }
  return 0;
}

type Applied = Readonly<{ move: V4Move; result: V4MoveApplied }>;

/** Geometric legal taps — no engine simulation (does not spend node budget). */
function legalMoveList(state: V4GameState): V4Move[] {
  const moves: V4Move[] = [];
  if (state.status !== 'in_progress') return moves;
  const blocked = new Set(state.blocked.map((b) => `${b.row},${b.column}`));
  for (let offer = 0; offer < 3; offer += 1) {
    if (state.offers[offer]?.kind !== 'piece') continue;
    for (let row = 0; row < state.boardSize; row += 1) {
      for (let col = 0; col < state.boardSize; col += 1) {
        if (blocked.has(`${row},${col}`)) continue;
        if (state.cells[row]![col] != null) continue;
        moves.push(v4Move(offer, row, col));
      }
    }
  }
  return moves;
}

/**
 * Simulate each legal move at most once. Every applyMoveV4 spends one node.
 */
function simulateMoves(
  state: V4GameState,
  moves: readonly V4Move[],
  remaining: number,
): Readonly<{ applied: Applied[]; nodesUsed: number; exhausted: boolean }> {
  const applied: Applied[] = [];
  let used = 0;
  for (const move of moves) {
    if (used >= remaining) {
      return { applied, nodesUsed: used, exhausted: true };
    }
    used += 1;
    const result = applyMoveV4(state, move);
    if (result.kind === 'applied') applied.push({ move, result });
  }
  return { applied, nodesUsed: used, exhausted: false };
}

export function probeCandidate(
  initial: V4GameState,
  args: { ordinal: number; nodeBudget?: number },
): CoeCandidateMetrics {
  let remaining = args.nodeBudget ?? COE_NODE_BUDGET;
  let firstMoveScoring = 0;
  let firstMoveTwoPlus = 0;
  let earlyTwoPlusDepth = 99;
  const twoPlusRoots = new Set<string>();
  let maxWave = 0;
  let totalScore = 0;
  let legalSamples = 0;
  let nodesExpanded = 0;
  let fullyProbed = true;

  const noteTwoPlus = (
    depth: number,
    rootKey: string | null,
    waves: number,
    scoreDelta: number,
  ): void => {
    if (waves > maxWave) maxWave = waves;
    totalScore += scoreDelta;
    if (waves < 2) return;
    if (depth < earlyTwoPlusDepth) earlyTwoPlusDepth = depth;
    if (rootKey != null) twoPlusRoots.add(rootKey);
  };

  const rootMoves = legalMoveList(initial);
  legalSamples += rootMoves.length;
  const rootEnum = simulateMoves(initial, rootMoves, remaining);
  remaining -= rootEnum.nodesUsed;
  nodesExpanded += rootEnum.nodesUsed;
  if (rootEnum.exhausted) fullyProbed = false;

  type Child = {
    state: V4GameState;
    depth: number;
    rootKey: string;
    score: number;
    waves: number;
  };
  const rootChildren: Child[] = [];
  for (const item of rootEnum.applied) {
    const rootKey = `${item.move.offerIndex}:${item.move.row}:${item.move.col}`;
    const waves = item.result.waves.length;
    const scoreDelta = item.result.finalState.score - initial.score;
    if (scoreDelta > 0) firstMoveScoring += 1;
    if (waves >= 2) firstMoveTwoPlus += 1;
    noteTwoPlus(1, rootKey, waves, scoreDelta);
    rootChildren.push({
      state: item.result.finalState,
      depth: 1,
      rootKey,
      score: item.result.finalState.score,
      waves,
    });
  }

  rootChildren.sort((a, b) => {
    if (b.waves !== a.waves) return b.waves - a.waves;
    if (b.score !== a.score) return b.score - a.score;
    return stateHashV4(a.state).localeCompare(stateHashV4(b.state));
  });

  let beam = rootChildren.slice(0, COE_BEAM_WIDTH).map((n) => ({
    state: n.state,
    depth: n.depth,
    rootKey: n.rootKey,
  }));
  const seen = new Set<string>([stateHashV4(initial)]);
  for (const n of beam) seen.add(stateHashV4(n.state));

  for (let depth = 1; depth < COE_BEAM_DEPTH; depth += 1) {
    if (beam.length === 0 || remaining <= 0) {
      if (remaining <= 0) fullyProbed = false;
      break;
    }
    const next: Child[] = [];
    for (const node of beam) {
      const moves = legalMoveList(node.state);
      legalSamples += moves.length;
      const expansion = simulateMoves(node.state, moves, remaining);
      remaining -= expansion.nodesUsed;
      nodesExpanded += expansion.nodesUsed;
      if (expansion.exhausted) fullyProbed = false;
      for (const item of expansion.applied) {
        const hash = stateHashV4(item.result.finalState);
        if (seen.has(hash)) continue;
        seen.add(hash);
        const waves = item.result.waves.length;
        const scoreDelta = item.result.finalState.score - node.state.score;
        noteTwoPlus(node.depth + 1, node.rootKey, waves, scoreDelta);
        next.push({
          state: item.result.finalState,
          depth: node.depth + 1,
          rootKey: node.rootKey,
          score: item.result.finalState.score,
          waves,
        });
      }
      if (remaining <= 0) {
        fullyProbed = false;
        break;
      }
    }
    next.sort((a, b) => {
      if (b.waves !== a.waves) return b.waves - a.waves;
      if (b.score !== a.score) return b.score - a.score;
      return stateHashV4(a.state).localeCompare(stateHashV4(b.state));
    });
    beam = next.slice(0, COE_BEAM_WIDTH).map((n) => ({
      state: n.state,
      depth: n.depth,
      rootKey: n.rootKey,
    }));
  }

  return {
    ordinal: args.ordinal,
    fullyProbed,
    firstMoveScoringOptions: firstMoveScoring,
    firstMoveTwoPlusOptions: firstMoveTwoPlus,
    earlyTwoPlusDepth,
    distinctTwoPlusRoots: twoPlusRoots.size,
    maxWaveInProbe: maxWave,
    totalScoreInProbe: totalScore,
    legalOptionSamples: legalSamples,
    nodesExpanded,
  };
}

export function generateChallengeV2WithOpportunity(args: {
  profile: V4DifficultyWire | V4DifficultyProfile;
  seed: number;
  maxAttempts?: number;
  maxCandidates?: number;
  nodeBudget?: number;
}): GenV2Result & { metrics?: CoeCandidateMetrics } {
  const maxCandidates = Math.max(1, args.maxCandidates ?? COE_MAX_CANDIDATES);
  const nodeBudget = args.nodeBudget ?? COE_NODE_BUDGET;
  const wire: V4DifficultyWire =
    typeof args.profile === 'string' ? args.profile : args.profile.wire;
  let best:
    | {
        state: V4GameState;
        specialIndices: readonly number[];
        metrics: CoeCandidateMetrics;
      }
    | undefined;

  for (let ordinal = 0; ordinal < maxCandidates; ordinal += 1) {
    const raw = generateChallengeV2Raw({
      profile: args.profile,
      seed: candidateDomainSeed(args.seed, ordinal),
      maxAttempts: args.maxAttempts,
    });
    if (!raw.ok) continue;
    const metrics = probeCandidate(raw.state, { ordinal, nodeBudget });
    if (!best || compareRank(metrics, best.metrics, wire) > 0) {
      best = { state: raw.state, specialIndices: raw.specialIndices, metrics };
    }
  }

  if (!best) {
    const raw = generateChallengeV2Raw({
      profile: args.profile,
      seed: args.seed,
      maxAttempts: args.maxAttempts,
    });
    if (!raw.ok) return raw;
    const metrics = probeCandidate(raw.state, { ordinal: 0, nodeBudget });
    return { ok: true, state: raw.state, specialIndices: raw.specialIndices, metrics };
  }
  return {
    ok: true,
    state: best.state,
    specialIndices: best.specialIndices,
    metrics: best.metrics,
  };
}

export type { V4MoveApplied };
