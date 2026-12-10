#!/usr/bin/env node
/**
 * Emit SVG charts from occupancy sweep JSON (experiment reporting only).
 */
import { readFileSync, writeFileSync } from 'node:fs';

const jsonPath = process.argv[2] ?? 'docs/engine/PZD-64-OCCUPANCY-TUNE-RAW-80.json';
const outPath = process.argv[3] ?? 'docs/engine/PZD-64-OCCUPANCY-CHARTS.svg';

type Row = {
  key: string;
  combo2plusRate: number;
  gamesWithCombo: number;
  scoreP50: number;
  turnsP50: number;
  earlyBoardFullRate: number;
  avgOccupiedDuring: number;
};

const data = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
  rows?: Row[];
  ranked?: Array<{ label: string; easy: number; medium: number; hard: number; ordered: boolean }>;
};

const rows = data.rows ?? [];
const casual = rows.filter((r) => r.key.includes('|casual_lookahead') && !r.key.includes('greedy'));

function parseKey(key: string) {
  const [cfg, engine, profile, bot] = key.split('|');
  return { cfg: cfg!, engine: engine!, profile: profile!, bot: bot! };
}

const byCfg = new Map<string, Record<string, Row>>();
for (const r of casual) {
  const { cfg, engine, profile } = parseKey(r.key);
  if (engine !== 'raw_v4' && engine !== 'coe_v4') continue;
  const k = `${cfg}|${engine}`;
  if (!byCfg.has(k)) byCfg.set(k, {});
  byCfg.get(k)![profile] = r;
}

const preferredEngine = [...byCfg.keys()].some((k) => k.endsWith('|coe_v4'))
  ? 'coe_v4'
  : 'raw_v4';

const configs = [...new Set([...byCfg.keys()].filter((k) => k.endsWith(`|${preferredEngine}`)).map((k) => k.split('|')[0]!))];

function combo(cfg: string, profile: string): number {
  return (byCfg.get(`${cfg}|${preferredEngine}`)?.[profile]?.combo2plusRate ?? 0) * 100;
}

function games(cfg: string, profile: string): number {
  return (byCfg.get(`${cfg}|${preferredEngine}`)?.[profile]?.gamesWithCombo ?? 0) * 100;
}

// Rank by Easy≥Med≥Hard then Easy combo
const ranked = configs
  .map((cfg) => {
    const e = combo(cfg, 'easy');
    const m = combo(cfg, 'medium');
    const h = combo(cfg, 'hard');
    const ordered = e >= m && m >= h;
    const score = (ordered ? 1000 : 0) + e * 20 + Math.max(0, e - m) * 10 + Math.max(0, m - h) * 10 + games(cfg, 'easy');
    return { cfg, e, m, h, ordered, score, ge: games(cfg, 'easy'), gm: games(cfg, 'medium'), gh: games(cfg, 'hard') };
  })
  .sort((a, b) => b.score - a.score)
  .slice(0, 8);

const W = 920;
const H = 560;
const padL = 70;
const padR = 30;
const padT = 50;
const padB = 90;
const chartW = W - padL - padR;
const chartH = (H - padT - padB - 40) / 2;
const barGroup = chartW / Math.max(1, ranked.length);
const barW = barGroup / 4.2;

function bar(x: number, yBase: number, hMax: number, value: number, maxV: number, color: string): string {
  const h = Math.max(0, (value / maxV) * hMax);
  const y = yBase + hMax - h;
  return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${color}" rx="2"/>`;
}

const maxCombo = Math.max(6, ...ranked.flatMap((r) => [r.e, r.m, r.h]));
const maxGames = Math.max(50, ...ranked.flatMap((r) => [r.ge, r.gm, r.gh]));

let svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="100%" height="100%" fill="#0f1419"/>
  <text x="${padL}" y="28" fill="#e7ecf3" font-family="ui-sans-serif,system-ui" font-size="16" font-weight="600">PZD-64 occupancy sweep — casual combo accessibility (${preferredEngine})</text>
  <text x="${padL}" y="46" fill="#9aa7b5" font-family="ui-sans-serif,system-ui" font-size="11">Top configs by Easy≥Med≥Hard ordering + Easy lift. Production defaults unchanged.</text>
`;

// Panel 1: combo2+
const y1 = padT + 10;
svg += `<text x="${padL}" y="${y1}" fill="#c5d0db" font-family="ui-sans-serif,system-ui" font-size="12">Genuine combo2+ rate (% of scoring moves)</text>`;
ranked.forEach((r, i) => {
  const x0 = padL + i * barGroup + 8;
  svg += bar(x0, y1 + 8, chartH - 20, r.e, maxCombo, '#5b9bd5');
  svg += bar(x0 + barW + 2, y1 + 8, chartH - 20, r.m, maxCombo, '#70ad47');
  svg += bar(x0 + 2 * (barW + 2), y1 + 8, chartH - 20, r.h, maxCombo, '#ed7d31');
  svg += `<text x="${(x0 + 1.5 * barW).toFixed(1)}" y="${y1 + chartH + 4}" fill="${r.ordered ? '#8fd19e' : '#d0a060'}" font-family="ui-sans-serif,system-ui" font-size="10" text-anchor="middle">${r.cfg}${r.ordered ? ' ✓' : ''}</text>`;
});

// Panel 2: games with combo
const y2 = y1 + chartH + 40;
svg += `<text x="${padL}" y="${y2}" fill="#c5d0db" font-family="ui-sans-serif,system-ui" font-size="12">Games with ≥1 genuine 2+ combo (%)</text>`;
ranked.forEach((r, i) => {
  const x0 = padL + i * barGroup + 8;
  svg += bar(x0, y2 + 8, chartH - 20, r.ge, maxGames, '#5b9bd5');
  svg += bar(x0 + barW + 2, y2 + 8, chartH - 20, r.gm, maxGames, '#70ad47');
  svg += bar(x0 + 2 * (barW + 2), y2 + 8, chartH - 20, r.gh, maxGames, '#ed7d31');
  svg += `<text x="${(x0 + 1.5 * barW).toFixed(1)}" y="${y2 + chartH + 4}" fill="#9aa7b5" font-family="ui-sans-serif,system-ui" font-size="10" text-anchor="middle">${r.cfg}</text>`;
});

svg += `
  <g font-family="ui-sans-serif,system-ui" font-size="11">
    <rect x="${W - 220}" y="${H - 28}" width="12" height="12" fill="#5b9bd5" rx="2"/><text x="${W - 204}" y="${H - 18}" fill="#c5d0db">Easy</text>
    <rect x="${W - 160}" y="${H - 28}" width="12" height="12" fill="#70ad47" rx="2"/><text x="${W - 144}" y="${H - 18}" fill="#c5d0db">Medium</text>
    <rect x="${W - 90}" y="${H - 28}" width="12" height="12" fill="#ed7d31" rx="2"/><text x="${W - 74}" y="${H - 18}" fill="#c5d0db">Hard</text>
  </g>
</svg>
`;

writeFileSync(outPath, svg);
console.log(JSON.stringify({ outPath, preferredEngine, top: ranked.slice(0, 3) }, null, 2));
