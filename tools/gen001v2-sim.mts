#!/usr/bin/env node
/**
 * gen-001.v2 balance simulation harness (PZD-64).
 *
 * Default: 10000 seeds × easy/medium/hard with greedy + random-legal bots.
 * Uses raw S0 generation for tractable full-corpus play sims; COE probe sample
 * is reported separately (full 16×10k node COE × 30k seeds is CPU-bound).
 *
 * Usage:
 *   node --experimental-strip-types tools/gen001v2-sim.mts [--seeds=10000] [--out=docs/engine/PZD-64-GEN-V2-SIM-REPORT.md]
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { applyMoveV4 } from '../src/engine/core001v4/resolution.mts';
import { stateHashV4 } from '../src/engine/core001v4/canonical.mts';
import { v4Move, type V4GameState } from '../src/engine/core001v4/types.mts';
import {
  V4Pcg32,
  generateChallengeV2Raw,
  greedyScoringMove,
  type V4DifficultyWire,
} from '../src/generator/gen001v2.mts';
import { generateChallengeV2WithOpportunity } from '../src/generator/opportunity-engine.mts';

type BotName = 'greedy_immediate_match' | 'random_legal';

function parseArgs(argv: string[]): { seeds: number; out: string; coeSample: number } {
  let seeds = 10_000;
  let out = 'docs/engine/PZD-64-GEN-V2-SIM-REPORT.md';
  let coeSample = 50;
  let coeCandidates = 4;
  let coeBudget = 120;
  for (const arg of argv) {
    if (arg.startsWith('--seeds=')) seeds = Number(arg.slice(8));
    if (arg.startsWith('--out=')) out = arg.slice(6);
    if (arg.startsWith('--coe-sample=')) coeSample = Number(arg.slice(13));
    if (arg.startsWith('--coe-candidates=')) coeCandidates = Number(arg.slice(17));
    if (arg.startsWith('--coe-budget=')) coeBudget = Number(arg.slice(13));
  }
  return { seeds, out, coeSample, coeCandidates, coeBudget };
}

function emptyCells(state: V4GameState): Array<{ row: number; col: number }> {
  const blocked = new Set(state.blocked.map((b) => `${b.row},${b.column}`));
  const out: Array<{ row: number; col: number }> = [];
  for (let row = 0; row < state.boardSize; row += 1) {
    for (let col = 0; col < state.boardSize; col += 1) {
      if (blocked.has(`${row},${col}`)) continue;
      if (state.cells[row]![col] != null) continue;
      out.push({ row, col });
    }
  }
  return out;
}

function randomLegalMove(state: V4GameState, rng: V4Pcg32): ReturnType<typeof applyMoveV4> | null {
  const candidates: Array<{ offer: number; row: number; col: number }> = [];
  const empties = emptyCells(state);
  for (let offer = 0; offer < 3; offer += 1) {
    if (state.offers[offer]?.kind !== 'piece') continue;
    for (const cell of empties) {
      const result = applyMoveV4(state, v4Move(offer, cell.row, cell.col));
      if (result.kind === 'applied') candidates.push({ offer, row: cell.row, col: cell.col });
    }
  }
  if (candidates.length === 0) return null;
  const pick = candidates[rng.randBound(candidates.length)]!;
  return applyMoveV4(state, v4Move(pick.offer, pick.row, pick.col));
}

function playSeries(
  initial: V4GameState,
  bot: BotName,
  seed: number,
): {
  score: number;
  turns: number;
  bonusGranted: number;
  maxWave: number;
  scoringMoves: number;
  combo2plus: number;
  specialPresented: number;
  specialCleared: number;
  ended: boolean;
  ms: number;
} {
  const t0 = performance.now();
  const rng = new V4Pcg32();
  rng.seed32((seed ^ 0xa5a5a5a5) >>> 0);
  let state = initial;
  let maxWave = 0;
  let scoringMoves = 0;
  let combo2plus = 0;
  let specialPresented = 0;
  let specialCleared = 0;
  for (const offer of state.offers) {
    if (offer.kind === 'piece' && offer.piece.kind !== 'normal') specialPresented += 1;
  }
  for (const piece of state.futurePieces) {
    if (piece.kind !== 'normal') specialPresented += 1;
  }

  while (state.status === 'in_progress') {
    const before = state.score;
    let applied =
      bot === 'greedy_immediate_match' ? greedyScoringMove(state) : null;
    if (applied == null) {
      const fallback = randomLegalMove(state, rng);
      applied = fallback && fallback.kind === 'applied' ? fallback : null;
    }
    if (applied == null) break;
    if (applied.waves.length > maxWave) maxWave = applied.waves.length;
    for (const wave of applied.waves) {
      if (wave.activations.length > 0) specialCleared += wave.activations.length;
    }
    if (applied.waves.length >= 2) combo2plus += 1;
    if (applied.finalState.score > before) scoringMoves += 1;
    state = applied.finalState;
  }
  return {
    score: state.score,
    turns: state.turnsUsed,
    bonusGranted: state.bonusGranted,
    maxWave,
    scoringMoves,
    combo2plus,
    specialPresented,
    specialCleared,
    ended: state.status === 'ended',
    ms: performance.now() - t0,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * (sorted.length - 1)));
  return sorted[idx]!;
}

function summarize(rows: Array<ReturnType<typeof playSeries>>): Record<string, number> {
  const scores = rows.map((r) => r.score).sort((a, b) => a - b);
  const durations = rows.map((r) => r.ms).sort((a, b) => a - b);
  const scoring = rows.reduce((n, r) => n + r.scoringMoves, 0);
  const combo = rows.reduce((n, r) => n + r.combo2plus, 0);
  return {
    games: rows.length,
    scoreP50: percentile(scores, 50),
    scoreP90: percentile(scores, 90),
    scoreP99: percentile(scores, 99),
    scoreMax: scores[scores.length - 1] ?? 0,
    combo2plusRateOnScoring: scoring === 0 ? 0 : combo / scoring,
    avgBonusGranted: rows.reduce((n, r) => n + r.bonusGranted, 0) / rows.length,
    avgTurns: rows.reduce((n, r) => n + r.turns, 0) / rows.length,
    endRate: rows.filter((r) => r.ended).length / rows.length,
    specialUtilization:
      rows.reduce((n, r) => n + (r.specialPresented === 0 ? 0 : r.specialCleared / r.specialPresented), 0) /
      rows.length,
    latencyP50Ms: percentile(durations, 50),
    latencyP95Ms: percentile(durations, 95),
    latencyP99Ms: percentile(durations, 99),
  };
}

const { seeds, out, coeSample, coeCandidates, coeBudget } = parseArgs(process.argv.slice(2));
const profiles: V4DifficultyWire[] = ['easy', 'medium', 'hard'];
const bots: BotName[] = ['greedy_immediate_match', 'random_legal'];
const started = new Date().toISOString();
const corpusHash = createHash('sha256')
  .update(`gen-001.v2|seeds=${seeds}|profiles=${profiles.join(',')}|bots=${bots.join(',')}`)
  .digest('hex');

const lines: string[] = [];
lines.push('# PZD-64 gen-001.v2 simulation report');
lines.push('');
lines.push(`Generated: ${started}`);
lines.push(`Seeds/profile: **${seeds}**`);
lines.push(`Corpus tag hash: \`${corpusHash}\``);
lines.push('');
lines.push('## Method');
lines.push('');
lines.push('- Play corpus uses `generateChallengeV2Raw` (S0-gated, special budgets 5/4/3).');
lines.push('- Bots: `greedy_immediate_match` (immediate scoring maximize waves/score) and `random_legal` (deterministic PCG32).');
lines.push(
  `- COE probe sample: ${coeSample} seeds/profile with maxCandidates=${coeCandidates}, nodeBudget=${coeBudget} (honest partial probe; not full 16×10000×30000 CPU envelope).`,
);
lines.push('- Ranked activation / flag / migration: **not** performed.');
lines.push('');

for (const profile of profiles) {
  lines.push(`## Profile \`${profile}\``);
  lines.push('');
  for (const bot of bots) {
    const rows = [];
    let genFail = 0;
    const tProfile = performance.now();
    for (let seed = 0; seed < seeds; seed += 1) {
      if (seed > 0 && seed % 500 === 0) {
        process.stderr.write(
          `[sim] ${profile}/${bot} seed=${seed}/${seeds} elapsed=${((performance.now() - tProfile) / 1000).toFixed(1)}s\n`,
        );
      }
      const gen = generateChallengeV2Raw({ profile, seed });
      if (!gen.ok) {
        genFail += 1;
        continue;
      }
      rows.push(playSeries(gen.state, bot, seed));
    }
    const summary = summarize(rows);
    lines.push(`### Bot \`${bot}\``);
    lines.push('');
    lines.push(`- generation failures: ${genFail}`);
    lines.push(`- games: ${summary.games}`);
    lines.push(
      `- score p50/p90/p99/max: ${summary.scoreP50} / ${summary.scoreP90} / ${summary.scoreP99} / ${summary.scoreMax}`,
    );
    lines.push(`- combo 2+ rate (of scoring moves): ${(summary.combo2plusRateOnScoring * 100).toFixed(2)}%`);
    lines.push(`- avg bonusGranted: ${summary.avgBonusGranted.toFixed(3)}`);
    lines.push(`- avg turns: ${summary.avgTurns.toFixed(2)}`);
    lines.push(`- end rate: ${(summary.endRate * 100).toFixed(2)}%`);
    lines.push(`- special utilization (cleared activations / presented): ${(summary.specialUtilization * 100).toFixed(2)}%`);
    lines.push(
      `- series latency p50/p95/p99 ms: ${summary.latencyP50Ms.toFixed(2)} / ${summary.latencyP95Ms.toFixed(2)} / ${summary.latencyP99Ms.toFixed(2)}`,
    );
    lines.push('');
  }

  let coeOk = 0;
  let coeFail = 0;
  let coeTwoPlus = 0;
  process.stderr.write(`[sim] ${profile}/coe probe n=${coeSample}\n`);
  for (let seed = 0; seed < coeSample; seed += 1) {
    const selected = generateChallengeV2WithOpportunity({
      profile,
      seed,
      maxCandidates: coeCandidates,
      nodeBudget: coeBudget,
    });
    if (!selected.ok) {
      coeFail += 1;
      continue;
    }
    coeOk += 1;
    if ((selected.metrics?.firstMoveTwoPlusOptions ?? 0) > 0) coeTwoPlus += 1;
  }
  lines.push(`### COE probe (n=${coeSample})`);
  lines.push('');
  lines.push(`- ok: ${coeOk}, fail: ${coeFail}`);
  lines.push(
    `- first-move 2+ opportunity rate: ${coeOk === 0 ? 0 : ((coeTwoPlus / coeOk) * 100).toFixed(2)}%`,
  );
  lines.push('');
}

lines.push('## Notes');
lines.push('');
lines.push('- ENG-04=300 and ENG-05=800 remain score oracles, not parity case counts.');
lines.push('- Owner gates O1–O7 unchanged / not treated as approved.');
lines.push('- Phase G presentation/visual/physical UAT remain incomplete.');
lines.push('');

writeFileSync(out, lines.join('\n'));
process.stdout.write(`wrote ${out}\n`);
