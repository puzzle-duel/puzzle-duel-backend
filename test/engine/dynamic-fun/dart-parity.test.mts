/**
 * PZD-64 1C cross-language parity: Dart reference (client) vs TypeScript port.
 * 1) Committed Dart-generated fixtures are regenerated in TS and compared byte-for-byte.
 * 2) With PZD_REQUIRE_DART_PARITY=1 a live Dart run on fresh seeds is mandatory (fail closed).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fdlibmExp, fdlibmLog, fromBits, toBits } from '../../../src/engine/dynamic-fun/canonical-math.mts';
import type { DynamicFunDifficulty } from '../../../src/engine/dynamic-fun/ranked.mts';
import { gameLines, initialLines } from '../../../tools/dfd-parity-dump.mts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '../../../docs/contracts/gameplay/dynamic-fun-v1/fixtures');
const clientRootGuess = join(here, '../../../../../../puzzle-duel-client/.worktrees/feature-PZD-64-gameplay-2');
const dartPackage = resolve(process.env['PZD_CLIENT_RULES'] ?? join(clientRootGuess, 'packages/puzzle_duel_rules'));
const DIFFS: readonly DynamicFunDifficulty[] = ['easy', 'medium', 'hard'];

const read = (name: string) => readFileSync(join(fixtures, name), 'utf8');
const joinLines = (it: Iterable<string>) => [...it].map((l) => `${l}\n`).join('');
const hex = (d: number) => toBits(d).toString(16).padStart(16, '0');

describe('PZD-64 1C Dart↔TS parity (committed Dart fixtures)', () => {
  for (const d of DIFFS) {
    it(`${d}: 200 initial digests + 4 full envelopes are byte-identical`, () => {
      assert.equal(joinLines(initialLines(d, 0, 200, false)), read(`initial-${d}.jsonl`));
      assert.equal(joinLines(initialLines(d, 0, 4, true)), read(`initial-full-${d}.jsonl`));
    });
    it(`${d}: full-game traces (greedy x2, random x1) are byte-identical`, () => {
      assert.equal(joinLines(gameLines(d, 'greedy', 0, 2)), read(`games-${d}-greedy.jsonl`));
      assert.equal(joinLines(gameLines(d, 'random', 0, 1)), read(`games-${d}-random.jsonl`));
    });
  }
  it('canonical math vectors are bit-identical to the Dart reference', () => {
    const lines = read('math-vectors.jsonl').trim().split('\n');
    assert.ok(lines.length > 1000);
    for (const line of lines) {
      const o = JSON.parse(line) as Record<string, string | number>;
      let v: number;
      if (o.k === 'exp') v = fdlibmExp((Number(o.b) / 1000) * (Number(o.d) / 1000));
      else if (o.k === 'logn') v = fdlibmLog(Number(o.n));
      else if (o.k === 'logp') v = fdlibmLog(Number(o.w) / Number(o.t));
      else if (o.k === 'logr') v = fdlibmLog(fromBits(BigInt(`0x${o.x}`)));
      else if (o.k === 'expr') v = fdlibmExp(fromBits(BigInt(`0x${o.x}`)));
      else throw new Error(`unknown vector kind ${String(o.k)}`);
      assert.equal(hex(v), o.v, line);
    }
  });
});

describe('PZD-64 1C Dart↔TS parity (live Dart, fresh seeds)', () => {
  it('Dart dump equals TS dump for fresh initial seeds and full games', (t) => {
    const requireDart =
      process.env['PZD_REQUIRE_DART_PARITY'] === '1' || process.env['PZD_REQUIRE_DART_PARITY'] === 'true';
    const dump = join(dartPackage, 'tool/tournament_dfd_parity_dump.dart');
    if (!existsSync(dump)) {
      assert.equal(requireDart, false, `Dart dump missing at ${dump}; set PZD_CLIENT_RULES`);
      t.skip('Dart dump not available');
      return;
    }
    const dartBin = process.env['PZD_DART_BIN'] ?? 'dart';
    const probe = spawnSync(dartBin, ['--version'], { encoding: 'utf8' });
    if (probe.error || probe.status !== 0) {
      assert.equal(requireDart, false, `Dart SDK missing (${dartBin}); cannot claim Dart↔TS parity PASS`);
      t.skip('Dart SDK not available');
      return;
    }
    const run = (args: string[]) => {
      const proc = spawnSync(dartBin, ['run', dump, ...args], {
        cwd: dartPackage,
        encoding: 'utf8',
        timeout: 240_000,
        maxBuffer: 64 * 1024 * 1024,
      });
      assert.equal(proc.status, 0, proc.stderr || proc.stdout);
      return proc.stdout;
    };
    for (const d of DIFFS) {
      assert.equal(run(['initial', d, '50000', '100']), joinLines(initialLines(d, 50000, 100, false)), `initial ${d}`);
      assert.equal(run(['games', d, 'greedy', '5000', '3']), joinLines(gameLines(d, 'greedy', 5000, 3)), `greedy ${d}`);
      assert.equal(run(['games', d, 'random', '5000', '3']), joinLines(gameLines(d, 'random', 5000, 3)), `random ${d}`);
    }
  });
});
