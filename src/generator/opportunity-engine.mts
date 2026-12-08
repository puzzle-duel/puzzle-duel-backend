/**
 * Combo Opportunity Engine (gen-001.v2) — TypeScript port of Dart opportunity_engine.
 */
import { stateHashV4 } from '../engine/core001v4/canonical.mts';
import { applyMoveV4, type V4MoveApplied } from '../engine/core001v4/resolution.mts';
import { v4Move, type V4GameState, type V4Move } from '../engine/core001v4/types.mts';
import {
  candidateDomainSeed,
  generateChallengeV2Raw,
  type GenV2Result,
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
}>;

function rankKey(m: CoeCandidateMetrics): number[] {
  return [
    m.fullyProbed ? 1 : 0,
    m.firstMoveScoringOptions > 0 ? 1 : 0,
    m.firstMoveTwoPlusOptions > 0 ? 1 : 0,
    m.earlyTwoPlusDepth === 99 ? 0 : 100 - m.earlyTwoPlusDepth,
    m.distinctTwoPlusRoots,
    m.firstMoveTwoPlusOptions,
    m.firstMoveScoringOptions,
    m.maxWaveInProbe,
    m.totalScoreInProbe,
    m.legalOptionSamples,
    -m.ordinal,
  ];
}

function compareRank(a: CoeCandidateMetrics, b: CoeCandidateMetrics): number {
  const ka = rankKey(a);
  const kb = rankKey(b);
  for (let i = 0; i < ka.length; i += 1) {
    if (ka[i]! !== kb[i]!) return ka[i]! - kb[i]!;
  }
  return 0;
}

function legalMoves(state: V4GameState): V4Move[] {
  const moves: V4Move[] = [];
  if (state.status !== 'in_progress') return moves;
  const blocked = new Set(state.blocked.map((b) => `${b.row},${b.column}`));
  for (let offer = 0; offer < 3; offer += 1) {
    if (state.offers[offer]?.kind !== 'piece') continue;
    for (let row = 0; row < state.boardSize; row += 1) {
      for (let col = 0; col < state.boardSize; col += 1) {
        if (blocked.has(`${row},${col}`)) continue;
        if (state.cells[row]![col] != null) continue;
        const result = applyMoveV4(state, v4Move(offer, row, col));
        if (result.kind === 'applied') moves.push(v4Move(offer, row, col));
      }
    }
  }
  return moves;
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
  let fullyProbed = true;

  const rootMoves = legalMoves(initial);
  legalSamples += rootMoves.length;
  for (const move of rootMoves) {
    if (remaining <= 0) {
      fullyProbed = false;
      break;
    }
    remaining -= 1;
    const result = applyMoveV4(initial, move);
    if (result.kind !== 'applied') continue;
    if (result.finalState.score > initial.score) firstMoveScoring += 1;
    if (result.waves.length >= 2) {
      firstMoveTwoPlus += 1;
      earlyTwoPlusDepth = 1;
      twoPlusRoots.add(`${move.offerIndex}:${move.row}:${move.col}`);
    }
    if (result.waves.length > maxWave) maxWave = result.waves.length;
    totalScore += result.finalState.score - initial.score;
  }

  let beam: Array<{ state: V4GameState; depth: number }> = [{ state: initial, depth: 0 }];
  const seen = new Set<string>([stateHashV4(initial)]);
  for (let depth = 0; depth < COE_BEAM_DEPTH; depth += 1) {
    const next: Array<{ state: V4GameState; depth: number; score: number; waves: number }> = [];
    for (const node of beam) {
      const moves = legalMoves(node.state);
      legalSamples += moves.length;
      for (const move of moves) {
        if (remaining <= 0) {
          fullyProbed = false;
          break;
        }
        remaining -= 1;
        const result = applyMoveV4(node.state, move);
        if (result.kind !== 'applied') continue;
        const hash = stateHashV4(result.finalState);
        if (seen.has(hash)) continue;
        seen.add(hash);
        const wave = result.waves.length;
        if (wave > maxWave) maxWave = wave;
        totalScore += result.finalState.score - node.state.score;
        if (wave >= 2) {
          const d = node.depth + 1;
          if (d < earlyTwoPlusDepth) earlyTwoPlusDepth = d;
          if (node.depth === 0) {
            twoPlusRoots.add(`${move.offerIndex}:${move.row}:${move.col}`);
          }
        }
        next.push({
          state: result.finalState,
          depth: node.depth + 1,
          score: result.finalState.score,
          waves: wave,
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
    beam = next.slice(0, COE_BEAM_WIDTH).map((n) => ({ state: n.state, depth: n.depth }));
    if (beam.length === 0 || remaining <= 0) break;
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
  };
}

export function generateChallengeV2WithOpportunity(args: {
  profile: V4DifficultyWire;
  seed: number;
  maxAttempts?: number;
  maxCandidates?: number;
  nodeBudget?: number;
}): GenV2Result & { metrics?: CoeCandidateMetrics } {
  const maxCandidates = Math.max(1, args.maxCandidates ?? COE_MAX_CANDIDATES);
  const nodeBudget = args.nodeBudget ?? COE_NODE_BUDGET;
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
    if (!best || compareRank(metrics, best.metrics) > 0) {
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
