import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';

import {
  WOMBO_PROFILES,
  applyWomboPlayMove,
  generateWomboChallenge,
  profileById,
  womboOfferStream,
  type WomboWave,
} from '../../../src/engine/wombo/wombo-engine.mts';
import { pieceOrNull } from '../../../src/engine/core001v3/types.mts';

const fixturePath =
  process.env.WOMBO_PROFILE_PARITY_FIXTURE ??
  new URL('./profile-parity.json.gz', import.meta.url);

type PieceWire = { shape: string; direction: string } | null;

test('Dart and TypeScript match for 100 seeds on every Wombo profile', () => {
  const fixture = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString('utf8')) as {
    seeds: number;
    profiles: {
      profile: string;
      seeds: {
        seed: number;
        ok: boolean;
        reason?: string;
        blocked?: { row: number; column: number }[];
        cells?: PieceWire[][];
        offers?: { shape: string; direction: string }[];
        offerStream?: { shape: string; direction: string }[];
        moves?: { offerIndex: 0 | 1 | 2; tap: { row: number; column: number } }[];
        replay?: {
          waveCount: number;
          scoreDelta: number;
          bonusMovesAwarded: number;
          waves: {
            waveIndex: number;
            clearedCells: { row: number; column: number }[];
            movedPieces: {
              from: { row: number; column: number };
              to: { row: number; column: number };
              shape: string;
              direction: string;
            }[];
            groups: { groupId: string; groupSize: number; shape: string }[];
          }[];
        }[];
        finalScore?: number;
        bonusMovesGranted?: number;
      }[];
    }[];
  };

  assert.equal(fixture.seeds >= 100, true);
  assert.deepEqual(
    fixture.profiles.map((entry) => entry.profile).sort(),
    WOMBO_PROFILES.map((profile) => profile.id).sort(),
  );
  for (const profileFixture of fixture.profiles) {
    const profile = profileById(profileFixture.profile);
    assert.notEqual(profile, null, profileFixture.profile);
    assert.equal(profileFixture.seeds.length, fixture.seeds);
    assert.equal(new Set(profileFixture.seeds.map((row) => row.seed)).size, fixture.seeds);
    for (const row of profileFixture.seeds) {
      if (!row.ok) {
        assert.throws(() => generateWomboChallenge(row.seed, profile!));
        continue;
      }
      const state = generateWomboChallenge(row.seed, profile!);
      assert.deepEqual(state.blocked, row.blocked);
      assert.deepEqual(state.cells, row.cells);
      assert.deepEqual(
        state.offers.map((offer) => {
          const piece = pieceOrNull(offer);
          return piece == null ? null : { shape: piece.shape, direction: piece.direction };
        }),
        row.offers,
      );
      assert.deepEqual(womboOfferStream(row.seed, 12), row.offerStream);

      let live = state;
      for (let i = 0; i < (row.moves?.length ?? 0); i++) {
        const applied = applyWomboPlayMove(live, row.moves![i]!);
        assert.equal(applied.ok, true);
        if (!applied.ok) break;
        const expected = row.replay![i]!;
        assert.equal(applied.waveCount, expected.waveCount);
        assert.equal(applied.scoreDelta, expected.scoreDelta);
        assert.equal(applied.bonusMovesAwarded, expected.bonusMovesAwarded);
        assert.equal(applied.waves.length, expected.waves.length);
        for (let w = 0; w < applied.waves.length; w++) {
          const wave: WomboWave = applied.waves[w]!;
          const want = expected.waves[w]!;
          assert.equal(wave.waveIndex, want.waveIndex);
          assert.deepEqual(wave.clearedCells, want.clearedCells);
          assert.deepEqual(
            wave.movedPieces.map((piece) => ({
              from: piece.from,
              to: piece.to,
              shape: piece.shape,
              direction: piece.direction,
            })),
            want.movedPieces,
          );
          assert.deepEqual(
            wave.matchedGroups.map((group) => ({
              groupId: group.groupId,
              groupSize: group.groupSize,
              shape: group.shape,
            })),
            want.groups,
          );
        }
        live = applied.state;
      }
      assert.equal(live.score, row.finalScore);
      assert.equal(live.bonusMovesGranted, row.bonusMovesGranted);
    }
  }
});
