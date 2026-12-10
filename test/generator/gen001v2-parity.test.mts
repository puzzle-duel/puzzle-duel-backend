/**
 * gen-001.v2 Dart↔TS canonical byte / stateHash parity (fail closed when required).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalJsonV4, stateHashV4 } from '../../src/engine/core001v4/canonical.mts';
import { stateToJson } from '../../src/engine/core001v4/types.mts';
import {
  generateChallengeV2Raw,
  type V4DifficultyWire,
} from '../../src/generator/gen001v2.mts';

const here = dirname(fileURLToPath(import.meta.url));
const clientRootGuess = join(
  here,
  '../../../../../../puzzle-duel-client/.worktrees/feature-PZD-64-gameplay-2',
);
const dartPackage = resolve(
  process.env['PZD_CLIENT_RULES'] ?? join(clientRootGuess, 'packages/puzzle_duel_rules'),
);
const seeds = [1, 7, 42, 99, 12345] as const;
const profiles: V4DifficultyWire[] = ['easy', 'medium', 'hard'];

test('gen-001.v2 raw TS self-determinism', () => {
  for (const profile of profiles) {
    for (const seed of seeds) {
      const a = generateChallengeV2Raw({ profile, seed });
      const b = generateChallengeV2Raw({ profile, seed });
      assert.equal(a.ok, b.ok, `${profile}/${seed}`);
      if (!a.ok || !b.ok) continue;
      assert.equal(stateHashV4(a.state), stateHashV4(b.state));
      assert.equal(canonicalJsonV4(stateToJson(a.state)), canonicalJsonV4(stateToJson(b.state)));
    }
  }
});

test('gen-001.v2 Dart↔TS canonical parity (mandatory when required)', () => {
  const requireDart =
    process.env['PZD_REQUIRE_DART_PARITY'] === '1' ||
    process.env['PZD_REQUIRE_DART_PARITY'] === 'true';
  const dump = join(dartPackage, 'tool/gen_v2_parity_dump.dart');
  if (!existsSync(dump)) {
    assert.equal(requireDart, false, `gen_v2_parity_dump.dart missing at ${dump}`);
    return;
  }
  const dartBin = process.env['PZD_DART_BIN'] ?? 'dart';
  const which = spawnSync(dartBin, ['--version'], { encoding: 'utf8' });
  if (which.error || which.status !== 0) {
    assert.equal(requireDart, false, `Dart SDK missing (${dartBin})`);
    return;
  }
  const proc = spawnSync(
    dartBin,
    ['run', dump, ...seeds.map(String)],
    { cwd: dartPackage, encoding: 'utf8', timeout: 120_000 },
  );
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const dartRows = proc.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(dartRows.length >= profiles.length * seeds.length);

  for (const row of dartRows) {
    const profile = String(row['profile']) as V4DifficultyWire;
    const seed = Number(row['seed']);
    const ts = generateChallengeV2Raw({ profile, seed });
    if (row['ok'] !== true) {
      assert.equal(ts.ok, false, `${profile}/${seed} dart failed but ts ok`);
      continue;
    }
    assert.equal(ts.ok, true, `${profile}/${seed}`);
    if (!ts.ok) continue;
    assert.deepEqual(ts.specialIndices, row['specialIndices'], `${profile}/${seed} specials`);
    assert.equal(stateHashV4(ts.state), row['stateHash'], `${profile}/${seed} hash`);
    assert.equal(
      canonicalJsonV4(stateToJson(ts.state)),
      row['canonical'],
      `${profile}/${seed} canonical bytes`,
    );
  }
});
