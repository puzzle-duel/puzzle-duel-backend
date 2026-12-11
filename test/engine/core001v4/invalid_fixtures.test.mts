import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  parseV4GameState,
  V4ValidationFailure,
} from '../../../src/engine/core001v4/index.mts';

const here = dirname(fileURLToPath(import.meta.url));
const invalidDir =
  process.env['PZD_V4_INVALID'] ??
  join(here, '../../../docs/contracts/gameplay/v4/invalid');

test('adversarial/invalid fixtures fail closed', () => {
  assert.ok(existsSync(invalidDir), `missing ${invalidDir}`);
  const files = readdirSync(invalidDir).filter((f) => f.endsWith('.json')).sort();
  assert.ok(files.length >= 5, `expected invalid corpus, got ${files.length}`);
  for (const file of files) {
    const raw = JSON.parse(readFileSync(join(invalidDir, file), 'utf8')) as {
      initialState: unknown;
      expectations?: { codes?: string[] };
    };
    let threw: unknown;
    try {
      parseV4GameState(raw.initialState, { initial: true });
    } catch (error) {
      threw = error;
    }
    assert.ok(threw instanceof V4ValidationFailure, `${file} must fail closed`);
    const expected = raw.expectations?.codes ?? [];
    for (const code of expected) {
      assert.ok(
        threw.codes.includes(code as never),
        `${file} missing code ${code}; got ${threw.codes.join(',')}`,
      );
    }
  }
});
