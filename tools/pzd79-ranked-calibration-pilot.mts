import { readFileSync } from 'node:fs';
import { reduceExperimentRows, diversifyExperimentRows } from './pzd79-ranked-calibration-rows.mts';
import { generateMedianGeometricExperimentCore, generateSelectiveGeometricExperimentCore } from '../src/engine/dynamic-fun/director.mts';
// Offline statistics only. Uses actual Celestial ranked execution, not mocks.
// Candidate states are not accepted by legacy server/manifest serialization.
import { createHash } from 'node:crypto';
import { Pcg32 } from '../src/generator.mts';
import { applyMove } from '../src/engine/core001v3/resolution.mts';
import { applyGeometricProbeMove } from '../src/engine/core001v3/resolution.mts';
import type { GameState, Move } from '../src/engine/core001v3/types.mts';
import { canonicalJsonV3 } from '../src/engine/core001v3/canonical.mts';
import { generatePrivateCelestialRowPlan, privateCelestialPlanDigest } from '../src/engine/dynamic-fun/celestial-row-plan.mts';
import { bindGeometricRankedExperiment, CELESTIAL_RANKED_BALANCE, GEOMETRIC_RANKED_EXPERIMENT, type CelestialDifficulty, type CelestialRankedState, type CelestialRankedOutcome } from '../src/engine/dynamic-fun/celestial-ranked.mts';
import { hasGeometricMatch } from '../src/engine/shared/geometric-piece.mts';

type Bot = 'random' | 'greedy';
type Engine = { start(seed: number): CelestialRankedState; apply(state: CelestialRankedState, move: Move): CelestialRankedOutcome };
type Game = { status: 'completed' | 'unsafe' | 'generation_failed'; score: number; turns: number; groups: number; waves: number; cleared: number; rows: number; firstScore: number; initialLegal: number; end: string; boardFingerprint: string; runtimeMs: number };
const difficultyList: CelestialDifficulty[] = ['easy', 'medium', 'hard'];
const bots: Bot[] = ['random', 'greedy'];
const syntheticKey = createHash('sha256').update('pzd79-offline-fairness-test-vector-not-runtime-secret').digest();
const integerArg = (name: string, fallback: number) => {
  const raw = process.argv.find(a => a.startsWith('--' + name + '='))?.split('=')[1];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) throw new Error(name);
  return value;
};
function moves(board: GameState): Move[] {
  const blocked = new Set(board.blocked.map(c => c.row * board.boardSize + c.column));
  const result: Move[] = [];
  for (let slot = 0; slot < 3; slot++) {
    if (board.offers[slot]?.kind !== 'piece') continue;
    for (let row = 0; row < board.boardSize; row++) {
      for (let column = 0; column < board.boardSize; column++) {
        if (board.cells[row]![column] === null && !blocked.has(row * board.boardSize + column)) {
          result.push({ offerIndex: slot as 0 | 1 | 2, tap: { row, column } });
        }
      }
    }
  }
  return result;
}
function pick(board: GameState, candidates: Move[], bot: Bot, rng: Pcg32, geometric: boolean): Move {
  if (bot === 'random') return candidates[rng.randBound(candidates.length)]!;
  let best = candidates[0]!;
  let bestScore = -1;
  const probe = geometric ? applyGeometricProbeMove : applyMove;
  // Both bots use only visible board/offers. No private row, generator or future offer lookahead.
  // Existing CORE placeholder stream is used by the probe but score is computed before refill.
  for (const move of candidates) {
    const result = probe(board, move);
    const score = result.kind === 'applied' ? result.scoreDelta : -1;
    if (score > bestScore) { best = move; bestScore = score; }
  }
  return best;
}
function play(engine: Engine, initial: CelestialRankedState | null, seed: number, bot: Bot, geometric: boolean): Game {
  const started = performance.now();
  const rng = new Pcg32();
  rng.seed32((seed ^ 0x71f0cb12) >>> 0);
  if (initial === null) return { status: 'generation_failed', score: 0, turns: 0, groups: 0, waves: 0, cleared: 0, rows: 0, firstScore: 0, initialLegal: 0, end: 'generation_failed', boardFingerprint: '', runtimeMs: 0 };
  let state = initial;
  const fingerprint = createHash('sha256').update(canonicalJsonV3({ cells: state.board.cells, blocked: state.board.blocked, offers: state.board.offers })).digest('hex');
  const initialLegal = moves(state.board).length;
  let groups = 0, waves = 0, cleared = 0, rows = 0, firstScore = 0;
  const result = (status: Game['status'], end: string): Game => ({ status, score: state.board.score, turns: state.board.turnsUsed, groups, waves, cleared, rows, firstScore, initialLegal, end, boardFingerprint: fingerprint, runtimeMs: Math.round(performance.now() - started) });
  while (state.board.status === 'in_progress') {
    const options = moves(state.board);
    if (options.length === 0 || state.board.turnsUsed >= state.board.moveLimit) return result('unsafe', 'illegal_in_progress_state');
    const chosen = pick(state.board, options, bot, rng, geometric);
    const out = engine.apply(state, chosen);
    if (out.result.kind !== 'applied') return result('unsafe', out.result.kind === 'unsafe' ? out.result.reason : out.result.code);
    if (geometric && hasGeometricMatch(out.state.board.cells)) return result('unsafe', 'unresolved_geometry');
    if (out.state.board.turnsUsed !== state.board.turnsUsed + 1 || out.state.board.score !== state.board.score + out.result.scoreDelta) return result('unsafe', 'turn_or_score_invariant');
    if (state.board.turnsUsed === 0) firstScore = out.result.scoreDelta;
    groups += out.comboCount;
    waves += out.result.waves.length;
    cleared += out.result.waves.reduce((n, w) => n + w.cleared.length, 0);
    rows += out.state.cursor - state.cursor;
    state = out.state;
  }
  return result('completed', state.board.terminalReason ?? 'unknown');
}

const densityTrim = integerArg('density-trim', 0);
const rowMin = process.argv.includes('--min-row');
const initialSelector = process.argv.find(a => a.startsWith('--initial-selector='))?.split('=')[1] ?? 'median';
if (initialSelector !== 'median' && initialSelector !== 'selective') throw new Error('initial-selector');
const diversifyRows = process.argv.includes('--diversify-rows');
const rowReductionBps = integerArg('row-reduction-bps', rowMin ? 10000 : 0);
if (rowReductionBps > 10000 || (rowMin && rowReductionBps !== 10000)) throw new Error('row-reduction-bps');
const difficulty = (process.argv.find(a => a.startsWith('--difficulty='))?.split('=')[1] ?? 'easy') as CelestialDifficulty;
if (!difficultyList.includes(difficulty)) throw new Error('difficulty');
const offset = integerArg('offset', 0);
const baselineFile = process.argv.find(a => a.startsWith('--baseline-file='))?.slice('--baseline-file='.length);
if (!baselineFile) throw new Error('required --baseline-file=<archived paired JSONL>');
const count = integerArg('count', 24);
if (count === 0 || offset + count > 0x100000000) throw new Error('seed range');
const balance = CELESTIAL_RANKED_BALANCE[difficulty];
if (balance.occupiedCount - densityTrim < 3) throw new Error('density-trim');
const archiveRows = readFileSync(baselineFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  .filter(r => r.cohort === 'paired-seed-full-generator' && r.difficulty === difficulty);
const oldRows = new Map(archiveRows.map(r => [r.seed + '/' + r.bot, r]));
if (oldRows.size !== archiveRows.length) throw new Error('duplicate paired archive rows');
for (let seed = offset; seed < offset + count; seed++) {
  const source = generatePrivateCelestialRowPlan(syntheticKey, `pzd79-offline-${seed}-${difficulty}`, 1, balance.boardSize, balance.moveLimit);
  const oldDigest = privateCelestialPlanDigest(source);
  const reduced = reduceExperimentRows(source, seed, rowReductionBps);
  const plan = diversifyRows ? diversifyExperimentRows(reduced) : reduced;
  const digest = privateCelestialPlanDigest(plan);
  const candidate = bindGeometricRankedExperiment(plan, digest, difficulty);
  const generate = initialSelector === 'selective' ? generateSelectiveGeometricExperimentCore : generateMedianGeometricExperimentCore;
  const generated = generate({ ...balance, occupiedCount: balance.occupiedCount - densityTrim }, seed);
  const initial = generated === null ? null : Object.freeze({ board: generated.state, supply: generated.supply, planDigest: digest, cursor: 0, experiment: GEOMETRIC_RANKED_EXPERIMENT });
  for (const bot of bots) {
    const row = oldRows.get(seed + '/' + bot);
    if (!row || row.digest !== oldDigest) throw new Error('paired seed mismatch');
    const game = play(candidate, initial, seed, bot, true);
    console.log(JSON.stringify({ seed, difficulty, bot, old: row.old, baseline: row.candidate, candidate: game, rowMin: rowReductionBps === 10000, rowReductionBps, densityTrim, initialSelector, diversifyRows, baselinePlanDigest: oldDigest, candidatePlanDigest: digest, samePlan: oldDigest === digest }));
  }
}
