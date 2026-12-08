import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import {
  enrichLeaderboardRows,
  handlePublicProfileCall,
  readOwnPublicSettings,
  readPublicPlayer,
  resetPublicProfileSchemaProbes,
} from '../../../src/tournament/profile/player-public-profile.mts';
import {
  privateProgressionProjection,
  publicProgressionProjection,
  readPlayerProgression,
  resetProgressionSchemaProbe,
} from '../../../src/tournament/progression/progression-awards.mts';

const PUBLIC_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PLAYER = 'player-1';
const VIEWER = 'viewer-1';

function restoreEnv(key: string, previous: string | undefined): void {
  if (previous === undefined) delete process.env[key];
  else process.env[key] = previous;
}

function missingRelation(table = 'player_progression'): Error {
  const error = new Error(`relation "${table}" does not exist`) as Error & {
    code: string;
  };
  error.code = '42P01';
  return error;
}

type QueryLog = { sql: string; params: unknown };

function createProfilePool(options: {
  progressionMode: 'present-empty' | 'missing-schema' | 'db-error' | 'flag-irrelevant';
  consented?: boolean;
}): { pool: { query: (sql: string, params?: unknown) => Promise<{ rows: unknown[] }> }; log: QueryLog[] } {
  const log: QueryLog[] = [];
  const terms = options.consented === false ? null : 'visibility-terms-v1';
  const profileRow = {
    player_id: PLAYER,
    public_id: PUBLIC_ID,
    nickname: 'Ada',
    nickname_key: 'ada',
    nickname_changed_at: null,
    nickname_change_count: 0,
    avatar_kind: 'bundled',
    avatar_key: 'avatar_01',
    avatar_revision: 0,
    profile_revision: 1,
    moderation_status: 'clear',
    terms_version: terms,
    provider_photo_url: null,
  };

  const pool = {
    async query(sql: string, params?: unknown) {
      log.push({ sql, params });
      const text = sql.replace(/\s+/g, ' ');

      if (text.includes('to_regclass')) {
        return { rows: [{ ready: true }] };
      }
      if (text.includes('information_schema.columns') && text.includes('provider_photo_url')) {
        return { rows: [{ ok: true }] };
      }
      if (text.includes('FROM player_public_profile') && text.includes('WHERE player_id')) {
        return { rows: [profileRow] };
      }
      if (text.includes('FROM player_public_profile') && text.includes('WHERE public_id')) {
        return { rows: [profileRow] };
      }
      if (text.includes('FROM player_badge_showcase')) {
        return { rows: [] };
      }
      if (text.includes('FROM player_personal_best') || text.includes('personal_best')) {
        return { rows: [] };
      }
      if (text.includes('FROM player_block')) {
        return { rows: [] };
      }
      if (text.includes('EXISTS') && text.includes('player_block')) {
        return { rows: [{ blocked: false }] };
      }
      if (text.includes('SELECT 1 FROM player_progression LIMIT 0')) {
        if (options.progressionMode === 'missing-schema') throw missingRelation();
        if (options.progressionMode === 'db-error') {
          const err = new Error('connection reset') as Error & { code: string };
          err.code = '57P01';
          throw err;
        }
        return { rows: [] };
      }
      if (text.includes('FROM player_progression') && text.includes('WHERE player_id')) {
        if (options.progressionMode === 'missing-schema') throw missingRelation();
        if (options.progressionMode === 'db-error') {
          const err = new Error('disk full') as Error & { code: string };
          err.code = '53100';
          throw err;
        }
        return { rows: [] }; // successful no-row
      }
      if (text.includes('INSERT INTO player_progression') || text.includes('UPDATE player_progression')) {
        throw new Error('GET must not write player_progression');
      }
      if (text.includes('INSERT INTO') || text.includes('UPDATE ') || text.includes('DELETE FROM')) {
        // allow ensureProfile uniqueness paths only if unexpectedly hit
        if (text.includes('player_public_profile')) {
          return { rows: [profileRow] };
        }
        throw new Error(`unexpected mutating SQL: ${text.slice(0, 120)}`);
      }
      return { rows: [] };
    },
  };
  return { pool, log };
}

describe('PZD-63 progression read paths', () => {
  it('shared initial fixture matches private/public projection objects', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = await readFile(join(here, 'fixtures/progression_initial_no_row.v1.json'), 'utf8');
    const fixture = JSON.parse(raw) as {
      privateProgression: ReturnType<typeof privateProgressionProjection>;
      publicProgression: ReturnType<typeof publicProgressionProjection>;
    };
    assert.deepEqual(privateProgressionProjection(null), fixture.privateProgression);
    assert.deepEqual(publicProgressionProjection(0), fixture.publicProgression);
  });

  it('readPlayerProgression returns null on successful no-row and throws on schema/DB errors', async () => {
    resetProgressionSchemaProbe();
    const empty = {
      async query() {
        return { rows: [] };
      },
    };
    assert.equal(await readPlayerProgression(empty as never, PLAYER), null);

    resetProgressionSchemaProbe();
    await assert.rejects(
      () =>
        readPlayerProgression(
          {
            async query() {
              throw missingRelation();
            },
          } as never,
          PLAYER,
        ),
      (error: { code?: string }) => error.code === '42P01',
    );

    resetProgressionSchemaProbe();
    await assert.rejects(
      () =>
        readPlayerProgression(
          {
            async query() {
              const err = new Error('boom') as Error & { code: string };
              err.code = 'XX000';
              throw err;
            },
          } as never,
          PLAYER,
        ),
      (error: { code?: string }) => error.code === 'XX000',
    );
  });

  it('own GET projects revision=0 on no-row and never writes progression', async () => {
    const previousFlag = process.env.PZD_PLAYER_PROGRESSION_ENABLED;
    const previousProfile = process.env.PZD_PUBLIC_PROFILE_ENABLED;
    const previousTerms = process.env.PZD_VISIBILITY_TERMS_VERSION;
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
    process.env.PZD_VISIBILITY_TERMS_VERSION = 'visibility-terms-v1';
    resetProgressionSchemaProbe();
    resetPublicProfileSchemaProbes();
    const { pool, log } = createProfilePool({ progressionMode: 'present-empty' });
    try {
      const body = await readOwnPublicSettings(pool as never, PLAYER, true, 1_700_000_000_000);
      assert.deepEqual(body.progression, {
        level: 1,
        frameTier: 'neutral',
        totalXP: 0,
        xpIntoLevel: 0,
        xpRequiredForNextLevel: 100,
        ruleVersion: 'progression-001.v1',
        revision: 0,
      });
      assert.equal(
        log.some((entry) => /INSERT INTO player_progression|UPDATE player_progression/i.test(entry.sql)),
        false,
      );
    } finally {
      restoreEnv('PZD_PLAYER_PROGRESSION_ENABLED', previousFlag);
      restoreEnv('PZD_PUBLIC_PROFILE_ENABLED', previousProfile);
      restoreEnv('PZD_VISIBILITY_TERMS_VERSION', previousTerms);
      resetProgressionSchemaProbe();
    }
  });

  it('flag OFF and missing schema omit progression; DB failure surfaces', async () => {
    const previousFlag = process.env.PZD_PLAYER_PROGRESSION_ENABLED;
    const previousProfile = process.env.PZD_PUBLIC_PROFILE_ENABLED;
    const previousTerms = process.env.PZD_VISIBILITY_TERMS_VERSION;
    process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
    process.env.PZD_VISIBILITY_TERMS_VERSION = 'visibility-terms-v1';
    try {
      process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'false';
      resetProgressionSchemaProbe();
      resetPublicProfileSchemaProbes();
      const off = createProfilePool({ progressionMode: 'flag-irrelevant' });
      const offBody = await readOwnPublicSettings(off.pool as never, PLAYER, true, 1);
      assert.equal('progression' in offBody, false);

      process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
      resetProgressionSchemaProbe();
      resetPublicProfileSchemaProbes();
      const missing = createProfilePool({ progressionMode: 'missing-schema' });
      const missingBody = await readOwnPublicSettings(missing.pool as never, PLAYER, true, 1);
      assert.equal('progression' in missingBody, false);

      resetProgressionSchemaProbe();
      resetPublicProfileSchemaProbes();
      const failing = createProfilePool({ progressionMode: 'db-error' });
      await assert.rejects(
        () => readOwnPublicSettings(failing.pool as never, PLAYER, true, 1),
        (error: { code?: string }) => error.code === '57P01',
      );
    } finally {
      restoreEnv('PZD_PLAYER_PROGRESSION_ENABLED', previousFlag);
      restoreEnv('PZD_PUBLIC_PROFILE_ENABLED', previousProfile);
      restoreEnv('PZD_VISIBILITY_TERMS_VERSION', previousTerms);
      resetProgressionSchemaProbe();
    }
  });

  it('guest cannot GET own settings; public consent gates progression', async () => {
    const previousFlag = process.env.PZD_PLAYER_PROGRESSION_ENABLED;
    const previousProfile = process.env.PZD_PUBLIC_PROFILE_ENABLED;
    const previousTerms = process.env.PZD_VISIBILITY_TERMS_VERSION;
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
    process.env.PZD_VISIBILITY_TERMS_VERSION = 'visibility-terms-v1';
    try {
      const guest = await handlePublicProfileCall({
        pool: { async query() { throw new Error('guest must not query'); } } as never,
        playerId: 'guest',
        verified: false,
        method: 'GET',
        path: '/v1/profile/me/public-settings',
        body: null,
      });
      assert.equal(guest.status, 403);
      assert.deepEqual(guest.body, { error: 'RANKED_AUTH_REQUIRED' });

      resetProgressionSchemaProbe();
      resetPublicProfileSchemaProbes();
      const consented = createProfilePool({ progressionMode: 'present-empty', consented: true });
      const publicOk = await readPublicPlayer(consented.pool as never, VIEWER, PUBLIC_ID, true);
      assert.deepEqual(publicOk.progression, { level: 1, frameTier: 'neutral' });

      resetProgressionSchemaProbe();
      resetPublicProfileSchemaProbes();
      const unconsented = createProfilePool({ progressionMode: 'present-empty', consented: false });
      const publicHidden = await readPublicPlayer(unconsented.pool as never, VIEWER, PUBLIC_ID, true);
      assert.equal('progression' in publicHidden, false);
    } finally {
      restoreEnv('PZD_PLAYER_PROGRESSION_ENABLED', previousFlag);
      restoreEnv('PZD_PUBLIC_PROFILE_ENABLED', previousProfile);
      restoreEnv('PZD_VISIBILITY_TERMS_VERSION', previousTerms);
      resetProgressionSchemaProbe();
    }
  });

  it('leaderboard attaches Level 1 on successful no-row for consented rows', async () => {
    const previousFlag = process.env.PZD_PLAYER_PROGRESSION_ENABLED;
    const previousProfile = process.env.PZD_PUBLIC_PROFILE_ENABLED;
    const previousTerms = process.env.PZD_VISIBILITY_TERMS_VERSION;
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
    process.env.PZD_VISIBILITY_TERMS_VERSION = 'visibility-terms-v1';
    resetProgressionSchemaProbe();
    resetPublicProfileSchemaProbes();
    const { pool, log } = createProfilePool({ progressionMode: 'present-empty', consented: true });
    try {
      const rows = await enrichLeaderboardRows(
        pool as never,
        VIEWER,
        [
          {
            playerId: PLAYER,
            score: 10,
            rank: 1,
            displayPosition: 1,
            onTimeAwarded: true,
            self: false,
          },
        ],
        true,
      );
      assert.equal(rows[0]?.level, 1);
      assert.equal(rows[0]?.frameTier, 'neutral');
      assert.equal(rows[0]?.score, 10);
      assert.equal(
        log.some((entry) => /INSERT INTO player_progression|UPDATE player_progression/i.test(entry.sql)),
        false,
      );
    } finally {
      restoreEnv('PZD_PLAYER_PROGRESSION_ENABLED', previousFlag);
      restoreEnv('PZD_PUBLIC_PROFILE_ENABLED', previousProfile);
      restoreEnv('PZD_VISIBILITY_TERMS_VERSION', previousTerms);
      resetProgressionSchemaProbe();
    }
  });
});
