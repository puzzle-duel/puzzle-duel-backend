// Offline evidence aggregation. Completeness and safety checks are not an
// owner-approved statistical acceptance decision.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
type RawGame = { status: string; score?: number; turns?: number; groups?: number; waves?: number; cleared?: number; rows?: number; firstScore?: number; initialLegal?: number; end?: string; boardFingerprint?: string; runtimeMs?: number };
type RawPair = { seed: number; difficulty: string; bot: string; cohort: string; digest: string; legacyGenerationMs?: number; candidateGenerationMs?: number | null; old: RawGame; candidate: RawGame };
const difficulties = ['easy', 'medium', 'hard'];
const bots = ['random', 'greedy'];
const cohorts = ['paired-seed-full-generator', 'paired-seed-common-start'];
const dir = process.argv[2];
const expected = Number(process.argv[3] ?? 10000);
if (!dir || !Number.isSafeInteger(expected) || expected < 1) throw new Error('usage: summary <dir> [expected count]');
function files(folder: string): string[] {
  return readdirSync(folder).flatMap(name => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.jsonl') ? [path] : [];
  });
}
const groups = new Map<string, RawPair[]>();
const seen = new Set<string>();
const plans = new Map<string, string>();
let bad = 0;
for (const file of files(dir)) for (const line of readFileSync(file, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const r = JSON.parse(line) as RawPair;
  if (!Number.isSafeInteger(r.seed) || r.seed < 0 || r.seed >= expected ||
      !difficulties.includes(r.difficulty) || !bots.includes(r.bot) || !cohorts.includes(r.cohort) ||
      !/^[0-9a-f]{64}$/.test(r.digest)) throw new Error('invalid evidence row');
  const key = [r.difficulty, r.bot, r.cohort].join('/');
  const rowKey = key + '/' + r.seed;
  if (seen.has(rowKey)) throw new Error('duplicate evidence ' + rowKey);
  seen.add(rowKey);
  const planKey = r.difficulty + '/' + r.seed;
  if (plans.has(planKey) && plans.get(planKey) !== r.digest) throw new Error('plan divergence ' + planKey);
  plans.set(planKey, r.digest);
  if (r.cohort === cohorts[1] && r.old.status === 'completed' && r.candidate.status === 'completed' &&
      r.old.boardFingerprint !== r.candidate.boardFingerprint) throw new Error('common start diverged');
  for (const game of [r.old, r.candidate]) {
    if (game.status === 'unsafe') bad++;
    if (!['completed', 'unsafe', 'generation_failed', 'excluded_initial_geometry'].includes(game.status)) throw new Error('invalid game status');
    if (game.status === 'completed' && (!Number.isSafeInteger(game.score) || !Number.isSafeInteger(game.turns) || game.end === 'unknown')) throw new Error('invalid completed game');
  }
  const list = groups.get(key) ?? [];
  list.push(r);
  groups.set(key, list);
}
function stats(values: number[]) {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const q = (p: number) => values[Math.ceil(values.length * p) - 1]!;
  return { n: values.length, mean, median: values.length % 2 ? q(.5) : (values[values.length / 2 - 1]! + values[values.length / 2]!) / 2, p90: q(.9), p95: q(.95), variance: values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length, min: values[0], max: values.at(-1) };
}
const numeric = ['score', 'turns', 'groups', 'waves', 'cleared', 'rows', 'firstScore', 'initialLegal', 'runtimeMs'] as const;
function summarize(games: RawGame[]) {
  const status: Record<string, number> = {}, terminal: Record<string, number> = {};
  for (const g of games) {
    status[g.status] = (status[g.status] ?? 0) + 1;
    if (g.end) terminal[g.end] = (terminal[g.end] ?? 0) + 1;
  }
  const completed = games.filter(g => g.status === 'completed');
  return { status, terminal, distributions: Object.fromEntries(numeric.map(k => [k, stats(completed.map(g => g[k]!).filter(Number.isFinite))])) };
}
const report: Record<string, unknown> = {};
let missing = 0;
for (const difficulty of difficulties) for (const bot of bots) for (const cohort of cohorts) {
  const key = [difficulty, bot, cohort].join('/');
  const rows = groups.get(key) ?? [];
  missing += expected - rows.length;
  const paired = rows.filter(r => r.old.status === 'completed' && r.candidate.status === 'completed');
  report[key] = { rows: rows.length, old: summarize(rows.map(r => r.old)), candidate: summarize(rows.map(r => r.candidate)), pairedCompleted: paired.length, legacyGenerationMs: stats(rows.map(r => r.legacyGenerationMs!).filter(Number.isFinite)), candidateGenerationMs: stats(rows.map(r => r.candidateGenerationMs!).filter(Number.isFinite)), pairedScoreDelta: stats(paired.map(r => r.candidate.score! - r.old.score!)), pairedTurnDelta: stats(paired.map(r => r.candidate.turns! - r.old.turns!)) };
}
const means = Object.fromEntries(cohorts.map(cohort => [cohort, Object.fromEntries(difficulties.map(difficulty => {
  const average = (bot: string, side: 'old' | 'candidate') => {
    const rows = groups.get([difficulty, bot, cohort].join('/')) ?? [];
    return stats(rows.filter(r => r.old.status === 'completed' && r.candidate.status === 'completed').map(r => r[side].score!))?.mean ?? null;
  };
  const oldRandom = average('random', 'old'), oldGreedy = average('greedy', 'old');
  const candidateRandom = average('random', 'candidate'), candidateGreedy = average('greedy', 'candidate');
  return [difficulty, { oldRandom, oldGreedy, candidateRandom, candidateGreedy,
    oldGreedyAdvantage: oldRandom === null || oldGreedy === null ? null : oldGreedy - oldRandom,
    candidateGreedyAdvantage: candidateRandom === null || candidateGreedy === null ? null : candidateGreedy - candidateRandom }];
}))]));
// Compare skill on the SAME seed/plan, not just unrelated cohort averages.
const pairedSkill = Object.fromEntries(cohorts.map(cohort => [cohort, Object.fromEntries(difficulties.map(difficulty => {
  const random = groups.get([difficulty, 'random', cohort].join('/')) ?? [];
  const greedy = new Map((groups.get([difficulty, 'greedy', cohort].join('/')) ?? []).map(r => [r.seed, r]));
  const pairs = random.flatMap(r => {
    const g = greedy.get(r.seed);
    if (g === undefined) return [];
    for (const side of ['old', 'candidate'] as const) {
      if (r[side].status === 'completed' && g[side].status === 'completed' &&
          r[side].boardFingerprint !== g[side].boardFingerprint) throw new Error('bot start diverged: ' + difficulty + '/' + cohort + '/' + r.seed + '/' + side);
    }
    if ([r.old, r.candidate, g.old, g.candidate].some(game => game.status !== 'completed')) return [];
    return [{ old: g.old.score! - r.old.score!, candidate: g.candidate.score! - r.candidate.score! }];
  });
  const distribution = (side: 'old' | 'candidate') => ({
    wins: pairs.filter(p => p[side] > 0).length,
    ties: pairs.filter(p => p[side] === 0).length,
    losses: pairs.filter(p => p[side] < 0).length,
    winRate: pairs.length ? pairs.filter(p => p[side] > 0).length / pairs.length : null,
    scoreMargin: stats(pairs.map(p => p[side])),
  });
  return [difficulty, {
    pairedCompleted: pairs.length,
    old: distribution('old'),
    candidate: distribution('candidate'),
    oldWinToCandidateLoss: pairs.filter(p => p.old > 0 && p.candidate < 0).length,
    oldLossToCandidateWin: pairs.filter(p => p.old < 0 && p.candidate > 0).length,
    oldWinToCandidateTie: pairs.filter(p => p.old > 0 && p.candidate === 0).length,
    marginDelta: stats(pairs.map(p => p.candidate - p.old)),
  }];
}))]));
console.log(JSON.stringify({ expectedPerGroup: expected, missing, unsafe: bad, dataIntegrity: missing === 0 && bad === 0 ? 'PASS' : 'FAIL', rankedAcceptance: 'OWNER_REVIEW_REQUIRED', difficultyAndSkill: means, pairedSkill, report }, null, 2));
if (missing || bad) process.exitCode = 1;
