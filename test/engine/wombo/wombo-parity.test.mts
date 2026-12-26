import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  generateWomboChallenge,
  womboOfferStream,
} from '../../../src/engine/wombo/wombo-engine.mts';

const fixturePath =
  process.env.WOMBO_PARITY_FIXTURE ??
  new URL('./seed-42.json', import.meta.url);

test('Dart seed 42 board matches the TypeScript generator', () => {
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    seed: number;
    blocked: { row: number; column: number }[];
    offers: { shape: string; direction: string }[];
    offerStream: { shape: string; direction: string }[];
    cells: ({ shape: string; direction: string } | null)[][];
  };
  const state = generateWomboChallenge(fixture.seed);
  assert.deepEqual(state.blocked, fixture.blocked);
  assert.deepEqual(
    state.offers.map((offer) =>
      offer.kind === 'piece' ? { shape: offer.shape, direction: offer.direction } : null,
    ),
    fixture.offers,
  );
  assert.deepEqual(womboOfferStream(fixture.seed, 6), fixture.offerStream);
  assert.deepEqual(state.cells, fixture.cells);
});
