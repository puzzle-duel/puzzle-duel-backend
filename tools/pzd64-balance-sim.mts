#!/usr/bin/env node
/**
 * PZD-64 staged balance experiments.
 *
 * Engines: legacy (gen-001.v1 → core-001.v3), raw_v4, coe_v4
 * Bots: random_legal, greedy_immediate_match, casual_lookahead, expert_beam
 *
 * Generated boards are cached per (engine,profile,seed) so bots share manifests.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { applyMove as applyMoveV3 } from '../src/engine/core001v3/resolution.mts';
import { parseGameState as parseV3 } from '../src/engine/core001v3/parse.mts';
import type { GameState as V3State, Move as V3Move } from '../src/engine/core001v3/types.mts';
import { applyMoveV4, type V4MoveApplied } from '../src/engine/core001v4/resolution.mts';
import { v4Move, type V4GameState, type V4Piece } from '../src/engine/core001v4/types.mts';
import { generateChallenge } from '../src/generator.mts';
import {
  V4Pcg32,
  generateChallengeV2Raw,
  greedyScoringMove,
  type V4DifficultyWire,
} from '../src/generator/gen001v2.mts';
import { generateChallengeV2WithOpportunity } from '../src/generator/opportunity-engine.mts';

type EngineName = 'legacy' | 'raw_v4' | 'coe_v4';
type BotName =
  | 'random_legal'
  | 'greedy_immediate_match'
  | 'casual_lookahead'
  | 'expert_beam';

type GameMetrics = {
  score: number;
  turns: number;
  bonusGranted: number;
  scoringMoves: number;
  acceptedMoves: number;
  combo2plus: number;
  comboByWave: Record<number, number>;
  maxWave: number;
  firstScoreTurn: number | null;
  firstCombo2Turn: number | null;
  zeroCombo: boolean;
  ended: boolean;
  ms: number;
  specialPlanned: number;
  specialOffered: number;
  specialCleared: number;
  jokerCleared: number;
};

const PROFILES: V4DifficultyWire[] = ['easy', 'medium', 'hard'];

function parseArgs(argv: string[]) {
  let seeds = 100;
  let out = 'docs/engine/PZD-64-BALANCE-REPORT.md';
  let engines: EngineName[] = ['legacy', 'raw_v4', 'coe_v4'];
  let bots: BotName[] = [
    'random_legal',
    'greedy_immediate_match',
    'casual_lookahead',
    'expert_beam',
  ];
  let coeCandidates = 6;
  let coeBudget = 600;
  for (const arg of argv) {
    if (arg.startsWith('--seeds=')) seeds = Number(arg.slice(8));
    if (arg.startsWith('--out=')) out = arg.slice(6);
    if (arg.startsWith('--engines='))
      engines = arg.slice(10).split(',').filter(Boolean) as EngineName[];
    if (arg.startsWith('--bots='))
      bots = arg.slice(7).split(',').filter(Boolean) as BotName[];
    if (arg.startsWith('--coe-candidates=')) coeCandidates = Number(arg.slice(17));
    if (arg.startsWith('--coe-budget=')) coeBudget = Number(arg.slice(13));
  }
  return { seeds, out, engines, bots, coeCandidates, coeBudget };
}

function isSpecial(piece: V4Piece | null | undefined): boolean {
  return piece != null && piece.kind !== 'normal';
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

function plannedSpecials(state: V4GameState): number {
  let n = 0;
  for (const o of state.offers) if (o.kind === 'piece' && isSpecial(o.piece)) n += 1;
  for (const p of state.futurePieces) if (isSpecial(p)) n += 1;
  return n;
}

function countOfferedSpecialKinds(state: V4GameState, seen: Set<string>): number {
  let added = 0;
  for (const o of state.offers) {
    if (o.kind !== 'piece' || !isSpecial(o.piece)) continue;
    const key = `${o.piece.kind}|${o.piece.shape}|${o.piece.direction}|${o.piece.axis ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      added += 1;
    }
  }
  return added;
}

function pickV4(
  state: V4GameState,
  bot: BotName,
  rng: V4Pcg32,
): V4MoveApplied | null {
  if (bot === 'greedy_immediate_match') return greedyScoringMove(state);

  const empties = emptyCells(state);
  const offers: number[] = [];
  for (let o = 0; o < 3; o += 1) {
    if (state.offers[o]?.kind === 'piece') offers.push(o);
  }
  if (offers.length === 0 || empties.length === 0) return null;

  if (bot === 'random_legal') {
    // Sample without full enumeration.
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const offer = offers[rng.randBound(offers.length)]!;
      const cell = empties[rng.randBound(empties.length)]!;
      const result = applyMoveV4(state, v4Move(offer, cell.row, cell.col));
      if (result.kind === 'applied') return result;
    }
    // Fallback full scan once.
    for (const offer of offers) {
      for (const cell of empties) {
        const result = applyMoveV4(state, v4Move(offer, cell.row, cell.col));
        if (result.kind === 'applied') return result;
      }
    }
    return null;
  }

  // casual / expert: score-maximize with optional shallow continuation
  let best: V4MoveApplied | null = null;
  const ranked: V4MoveApplied[] = [];
  for (const offer of offers) {
    for (const cell of empties) {
      const result = applyMoveV4(state, v4Move(offer, cell.row, cell.col));
      if (result.kind !== 'applied') continue;
      ranked.push(result);
      if (
        best == null ||
        result.waves.length > best.waves.length ||
        (result.waves.length === best.waves.length &&
          result.finalState.score > best.finalState.score)
      ) {
        best = result;
      }
    }
  }
  if (best == null || bot === 'casual_lookahead') return best;

  ranked.sort((a, b) => {
    if (b.waves.length !== a.waves.length) return b.waves.length - a.waves.length;
    return b.finalState.score - a.finalState.score;
  });
  const top = ranked.slice(0, Math.min(6, ranked.length));
  let bestCont = best.finalState.score;
  let chosen = best;
  for (const first of top) {
    const cont = greedyScoringMove(first.finalState);
    const score = cont?.finalState.score ?? first.finalState.score;
    if (score > bestCont) {
      bestCont = score;
      chosen = first;
    }
  }
  return chosen;
}

function playV4(initial: V4GameState, bot: BotName, seed: number): GameMetrics {
  const t0 = performance.now();
  const rng = new V4Pcg32();
  rng.seed32((seed ^ 0xc0ffee) >>> 0);
  let state = initial;
  const seen = new Set<string>();
  let specialOffered = countOfferedSpecialKinds(state, seen);
  let specialCleared = 0;
  let jokerCleared = 0;
  let scoringMoves = 0;
  let acceptedMoves = 0;
  let combo2plus = 0;
  const comboByWave: Record<number, number> = {};
  let maxWave = 0;
  let firstScoreTurn: number | null = null;
  let firstCombo2Turn: number | null = null;
  const specialPlanned = plannedSpecials(initial);

  while (state.status === 'in_progress') {
    specialOffered += countOfferedSpecialKinds(state, seen);
    const before = state.score;
    const applied = pickV4(state, bot, rng);
    if (applied == null) break;
    acceptedMoves += 1;
    for (const wave of applied.waves) {
      specialCleared += wave.activations.length;
      for (const a of wave.activations) {
        if (a.kind === 'wild') jokerCleared += 1;
      }
    }
    const waves = applied.waves.length;
    if (waves > maxWave) maxWave = waves;
    if (waves >= 1) comboByWave[waves] = (comboByWave[waves] ?? 0) + 1;
    if (waves >= 2) {
      combo2plus += 1;
      firstCombo2Turn ??= acceptedMoves;
    }
    if (applied.finalState.score > before) {
      scoringMoves += 1;
      firstScoreTurn ??= acceptedMoves;
    }
    state = applied.finalState;
  }

  return {
    score: state.score,
    turns: state.turnsUsed,
    bonusGranted: state.bonusGranted,
    scoringMoves,
    acceptedMoves,
    combo2plus,
    comboByWave,
    maxWave,
    firstScoreTurn,
    firstCombo2Turn,
    zeroCombo: combo2plus === 0,
    ended: state.status !== 'in_progress',
    ms: performance.now() - t0,
    specialPlanned,
    specialOffered,
    specialCleared,
    jokerCleared,
  };
}

function legacyJson(challenge: {
  config: { boardSize: number; moveLimit: number };
  blocked: readonly (readonly [number, number])[];
  cells: readonly (readonly ({ shape: string; direction: string } | null)[])[];
  offers: readonly { shape: string; direction: string }[];
  futurePieces: readonly { shape: string; direction: string }[];
}): unknown {
  return {
    rulesVersion: 'core-001.v3',
    boardSize: challenge.config.boardSize,
    moveLimit: challenge.config.moveLimit,
    blocked: challenge.blocked.map(([r, c]) => [r, c]),
    cells: challenge.cells.map((row) =>
      row.map((cell) =>
        cell == null ? null : { shape: cell.shape, direction: cell.direction },
      ),
    ),
    offers: challenge.offers.map((p) => ({
      kind: 'piece',
      shape: p.shape,
      direction: p.direction,
    })),
    futurePieces: challenge.futurePieces.map((p) => ({
      shape: p.shape,
      direction: p.direction,
    })),
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
    terminalReason: null,
  };
}

function pickV3(state: V3State, bot: BotName, rng: V4Pcg32) {
  const offers: Array<0 | 1 | 2> = [];
  for (let o = 0; o < 3; o += 1) {
    const slot = state.offers[o];
    if (slot && (slot as { kind?: string }).kind !== 'spent') {
      offers.push(o as 0 | 1 | 2);
    }
  }
  const empties: Array<[number, number]> = [];
  const blocked = new Set(
    state.blocked.map((b) => {
      const row = Array.isArray(b) ? b[0] : (b as { row: number }).row;
      const col = Array.isArray(b) ? b[1] : (b as { column: number }).column;
      return `${row},${col}`;
    }),
  );
  for (let r = 0; r < state.boardSize; r += 1) {
    for (let c = 0; c < state.boardSize; c += 1) {
      if (blocked.has(`${r},${c}`)) continue;
      if (state.cells[r]![c] != null) continue;
      empties.push([r, c]);
    }
  }
  if (offers.length === 0 || empties.length === 0) return null;

  if (bot === 'random_legal') {
    for (let i = 0; i < 48; i += 1) {
      const offer = offers[rng.randBound(offers.length)]!;
      const [row, col] = empties[rng.randBound(empties.length)]!;
      const move = { offerIndex: offer, tap: [row, col] as const } satisfies V3Move;
      const result = applyMoveV3(state, move);
      if (result.ok) return result;
    }
  }

  let best = null as ReturnType<typeof applyMoveV3> | null;
  for (const offer of offers) {
    for (const [row, col] of empties) {
      const result = applyMoveV3(state, {
        offerIndex: offer,
        tap: [row, col] as const,
      });
      if (!result.ok) continue;
      const waves = result.applied?.waves?.length ?? 0;
      const bestWaves = best?.ok ? (best.applied?.waves?.length ?? 0) : -1;
      const score = result.finalState?.score ?? 0;
      const bestScore = best?.ok ? (best.finalState?.score ?? 0) : -1;
      if (best == null || !best.ok || waves > bestWaves || (waves === bestWaves && score > bestScore)) {
        best = result;
      }
    }
  }
  return best;
}

function playLegacy(state0: V3State, bot: BotName, seed: number): GameMetrics {
  const t0 = performance.now();
  const rng = new V4Pcg32();
  rng.seed32((seed ^ 0x123456) >>> 0);
  let state = state0;
  let scoringMoves = 0;
  let acceptedMoves = 0;
  let combo2plus = 0;
  const comboByWave: Record<number, number> = {};
  let maxWave = 0;
  let firstScoreTurn: number | null = null;
  let firstCombo2Turn: number | null = null;

  while (state.status === 'in_progress') {
    const before = state.score;
    const chosen = pickV3(state, bot, rng);
    if (chosen == null || !chosen.ok || !chosen.finalState || !chosen.applied) break;
    acceptedMoves += 1;
    const waves = chosen.applied.waves.length;
    if (waves > maxWave) maxWave = waves;
    if (waves >= 1) comboByWave[waves] = (comboByWave[waves] ?? 0) + 1;
    if (waves >= 2) {
      combo2plus += 1;
      firstCombo2Turn ??= acceptedMoves;
    }
    if (chosen.finalState.score > before) {
      scoringMoves += 1;
      firstScoreTurn ??= acceptedMoves;
    }
    state = chosen.finalState;
  }

  return {
    score: state.score,
    turns: state.turnsUsed,
    bonusGranted: 0,
    scoringMoves,
    acceptedMoves,
    combo2plus,
    comboByWave,
    maxWave,
    firstScoreTurn,
    firstCombo2Turn,
    zeroCombo: combo2plus === 0,
    ended: state.status !== 'in_progress',
    ms: performance.now() - t0,
    specialPlanned: 0,
    specialOffered: 0,
    specialCleared: 0,
    jokerCleared: 0,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

function summarize(rows: GameMetrics[]) {
  const scores = rows.map((r) => r.score).sort((a, b) => a - b);
  const scoring = rows.reduce((a, r) => a + r.scoringMoves, 0);
  const combo2 = rows.reduce((a, r) => a + r.combo2plus, 0);
  const bonus = rows.reduce((a, r) => a + r.bonusGranted, 0) / Math.max(1, rows.length);
  const zeroCombo =
    rows.reduce((a, r) => a + (r.zeroCombo ? 1 : 0), 0) / Math.max(1, rows.length);
  const firstCombo = rows
    .map((r) => r.firstCombo2Turn)
    .filter((x): x is number => x != null)
    .sort((a, b) => a - b);
  const waveHist: Record<string, number> = {};
  let waveDenom = 0;
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.comboByWave)) {
      waveHist[k] = (waveHist[k] ?? 0) + v;
      waveDenom += v;
    }
  }
  const latency = rows.map((r) => r.ms).sort((a, b) => a - b);
  return {
    games: rows.length,
    combo2rateScoring: scoring === 0 ? 0 : combo2 / scoring,
    bonusAvg: bonus,
    zeroComboRate: zeroCombo,
    scoreP50: percentile(scores, 50),
    scoreP90: percentile(scores, 90),
    scoreP99: percentile(scores, 99),
    firstComboP50: firstCombo.length ? percentile(firstCombo, 50) : null,
    waveShare: Object.fromEntries(
      Object.entries(waveHist).map(([k, v]) => [k, waveDenom === 0 ? 0 : v / waveDenom]),
    ),
    specialPlanned: rows.reduce((a, r) => a + r.specialPlanned, 0),
    specialOffered: rows.reduce((a, r) => a + r.specialOffered, 0),
    specialCleared: rows.reduce((a, r) => a + r.specialCleared, 0),
    jokerCleared: rows.reduce((a, r) => a + r.jokerCleared, 0),
    latencyP50: percentile(latency, 50),
    latencyP95: percentile(latency, 95),
  };
}

const args = parseArgs(process.argv.slice(2));
const corpusTag = createHash('sha256')
  .update(
    `pzd64-balance|${args.seeds}|${args.engines.join(',')}|${args.bots.join(',')}|${args.coeCandidates}|${args.coeBudget}`,
  )
  .digest('hex');

const lines: string[] = [];
lines.push('# PZD-64 balance experiment report');
lines.push('');
lines.push(`Generated: ${new Date().toISOString()}`);
lines.push(`Seeds/profile: **${args.seeds}**`);
lines.push(`Engines: ${args.engines.join(', ')}`);
lines.push(`Bots: ${args.bots.join(', ')}`);
lines.push(`COE candidates/budget: ${args.coeCandidates} / ${args.coeBudget}`);
lines.push(`Corpus tag: \`${corpusTag}\``);
lines.push('');
lines.push(
  'Candidate casual 2+ targets (spec §9, not fabricated acceptance): Easy 60% / Medium 50% / Hard 40%.',
);
lines.push('Budgets 5/4/3 and base move limits unchanged.');
lines.push('');

type Cell = {
  engine: EngineName;
  profile: V4DifficultyWire;
  bot: BotName;
  summary: ReturnType<typeof summarize>;
};
const table: Cell[] = [];

for (const engine of args.engines) {
  for (const profile of PROFILES) {
    console.error(`[balance] generate cache ${engine}/${profile} seeds=${args.seeds}`);
    const cache = new Map<number, V4GameState | V3State | null>();
    for (let seed = 1; seed <= args.seeds; seed += 1) {
      if (engine === 'legacy') {
        const gen = generateChallenge(profile, seed);
        cache.set(seed, gen.ok ? parseV3(legacyJson(gen.challenge)) : null);
      } else if (engine === 'raw_v4') {
        const raw = generateChallengeV2Raw({ profile, seed });
        cache.set(seed, raw.ok ? raw.state : null);
      } else {
        const coe = generateChallengeV2WithOpportunity({
          profile,
          seed,
          maxCandidates: args.coeCandidates,
          nodeBudget: args.coeBudget,
        });
        cache.set(seed, coe.ok ? coe.state : null);
      }
      if (seed % 25 === 0) {
        console.error(`[balance] cached ${engine}/${profile} ${seed}/${args.seeds}`);
      }
    }

    for (const bot of args.bots) {
      console.error(`[balance] play ${engine}/${profile}/${bot}`);
      const rows: GameMetrics[] = [];
      const t0 = performance.now();
      for (let seed = 1; seed <= args.seeds; seed += 1) {
        const start = cache.get(seed);
        if (start == null) continue;
        if (engine === 'legacy') {
          rows.push(playLegacy(start as V3State, bot, seed));
        } else {
          rows.push(playV4(start as V4GameState, bot, seed));
        }
      }
      const summary = summarize(rows);
      table.push({ engine, profile, bot, summary });
      lines.push(`## ${engine} / ${profile} / ${bot}`);
      lines.push('');
      lines.push(`- games: ${summary.games}`);
      lines.push(
        `- combo2+ rate (of scoring moves): ${(summary.combo2rateScoring * 100).toFixed(2)}%`,
      );
      lines.push(`- zero-combo game rate: ${(summary.zeroComboRate * 100).toFixed(2)}%`);
      lines.push(`- avg bonusGranted: ${summary.bonusAvg.toFixed(3)}`);
      lines.push(
        `- score p50/p90/p99: ${summary.scoreP50} / ${summary.scoreP90} / ${summary.scoreP99}`,
      );
      lines.push(`- first 2+ turn p50: ${summary.firstComboP50 ?? 'n/a'}`);
      lines.push(
        `- special planned/offered/cleared/jokerCleared: ${summary.specialPlanned} / ${summary.specialOffered} / ${summary.specialCleared} / ${summary.jokerCleared}`,
      );
      lines.push(
        `- series latency p50/p95 ms: ${summary.latencyP50.toFixed(2)} / ${summary.latencyP95.toFixed(2)}`,
      );
      lines.push(
        `- wave share among scoring moves: ${JSON.stringify(summary.waveShare)}`,
      );
      lines.push(
        `- wall play seconds: ${((performance.now() - t0) / 1000).toFixed(1)}`,
      );
      lines.push('');
    }
  }
}

lines.push('## Ordering check (casual_lookahead combo2+ on scoring moves)');
lines.push('');
for (const engine of args.engines) {
  const easy = table.find(
    (t) => t.engine === engine && t.profile === 'easy' && t.bot === 'casual_lookahead',
  );
  const medium = table.find(
    (t) => t.engine === engine && t.profile === 'medium' && t.bot === 'casual_lookahead',
  );
  const hard = table.find(
    (t) => t.engine === engine && t.profile === 'hard' && t.bot === 'casual_lookahead',
  );
  if (!easy || !medium || !hard) {
    lines.push(`- ${engine}: casual_lookahead not in this run`);
    continue;
  }
  const e = easy.summary.combo2rateScoring;
  const m = medium.summary.combo2rateScoring;
  const h = hard.summary.combo2rateScoring;
  lines.push(
    `- ${engine}: easy=${(e * 100).toFixed(2)}% medium=${(m * 100).toFixed(2)}% hard=${(h * 100).toFixed(2)}% orderedEasy≥Med≥Hard=${e >= m && m >= h}`,
  );
}
lines.push('');
lines.push('## Notes');
lines.push('');
lines.push('- Balance acceptance is NOT claimed; owner gates O1–O7 unchanged.');
lines.push(
  '- COE parameters above are the reproducible staged settings; full 16×10000 envelope remains CPU-bound.',
);
lines.push('- Legacy engine has no special stones; special metrics are v4-only.');
lines.push('- Before (raw greedy) rates from prior report: easy 1.21% / medium 2.71% / hard 4.92%.');

writeFileSync(args.out, `${lines.join('\n')}\n`);
console.error(`wrote ${args.out}`);
console.log(`wrote ${args.out}`);
