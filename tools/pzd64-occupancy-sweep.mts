#!/usr/bin/env node
/**
 * PZD-64 isolated occupancy sweep (experiment only — does not mutate production defaults).
 *
 * Preserves board sizes, obstacles, base moves, specials 5/4/3, bonus caps, and engine semantics.
 * Only the `occupied` field is overridden via ephemeral profile objects.
 *
 * Usage:
 *   node --experimental-strip-types tools/pzd64-occupancy-sweep.mts --phase=tune --seeds=80
 *   node --experimental-strip-types tools/pzd64-occupancy-sweep.mts --phase=holdout --seeds=1000 --configs=14/15/20,12/14/18,16/16/20
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { applyMoveV4, type V4MoveApplied } from '../src/engine/core001v4/resolution.mts';
import {
  directionDelta,
  inBounds,
  v4Move,
  type V4GameState,
  type V4Piece,
} from '../src/engine/core001v4/types.mts';
import {
  V4Pcg32,
  V4_DIFFICULTIES,
  generateChallengeV2Raw,
  greedyScoringMove,
  type V4DifficultyProfile,
  type V4DifficultyWire,
} from '../src/generator/gen001v2.mts';
import { generateChallengeV2WithOpportunity } from '../src/generator/opportunity-engine.mts';

type BotName = 'casual_lookahead' | 'greedy_immediate_match';
type EngineName = 'raw_v4' | 'coe_v4';

type OccupancyTriple = Readonly<{ easy: number; medium: number; hard: number; label: string }>;

type GameRow = {
  score: number;
  turns: number;
  bonusGranted: number;
  scoringMoves: number;
  combo2: number;
  combo3: number;
  combo4: number;
  combo5plus: number;
  combo2plus: number;
  maxWave: number;
  firstCombo2Turn: number | null;
  zeroCombo: boolean;
  earlyBoardFull: boolean;
  endedNatural: boolean;
  specialPlanned: number;
  specialCleared: number;
  jokerCleared: number;
  avgOccupiedDuring: number;
  terminalReason: string | null;
  ms: number;
};

const EASY_OCC = [10, 12, 14, 16] as const;
const MED_OCC = [13, 14, 15, 16] as const;
const HARD_OCC = [18, 20, 22] as const;

function parseArgs(argv: string[]) {
  let seeds = 80;
  let phase: 'tune' | 'holdout' | 'diagnose' = 'tune';
  let out = 'docs/engine/PZD-64-OCCUPANCY-SWEEP.md';
  let engines: EngineName[] = ['raw_v4', 'coe_v4'];
  let bots: BotName[] = ['casual_lookahead', 'greedy_immediate_match'];
  let coeCandidates = 6;
  let coeBudget = 600;
  let configs: OccupancyTriple[] | null = null;
  let seedOffset = 0;
  for (const arg of argv) {
    if (arg.startsWith('--seeds=')) seeds = Number(arg.slice(8));
    if (arg.startsWith('--phase=')) phase = arg.slice(8) as typeof phase;
    if (arg.startsWith('--out=')) out = arg.slice(6);
    if (arg.startsWith('--engines='))
      engines = arg.slice(10).split(',').filter(Boolean) as EngineName[];
    if (arg.startsWith('--bots='))
      bots = arg.slice(7).split(',').filter(Boolean) as BotName[];
    if (arg.startsWith('--coe-candidates=')) coeCandidates = Number(arg.slice(17));
    if (arg.startsWith('--coe-budget=')) coeBudget = Number(arg.slice(13));
    if (arg.startsWith('--seed-offset=')) seedOffset = Number(arg.slice(14));
    if (arg.startsWith('--configs=')) {
      configs = arg
        .slice(10)
        .split(',')
        .map((s) => {
          const [e, m, h] = s.split('/').map(Number);
          return {
            easy: e!,
            medium: m!,
            hard: h!,
            label: `${e}/${m}/${h}`,
          };
        });
    }
  }
  return { seeds, phase, out, engines, bots, coeCandidates, coeBudget, configs, seedOffset };
}

function withOccupied(wire: V4DifficultyWire, occupied: number): V4DifficultyProfile {
  const base = V4_DIFFICULTIES[wire];
  const free = base.boardSize * base.boardSize - base.obstacles;
  if (occupied < 1 || occupied >= free) {
    throw new RangeError(`occupied=${occupied} invalid for ${wire} free=${free}`);
  }
  return Object.freeze({ ...base, occupied });
}

function allTuneTriples(): OccupancyTriple[] {
  const out: OccupancyTriple[] = [];
  for (const e of EASY_OCC) {
    for (const m of MED_OCC) {
      for (const h of HARD_OCC) {
        out.push({ easy: e, medium: m, hard: h, label: `${e}/${m}/${h}` });
      }
    }
  }
  // Prioritize 14/15/20 first in reporting; full grid still measured.
  out.sort((a, b) => {
    const score = (t: OccupancyTriple) =>
      (t.easy === 14 ? 0 : 1) + (t.medium === 15 ? 0 : 1) + (t.hard === 20 ? 0 : 1);
    return score(a) - score(b) || a.label.localeCompare(b.label);
  });
  return out;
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

function occupiedCount(state: V4GameState): number {
  let n = 0;
  for (const row of state.cells) for (const cell of row) if (cell != null) n += 1;
  return n;
}

function pickAnyLegalBest(state: V4GameState): V4MoveApplied | null {
  const empties = emptyCells(state);
  const offers: number[] = [];
  for (let o = 0; o < 3; o += 1) {
    if (state.offers[o]?.kind === 'piece') offers.push(o);
  }
  if (offers.length === 0 || empties.length === 0) return null;
  let best: V4MoveApplied | null = null;
  for (const offer of offers) {
    for (const cell of empties) {
      const result = applyMoveV4(state, v4Move(offer, cell.row, cell.col));
      if (result.kind !== 'applied') continue;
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
  return best;
}

function pickV4(state: V4GameState, bot: BotName): V4MoveApplied | null {
  // Greedy prefers immediate score gain; falls back to any legal placement so
  // full-game duration / mid-board metrics remain comparable to casual.
  // Without fallback, greedy aborts after ~2–3 turns whenever no match exists
  // (invalid accessibility proxy for tournament duration).
  if (bot === 'greedy_immediate_match') {
    return greedyScoringMove(state) ?? pickAnyLegalBest(state);
  }
  return pickAnyLegalBest(state);
}

function play(
  initial: V4GameState,
  bot: BotName,
): GameRow {
  const t0 = performance.now();
  let state = initial;
  let scoringMoves = 0;
  let combo2 = 0;
  let combo3 = 0;
  let combo4 = 0;
  let combo5plus = 0;
  let combo2plus = 0;
  let maxWave = 0;
  let firstCombo2Turn: number | null = null;
  let specialCleared = 0;
  let jokerCleared = 0;
  let accepted = 0;
  let occupiedSum = 0;
  let specialPlanned = 0;
  for (const o of initial.offers) {
    if (o.kind === 'piece' && isSpecial(o.piece)) specialPlanned += 1;
  }
  for (const p of initial.futurePieces) if (isSpecial(p)) specialPlanned += 1;

  while (state.status === 'in_progress') {
    occupiedSum += occupiedCount(state);
    const before = state.score;
    const applied = pickV4(state, bot);
    if (applied == null) break;
    accepted += 1;
    const waves = applied.waves.length;
    if (waves > maxWave) maxWave = waves;
    if (waves >= 2) {
      combo2plus += 1;
      firstCombo2Turn ??= accepted;
      if (waves === 2) combo2 += 1;
      else if (waves === 3) combo3 += 1;
      else if (waves === 4) combo4 += 1;
      else combo5plus += 1;
    }
    if (applied.finalState.score > before) scoringMoves += 1;
    for (const wave of applied.waves) {
      specialCleared += wave.activations.length;
      for (const a of wave.activations) if (a.kind === 'wild') jokerCleared += 1;
    }
    state = applied.finalState;
  }

  // Early board-full proxy: no legal moves before base move budget exhausted.
  const earlyBoardFull =
    state.status !== 'in_progress' &&
    state.terminalReason === 'no_legal_moves' &&
    state.turnsUsed < state.baseMoveLimit;

  return {
    score: state.score,
    turns: state.turnsUsed,
    bonusGranted: state.bonusGranted,
    scoringMoves,
    combo2,
    combo3,
    combo4,
    combo5plus,
    combo2plus,
    maxWave,
    firstCombo2Turn,
    zeroCombo: combo2plus === 0,
    earlyBoardFull,
    endedNatural: state.status !== 'in_progress',
    specialPlanned,
    specialCleared,
    jokerCleared,
    avgOccupiedDuring: accepted === 0 ? occupiedCount(initial) : occupiedSum / accepted,
    terminalReason: state.terminalReason,
    ms: performance.now() - t0,
  };
}

type BoardDiag = {
  shapeShare: Record<string, number>;
  directionShare: Record<string, number>;
  meanNnDist: number;
  freeShiftRatio: number;
  genFail: number;
};

function diagnoseBoard(state: V4GameState): Omit<BoardDiag, 'genFail'> {
  const shapes: Record<string, number> = {};
  const dirs: Record<string, number> = {};
  const coords: Array<{ r: number; c: number }> = [];
  const blocked = new Set(state.blocked.map((b) => `${b.row},${b.column}`));
  let freeShift = 0;
  let pieces = 0;
  for (let r = 0; r < state.boardSize; r += 1) {
    for (let c = 0; c < state.boardSize; c += 1) {
      const p = state.cells[r]![c];
      if (p == null) continue;
      pieces += 1;
      shapes[p.shape] = (shapes[p.shape] ?? 0) + 1;
      dirs[p.direction] = (dirs[p.direction] ?? 0) + 1;
      coords.push({ r, c });
      const [dr, dc] = directionDelta(p.direction);
      const tr = r + dr;
      const tc = c + dc;
      if (
        inBounds(tr, tc, state.boardSize) &&
        !blocked.has(`${tr},${tc}`) &&
        state.cells[tr]![tc] == null
      ) {
        freeShift += 1;
      }
    }
  }
  let nnSum = 0;
  for (let i = 0; i < coords.length; i += 1) {
    let best = Infinity;
    for (let j = 0; j < coords.length; j += 1) {
      if (i === j) continue;
      const d =
        Math.abs(coords[i]!.r - coords[j]!.r) + Math.abs(coords[i]!.c - coords[j]!.c);
      if (d < best) best = d;
    }
    if (best !== Infinity) nnSum += best;
  }
  const totalShapes = Object.values(shapes).reduce((a, b) => a + b, 0) || 1;
  const totalDirs = Object.values(dirs).reduce((a, b) => a + b, 0) || 1;
  return {
    shapeShare: Object.fromEntries(
      Object.entries(shapes).map(([k, v]) => [k, v / totalShapes]),
    ),
    directionShare: Object.fromEntries(
      Object.entries(dirs).map(([k, v]) => [k, v / totalDirs]),
    ),
    meanNnDist: coords.length <= 1 ? 0 : nnSum / coords.length,
    freeShiftRatio: pieces === 0 ? 0 : freeShift / pieces,
  };
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

function summarize(rows: GameRow[]) {
  const scoring = rows.reduce((a, r) => a + r.scoringMoves, 0) || 1;
  const scores = rows.map((r) => r.score).sort((a, b) => a - b);
  const first = rows
    .map((r) => r.firstCombo2Turn)
    .filter((x): x is number => x != null)
    .sort((a, b) => a - b);
  const turns = rows.map((r) => r.turns).sort((a, b) => a - b);
  return {
    games: rows.length,
    combo2rate: rows.reduce((a, r) => a + r.combo2, 0) / scoring,
    combo3rate: rows.reduce((a, r) => a + r.combo3, 0) / scoring,
    combo4rate: rows.reduce((a, r) => a + r.combo4, 0) / scoring,
    combo5rate: rows.reduce((a, r) => a + r.combo5plus, 0) / scoring,
    combo2plusRate: rows.reduce((a, r) => a + r.combo2plus, 0) / scoring,
    gamesWithCombo: rows.reduce((a, r) => a + (r.zeroCombo ? 0 : 1), 0) / Math.max(1, rows.length),
    firstComboP50: first.length ? pct(first, 50) : null,
    bonusAvg: rows.reduce((a, r) => a + r.bonusGranted, 0) / Math.max(1, rows.length),
    specialUtil:
      rows.reduce((a, r) => a + r.specialCleared, 0) /
      Math.max(1, rows.reduce((a, r) => a + r.specialPlanned, 0)),
    jokerCleared: rows.reduce((a, r) => a + r.jokerCleared, 0),
    earlyBoardFullRate:
      rows.reduce((a, r) => a + (r.earlyBoardFull ? 1 : 0), 0) / Math.max(1, rows.length),
    scoreP50: pct(scores, 50),
    scoreP90: pct(scores, 90),
    scoreP99: pct(scores, 99),
    turnsP50: pct(turns, 50),
    turnsP90: pct(turns, 90),
    avgOccupiedDuring:
      rows.reduce((a, r) => a + r.avgOccupiedDuring, 0) / Math.max(1, rows.length),
    endRate: rows.reduce((a, r) => a + (r.endedNatural ? 1 : 0), 0) / Math.max(1, rows.length),
  };
}

type CellKey = string;
function cellKey(
  triple: OccupancyTriple,
  engine: EngineName,
  profile: V4DifficultyWire,
  bot: BotName,
): CellKey {
  return `${triple.label}|${engine}|${profile}|${bot}`;
}

const args = parseArgs(process.argv.slice(2));
const triples =
  args.configs ??
  (args.phase === 'tune'
    ? allTuneTriples()
    : [
        { easy: 14, medium: 15, hard: 20, label: '14/15/20' },
        { easy: 12, medium: 14, hard: 18, label: '12/14/18' },
        { easy: 16, medium: 16, hard: 20, label: '16/16/20' },
      ]);

const corpusTag = createHash('sha256')
  .update(
    `occ-sweep|${args.phase}|${args.seeds}|${args.seedOffset}|${triples.map((t) => t.label).join(',')}|${args.engines.join(',')}|${args.bots.join(',')}|${args.coeCandidates}|${args.coeBudget}`,
  )
  .digest('hex');

const lines: string[] = [];
lines.push('# PZD-64 occupancy sweep (isolated experiment)');
lines.push('');
lines.push(`Generated: ${new Date().toISOString()}`);
lines.push(`Phase: **${args.phase}**`);
lines.push(`Seeds: **${args.seeds}** (offset ${args.seedOffset})`);
lines.push(`Engines: ${args.engines.join(', ')}`);
lines.push(`Bots: ${args.bots.join(', ')}`);
lines.push(`COE: candidates=${args.coeCandidates} budget=${args.coeBudget}`);
lines.push(`Corpus tag: \`${corpusTag}\``);
lines.push('');
lines.push(
  'Production defaults unchanged (Easy/Med/Hard occupied 10/15/22). Sweep uses ephemeral profile clones.',
);
lines.push(
  'Fixed: boards 5/6/7, obstacles 1/2/4, base moves 25/22/20, specials 5/4/3, bonus caps 8/6/5, cascade/shift/score semantics.',
);
lines.push('');

const table = new Map<CellKey, ReturnType<typeof summarize>>();
const genFails = new Map<string, number>();
const diagnostics = new Map<string, BoardDiag>();

const profiles: V4DifficultyWire[] = ['easy', 'medium', 'hard'];

for (const triple of triples) {
  for (const engine of args.engines) {
    for (const wire of profiles) {
      const occupied =
        wire === 'easy' ? triple.easy : wire === 'medium' ? triple.medium : triple.hard;
      const profile = withOccupied(wire, occupied);
      const cacheKey = `${triple.label}|${engine}|${wire}`;
      console.error(`[occ] cache ${cacheKey} seeds=${args.seeds}`);
      const cache = new Map<number, V4GameState | null>();
      let fails = 0;
      const diagAcc: BoardDiag = {
        shapeShare: {},
        directionShare: {},
        meanNnDist: 0,
        freeShiftRatio: 0,
        genFail: 0,
      };
      let diagN = 0;
      for (let i = 0; i < args.seeds; i += 1) {
        const seed = args.seedOffset + i + 1;
        let state: V4GameState | null = null;
        if (engine === 'raw_v4') {
          const raw = generateChallengeV2Raw({ profile, seed });
          if (raw.ok) state = raw.state;
          else fails += 1;
        } else {
          const coe = generateChallengeV2WithOpportunity({
            profile,
            seed,
            maxCandidates: args.coeCandidates,
            nodeBudget: args.coeBudget,
          });
          if (coe.ok) state = coe.state;
          else fails += 1;
        }
        cache.set(seed, state);
        if (state && diagN < Math.min(40, args.seeds)) {
          const d = diagnoseBoard(state);
          diagN += 1;
          diagAcc.meanNnDist += d.meanNnDist;
          diagAcc.freeShiftRatio += d.freeShiftRatio;
          for (const [k, v] of Object.entries(d.shapeShare)) {
            diagAcc.shapeShare[k] = (diagAcc.shapeShare[k] ?? 0) + v;
          }
          for (const [k, v] of Object.entries(d.directionShare)) {
            diagAcc.directionShare[k] = (diagAcc.directionShare[k] ?? 0) + v;
          }
        }
        if ((i + 1) % 100 === 0) {
          console.error(`[occ] cached ${cacheKey} ${i + 1}/${args.seeds}`);
        }
      }
      genFails.set(cacheKey, fails);
      if (diagN > 0) {
        diagnostics.set(cacheKey, {
          shapeShare: Object.fromEntries(
            Object.entries(diagAcc.shapeShare).map(([k, v]) => [k, v / diagN]),
          ),
          directionShare: Object.fromEntries(
            Object.entries(diagAcc.directionShare).map(([k, v]) => [k, v / diagN]),
          ),
          meanNnDist: diagAcc.meanNnDist / diagN,
          freeShiftRatio: diagAcc.freeShiftRatio / diagN,
          genFail: fails,
        });
      } else {
        diagnostics.set(cacheKey, {
          shapeShare: {},
          directionShare: {},
          meanNnDist: 0,
          freeShiftRatio: 0,
          genFail: fails,
        });
      }

      for (const bot of args.bots) {
        console.error(`[occ] play ${cacheKey}|${bot}`);
        const rows: GameRow[] = [];
        for (let i = 0; i < args.seeds; i += 1) {
          const seed = args.seedOffset + i + 1;
          const state = cache.get(seed);
          if (!state) continue;
          rows.push(play(state, bot));
        }
        table.set(cellKey(triple, engine, wire, bot), summarize(rows));
      }
    }
  }
}

function fmtPct(x: number): string {
  return `${(x * 100).toFixed(2)}%`;
}

lines.push('## Results matrix (combo2+ of scoring moves / games-with-combo / bonusAvg)');
lines.push('');
lines.push(
  '| Config | Engine | Profile | Bot | combo2+ | games w/ combo | bonusAvg | earlyFull | score p50 | turns p50 | avgOcc |',
);
lines.push('|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
for (const triple of triples) {
  for (const engine of args.engines) {
    for (const wire of profiles) {
      for (const bot of args.bots) {
        const s = table.get(cellKey(triple, engine, wire, bot));
        if (!s) continue;
        lines.push(
          `| ${triple.label} | ${engine} | ${wire} | ${bot} | ${fmtPct(s.combo2plusRate)} | ${fmtPct(s.gamesWithCombo)} | ${s.bonusAvg.toFixed(3)} | ${fmtPct(s.earlyBoardFullRate)} | ${s.scoreP50} | ${s.turnsP50} | ${s.avgOccupiedDuring.toFixed(1)} |`,
        );
      }
    }
  }
}
lines.push('');

const rankEngine: EngineName = args.engines.includes('coe_v4')
  ? 'coe_v4'
  : (args.engines[0] ?? 'raw_v4');

lines.push(`## Casual vs greedy proxy audit (${rankEngine})`);
lines.push('');
lines.push(
  '| Config | Profile | casual 2+ | greedy 2+ | casual−greedy | casual games w/ combo | greedy games w/ combo | casual turns p50 | greedy turns p50 |',
);
lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
for (const triple of triples) {
  for (const wire of profiles) {
    const c = table.get(cellKey(triple, rankEngine, wire, 'casual_lookahead'));
    const g = table.get(cellKey(triple, rankEngine, wire, 'greedy_immediate_match'));
    if (!c || !g) continue;
    lines.push(
      `| ${triple.label} | ${wire} | ${fmtPct(c.combo2plusRate)} | ${fmtPct(g.combo2plusRate)} | ${((c.combo2plusRate - g.combo2plusRate) * 100).toFixed(2)}pp | ${fmtPct(c.gamesWithCombo)} | ${fmtPct(g.gamesWithCombo)} | ${c.turnsP50} | ${g.turnsP50} |`,
    );
  }
}
lines.push('');
lines.push(
  '- Proxy validity: greedy prefers immediate matches then falls back to any legal placement; turns p50 should track casual closely. Large turn gaps indicate the match-only abort pathology.',
);
lines.push('');

lines.push(`## Ordering check (${rankEngine} / casual_lookahead combo2+)`);
lines.push('');
for (const triple of triples) {
  const e = table.get(cellKey(triple, rankEngine, 'easy', 'casual_lookahead'));
  const m = table.get(cellKey(triple, rankEngine, 'medium', 'casual_lookahead'));
  const h = table.get(cellKey(triple, rankEngine, 'hard', 'casual_lookahead'));
  if (!e || !m || !h) continue;
  const ordered = e.combo2plusRate >= m.combo2plusRate && m.combo2plusRate >= h.combo2plusRate;
  lines.push(
    `- ${triple.label}: easy=${fmtPct(e.combo2plusRate)} medium=${fmtPct(m.combo2plusRate)} hard=${fmtPct(h.combo2plusRate)} ordered=${ordered} gamesCombo=${fmtPct(e.gamesWithCombo)}/${fmtPct(m.gamesWithCombo)}/${fmtPct(h.gamesWithCombo)}`,
  );
}
lines.push('');

lines.push(`## Board diagnostics (initial, sample ≤40 boards, ${rankEngine})`);
lines.push('');
lines.push('| Config | Profile | genFail | meanNN | freeShift | shapes | dirs |');
lines.push('|---|---|---:|---:|---:|---|---|');
for (const triple of triples) {
  for (const wire of profiles) {
    const d = diagnostics.get(`${triple.label}|${rankEngine}|${wire}`);
    if (!d) continue;
    lines.push(
      `| ${triple.label} | ${wire} | ${d.genFail} | ${d.meanNnDist.toFixed(2)} | ${fmtPct(d.freeShiftRatio)} | ${JSON.stringify(d.shapeShare)} | ${JSON.stringify(d.directionShare)} |`,
    );
  }
}
lines.push('');

// Rank configs for recommendation: prioritize Easy>Med>Hard, Easy accessibility, bonus, low early-full, modest inflation vs baseline 10/15/22
type Ranked = {
  triple: OccupancyTriple;
  easy: number;
  medium: number;
  hard: number;
  ordered: boolean;
  easyGamesCombo: number;
  bonusEasy: number;
  earlyFullMax: number;
  scoreEasy: number;
  scoreHard: number;
  scoreInflationHardVsBase: number;
  score: number;
};

const baselineHard = table.get(
  cellKey(
    { easy: 10, medium: 15, hard: 22, label: '10/15/22' },
    rankEngine,
    'hard',
    'casual_lookahead',
  ),
);

const ranked: Ranked[] = [];
for (const triple of triples) {
  const e = table.get(cellKey(triple, rankEngine, 'easy', 'casual_lookahead'));
  const m = table.get(cellKey(triple, rankEngine, 'medium', 'casual_lookahead'));
  const h = table.get(cellKey(triple, rankEngine, 'hard', 'casual_lookahead'));
  if (!e || !m || !h) continue;
  const ordered = e.combo2plusRate >= m.combo2plusRate && m.combo2plusRate >= h.combo2plusRate;
  const earlyFullMax = Math.max(
    e.earlyBoardFullRate,
    m.earlyBoardFullRate,
    h.earlyBoardFullRate,
  );
  const inflation =
    baselineHard && baselineHard.scoreP50 > 0 ? h.scoreP50 / baselineHard.scoreP50 : 1;
  // Higher is better. Do not reward Hard suppression artificially — only ordering + Easy access.
  const score =
    (ordered ? 5 : 0) +
    e.combo2plusRate * 8 +
    e.gamesWithCombo * 4 +
    Math.min(e.bonusAvg, 0.5) * 2 -
    earlyFullMax * 3 -
    Math.max(0, inflation - 1.35) * 2 -
    Math.max(0, m.combo2plusRate - e.combo2plusRate) * 3 -
    Math.max(0, h.combo2plusRate - m.combo2plusRate) * 2;
  ranked.push({
    triple,
    easy: e.combo2plusRate,
    medium: m.combo2plusRate,
    hard: h.combo2plusRate,
    ordered,
    easyGamesCombo: e.gamesWithCombo,
    bonusEasy: e.bonusAvg,
    earlyFullMax,
    scoreEasy: e.scoreP50,
    scoreHard: h.scoreP50,
    scoreInflationHardVsBase: inflation,
    score,
  });
}
ranked.sort((a, b) => b.score - a.score);

lines.push(`## Top configurations (${rankEngine} casual evidence score)`);
lines.push('');
lines.push(
  '| Rank | Config | Easy/Med/Hard 2+ | ordered | Easy games w/ combo | Easy bonus | earlyFull max | Hard score p50 / infl. | score |',
);
lines.push('|---:|---|---|:---:|---:|---:|---:|---:|---:|');
ranked.slice(0, 8).forEach((r, i) => {
  lines.push(
    `| ${i + 1} | ${r.triple.label} | ${fmtPct(r.easy)} / ${fmtPct(r.medium)} / ${fmtPct(r.hard)} | ${r.ordered} | ${fmtPct(r.easyGamesCombo)} | ${r.bonusEasy.toFixed(3)} | ${fmtPct(r.earlyFullMax)} | ${r.scoreHard} / ${r.scoreInflationHardVsBase.toFixed(2)}x | ${r.score.toFixed(3)} |`,
  );
});
lines.push('');

lines.push('## Notes');
lines.push('');
lines.push('- No production `V4_DIFFICULTIES` mutation; owner approval required before default cutover.');
lines.push('- Candidate 14/15/20 prioritized in tune grid ordering but ranking is evidence-based.');
lines.push('- Spec 60/50/40 casual targets remain aspirational; report does not fabricate acceptance.');
lines.push('- Full 10k acceptance corpus remains a separate owner-gated step.');
lines.push(
  `- Ranking engine for this report: **${rankEngine}**. Mid-game avgOcc often depletes below initial occupied — occupancy alone may not sustain combos.`,
);

const jsonPath = args.out.replace(/\.md$/i, '.json');
writeFileSync(
  jsonPath,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      phase: args.phase,
      seeds: args.seeds,
      seedOffset: args.seedOffset,
      engines: args.engines,
      bots: args.bots,
      rankEngine,
      corpusTag,
      rows: [...table.entries()].map(([key, metrics]) => ({ key, ...metrics })),
      diagnostics: [...diagnostics.entries()].map(([key, v]) => ({ key, ...v })),
      ranked: ranked.slice(0, 12).map((r) => ({
        label: r.triple.label,
        easy: r.easy,
        medium: r.medium,
        hard: r.hard,
        ordered: r.ordered,
        easyGamesCombo: r.easyGamesCombo,
        bonusEasy: r.bonusEasy,
        earlyFullMax: r.earlyFullMax,
        scoreEasy: r.scoreEasy,
        scoreHard: r.scoreHard,
        scoreInflationHardVsBase: r.scoreInflationHardVsBase,
        score: r.score,
      })),
    },
    null,
    2,
  ),
);

writeFileSync(args.out, `${lines.join('\n')}\n`);
console.error(`wrote ${args.out}`);
console.error(`wrote ${jsonPath}`);
console.log(JSON.stringify({ out: args.out, top: ranked.slice(0, 3).map((r) => r.triple.label) }));
