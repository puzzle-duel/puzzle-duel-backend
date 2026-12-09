import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyMoveV4,
  parseV4GameState,
  v4Move,
  type V4Coord,
} from '../../../src/engine/core001v4/index.mts';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir =
  process.env['PZD_V4_FIXTURES'] ??
  join(here, '../../../docs/contracts/gameplay/v4/fixtures');

function load(name: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(join(fixturesDir, name), 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`fixture ${name} is not an object`);
  }
  return parsed as Record<string, unknown>;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

const uatFiles = readdirSync(fixturesDir)
  .filter((name) => name.startsWith('PZD64-UAT-') && name.endsWith('.json'))
  .sort();

test('PZD-64 UAT fixtures are present (specials + cascades)', () => {
  assert.equal(uatFiles.length, 8);
  assert.ok(uatFiles.includes('PZD64-UAT-cascade_5.json'));
  assert.ok(uatFiles.includes('PZD64-UAT-special_wild.json'));
});

for (const file of uatFiles) {
  test(`${file} matches Dart-exported expectations`, () => {
    const fixture = load(file);
    const state = parseV4GameState(asRecord(fixture['initialState'], 'initialState'), {
      initial: true,
    });
    const moves = fixture['moves'];
    if (!Array.isArray(moves)) throw new Error('moves');
    const move = asRecord(moves[0], 'move');
    const offerIndex = move['offerIndex'];
    const row = move['row'];
    const col = move['col'];
    if (typeof offerIndex !== 'number' || typeof row !== 'number' || typeof col !== 'number') {
      throw new Error('move fields');
    }
    const expectations = asRecord(fixture['expectations'], 'expectations');
    const outcome = applyMoveV4(state, v4Move(offerIndex, row, col));
    assert.equal(outcome.kind, 'applied', file);
    if (outcome.kind !== 'applied') return;
    assert.equal(outcome.finalState.score, expectations['finalScore'], file);
    assert.equal(outcome.waves.length, expectations['waveCount'], file);
    assert.equal(outcome.bonusGrantedThisMove, expectations['bonusGranted'], file);
    const landing = asRecord(expectations['landing'], 'landing');
    assert.equal(outcome.landing.row, landing['row'], file);
    assert.equal(outcome.landing.column, landing['column'], file);
    const cleared = expectations['clearedPerWave'];
    if (Array.isArray(cleared)) {
      for (let i = 0; i < cleared.length; i++) {
        const wantWave: unknown = cleared[i];
        if (!Array.isArray(wantWave)) continue;
        const waveResult = outcome.waves[i];
        const gotWave: readonly V4Coord[] = waveResult
          ? waveResult.cleared
          : [];
        assert.equal(
          gotWave.length,
          wantWave.length,
          `${file} wave ${i + 1} clear count`,
        );
        for (let j = 0; j < wantWave.length; j++) {
          const cell = asRecord(wantWave[j], 'clear cell');
          assert.equal(gotWave[j]?.row, cell['row'], `${file} W${i + 1}[${j}] row`);
          assert.equal(
            gotWave[j]?.column,
            cell['column'],
            `${file} W${i + 1}[${j}] col`,
          );
        }
      }
    }

    const waveTraces = expectations['waves'];
    if (Array.isArray(waveTraces)) {
      assert.equal(waveTraces.length, outcome.waves.length, `${file} wave traces`);
      for (let i = 0; i < waveTraces.length; i++) {
        const trace = asRecord(waveTraces[i], `wave trace ${i}`);
        assert.equal(trace['wave'], i + 1, file);
        assert.equal(trace['scoreDelta'], outcome.waves[i]?.scoreDelta, file);
        assert.equal(typeof trace['boardBeforeClearHash'], 'string', file);
        assert.equal(typeof trace['boardAfterClearHash'], 'string', file);
        assert.ok(Array.isArray(trace['boardBeforeClear']), file);
        assert.ok(Array.isArray(trace['boardAfterClear']), file);
      }
    }
    assert.equal(typeof expectations['finalBoardHash'], 'string', file);
    assert.equal(typeof expectations['finalStateHashV4'], 'string', file);
  });
}
