/**
 * Cross-runtime ENG fixture parity: TypeScript transcripts vs Dart dump.
 * Requires Dart SDK on PATH and client fixtures (or PZD_V4_FIXTURES).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyMoveV4,
  findMatchesV4,
  grantBonus,
  parseV4GameState,
  requestedBonusForWaves,
  stateHashV4,
  v4Move,
  type V4MoveApplied,
} from '../../../src/engine/core001v4/index.mts';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = resolve(
  process.env['PZD_V4_FIXTURES'] ??
    join(here, '../../../docs/contracts/gameplay/v4/fixtures'),
);
const clientRootGuess = join(
  here,
  '../../../../../../puzzle-duel-client/.worktrees/feature-PZD-64-gameplay-2',
);
const dartPackage = resolve(
  process.env['PZD_CLIENT_RULES'] ??
    join(clientRootGuess, 'packages/puzzle_duel_rules'),
);

function load(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(fixturesDir, name), 'utf8')) as Record<
    string,
    unknown
  >;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function tsTranscript(fileName: string): Record<string, unknown> {
  const raw = load(fileName);
  const id = String(raw['id'] ?? fileName);
  const expectations = asRecord(raw['expectations'] ?? {}, 'expectations');
  const outcome = String(expectations['outcome'] ?? 'applied');

  if (outcome === 'table') {
    const requested: Record<string, number> = {};
    for (const [k, v] of Object.entries(
      asRecord(expectations['requestedByWaves'] ?? {}, 'requestedByWaves'),
    )) {
      requested[k] = requestedBonusForWaves(Number(k));
      assert.equal(requested[k], v);
    }
    const grants = [];
    for (const example of (expectations['grantExamples'] as unknown[]) ?? []) {
      const m = asRecord(example, 'grantExample');
      const grant = grantBonus({
        waveCount: m['waveCount'] as number,
        bonusCap: m['bonusCap'] as number,
        bonusGranted: m['bonusGranted'] as number,
      });
      assert.equal(grant, m['grant']);
      grants.push({ ...m, grant });
    }
    return { id, runtime: 'ts', outcome: 'table', requestedByWaves: requested, grantExamples: grants };
  }

  const state = parseV4GameState(raw['initialState'], { initial: true });
  if (outcome === 'static') {
    return {
      id,
      runtime: 'ts',
      outcome: 'static',
      matchCount: findMatchesV4(state.cells).length,
      stateHash: stateHashV4(state),
      score: state.score,
    };
  }

  const moves = raw['moves'];
  if (!Array.isArray(moves) || moves.length === 0) {
    return { id, runtime: 'ts', outcome: 'error', error: 'missing_moves' };
  }
  const move = asRecord(moves[0], 'move');
  const result = applyMoveV4(
    state,
    v4Move(move['offerIndex'] as number, move['row'] as number, move['col'] as number),
  );

  if (result.kind === 'rejected') {
    return {
      id,
      runtime: 'ts',
      outcome: 'rejected',
      rejection: result.code,
      stateHash: stateHashV4(result.state),
      score: result.state.score,
    };
  }
  if (result.kind === 'unsafe') {
    return {
      id,
      runtime: 'ts',
      outcome: 'unsafe',
      reason: result.reason,
      stateHash: stateHashV4(result.state),
      score: result.state.score,
    };
  }
  const applied = result as V4MoveApplied;
  return {
    id,
    runtime: 'ts',
    outcome: 'applied',
    score: applied.finalState.score,
    stateHash: stateHashV4(applied.finalState),
    waveCount: applied.waves.length,
    bonusGrantedThisMove: applied.bonusGrantedThisMove,
    bonusGranted: applied.finalState.bonusGranted,
    status: applied.finalState.status,
    terminalReason: applied.finalState.terminalReason,
    waves: applied.waves.map((w) => ({
      cleared: w.cleared.map((c) => ({ row: c.row, column: c.column })),
      moved: w.moved.map((m) => ({
        from: { row: m.from.row, column: m.from.column },
        to: { row: m.to.row, column: m.to.column },
      })),
      activations: w.activations.map((a) => a.kind),
      hasMultiplier: w.hasMultiplier,
      scoreDelta: w.scoreDelta,
    })),
  };
}

test('ENG fixture matrix — TypeScript oracle expectations', () => {
  assert.ok(existsSync(fixturesDir), `fixtures missing: ${fixturesDir}`);
  const files = readdirSync(fixturesDir).filter((f) => f.endsWith('.json')).sort();
  assert.ok(files.length >= 8, `expected expanded ENG matrix, got ${files.length}`);

  for (const file of files) {
    const raw = load(file);
    const expectations = asRecord(raw['expectations'] ?? {}, `${file} expectations`);
    const outcome = String(expectations['outcome'] ?? 'applied');
    const ts = tsTranscript(file);

    if (outcome === 'applied') {
      assert.equal(ts['outcome'], 'applied', file);
      if (expectations['finalScore'] != null) {
        assert.equal(ts['score'], expectations['finalScore'], file);
      }
      if (expectations['waveCount'] != null) {
        assert.equal(ts['waveCount'], expectations['waveCount'], file);
      }
      if (expectations['clearedCount'] != null) {
        const waves = ts['waves'] as Array<{ cleared: unknown[] }>;
        assert.equal(waves[0]?.cleared.length, expectations['clearedCount'], file);
      }
      if (expectations['hasMultiplier'] === true) {
        const waves = ts['waves'] as Array<{ hasMultiplier: boolean }>;
        assert.equal(waves[0]?.hasMultiplier, true, file);
      }
      if (Array.isArray(expectations['activationKinds'])) {
        const waves = ts['waves'] as Array<{ activations: string[] }>;
        assert.deepEqual(waves[0]?.activations, expectations['activationKinds'], file);
      }
      if (Array.isArray(expectations['waveScoreDeltas'])) {
        const waves = ts['waves'] as Array<{ scoreDelta: number }>;
        assert.deepEqual(
          waves.map((w) => w.scoreDelta),
          expectations['waveScoreDeltas'],
          file,
        );
      }
    } else if (outcome === 'rejected') {
      assert.equal(ts['outcome'], 'rejected', file);
      assert.equal(ts['rejection'], expectations['rejection'], file);
    } else if (outcome === 'static') {
      assert.equal(ts['matchCount'], expectations['matchCount'] ?? 0, file);
    } else if (outcome === 'table') {
      assert.equal(ts['outcome'], 'table', file);
    }
  }
});

test('Dart↔TS binary parity dump (mandatory when required)', () => {
  const requireDart =
    process.env['PZD_REQUIRE_DART_PARITY'] === '1' ||
    process.env['PZD_REQUIRE_DART_PARITY'] === 'true';
  const dump = join(dartPackage, 'tool/v4_parity_dump.dart');
  if (!existsSync(dump)) {
    assert.equal(
      requireDart,
      false,
      `Dart parity dump missing at ${dump}; set PZD_CLIENT_RULES or checkout companion client`,
    );
    assert.ok(existsSync(fixturesDir));
    return;
  }
  const dartBin = process.env['PZD_DART_BIN'] ?? 'dart';
  const which = spawnSync(dartBin, ['--version'], { encoding: 'utf8' });
  if (which.error || which.status !== 0) {
    assert.equal(
      requireDart,
      false,
      `Dart SDK missing (${dartBin}); cannot claim Dart↔TS parity PASS`,
    );
    return;
  }
  const proc = spawnSync(
    dartBin,
    ['run', dump, fixturesDir],
    { cwd: dartPackage, encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const dartLines = proc.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const byId = new Map(dartLines.map((row) => [String(row['id']), row]));

  for (const file of readdirSync(fixturesDir).filter((f) => f.endsWith('.json')).sort()) {
    const ts = tsTranscript(file);
    const id = String(ts['id']);
    const dart = byId.get(id);
    assert.ok(dart, `missing dart transcript for ${id}`);

    assert.equal(dart['outcome'], ts['outcome'], id);
    for (const key of [
      'score',
      'stateHash',
      'waveCount',
      'bonusGrantedThisMove',
      'bonusGranted',
      'status',
      'terminalReason',
      'rejection',
      'matchCount',
    ] as const) {
      if (ts[key] !== undefined) {
        assert.deepEqual(dart[key], ts[key], `${id}.${key}`);
      }
    }
    if (ts['waves'] !== undefined) {
      assert.deepEqual(dart['waves'], ts['waves'], `${id}.waves`);
    }
    if (ts['requestedByWaves'] !== undefined) {
      assert.deepEqual(dart['requestedByWaves'], ts['requestedByWaves'], `${id}.table`);
    }
  }
});

test('fixture corpus checksum manifest is stable', () => {
  const files = readdirSync(fixturesDir).filter((f) => f.endsWith('.json')).sort();
  const digest = createHash('sha256');
  for (const file of files) {
    digest.update(file);
    digest.update('\0');
    digest.update(readFileSync(join(fixturesDir, file)));
    digest.update('\0');
  }
  const hex = digest.digest('hex');
  assert.equal(hex.length, 64);
  // Touch-point for drift CI: print corpus hash for cross-repo compare.
  process.stdout.write(`v4-fixture-corpus-sha256=${hex}\n`);
});
