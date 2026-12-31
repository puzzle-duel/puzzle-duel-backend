import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createWomboReplayHandler } from '../../../src/wombo/wombo-replay.mts';
import { resetProgressionSchemaProbe } from '../../../src/tournament/progression/progression-awards.mts';
import { applyProgressionSchema, createDisposableProgressionDatabase, destroyDisposableProgressionDatabase } from './progression-pg-isolation.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
if (!databaseUrl && (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true')) {
  throw new Error('PZD_TEST_DATABASE_URL must be configured in CI');
}

for (const epoch of [3, 4, 5] as const) test(`Wombo v${epoch} durable completion + XP exactly once under concurrent retries`, { skip: !databaseUrl }, async () => {
  const { admin, pool, dbName } = await createDisposableProgressionDatabase(databaseUrl!, 'pzd_wombo_completion_test');
  const previousFlag = process.env.PZD_PLAYER_PROGRESSION_ENABLED;
  try {
    await applyProgressionSchema(pool, dbName);
    const sql = readFileSync(new URL('../../../migrations/staging/0019_wombo_completion.sql', import.meta.url), 'utf8')
      .replace("current_database() <> 'pzd_staging'", "current_database() <> '" + dbName + "'")
      .replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
    await pool.query(sql);
    if (epoch >= 4) {
      const finalFence = readFileSync(new URL('../../../migrations/staging/0020_wombo_final_replay_fence.sql', import.meta.url), 'utf8')
        .replace("current_database() <> 'pzd_staging'", "current_database() <> '" + dbName + "'");
      await pool.query(finalFence);
    }
    if (epoch === 5) {
      const extendedFence = readFileSync(new URL('../../../migrations/staging/0021_wombo_extended_replay_fence.sql', import.meta.url), 'utf8')
        .replace("current_database() <> 'pzd_staging'", "current_database() <> '" + dbName + "'");
      await pool.query(extendedFence);
    }
    resetProgressionSchemaProbe();
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    const fixture = JSON.parse(readFileSync(new URL(epoch >= 4 ? '../../engine/wombo/pzd79-final-wombo-celestial.json' : '../../engine/wombo/pzd79-wombo-celestial.json', import.meta.url), 'utf8')).cases[0];
    const proof = {
      completionId: 'wombo-pg-golden-7', seed: fixture.seed, profileId: fixture.profile,
      rulesetId: `core-001.wombo.v${epoch}`, rulesetVersion: epoch, generatorId: `gen-001.wombo.v${Math.min(epoch, 4)}`,
      moves: [...fixture.moves.map((entry: { move: unknown }) => entry.move),
        ...(epoch === 5 ? [{ offerIndex: 0, tap: [0, 3] }, { offerIndex: 0, tap: [1, 7] }] : [])],
      claimedScore: epoch === 5 ? 30580 : fixture.finalScore, claimedBonusMoves: epoch === 5 ? 8 : fixture.totalBonus,
    };
    const handle = createWomboReplayHandler({ pool });
    async function send(body: typeof proof, playerId = 'player-wombo-a') {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST' }) as unknown as IncomingMessage;
      let status = 0;
      let output: Record<string, unknown> = {};
      const res = {
        writeHead(code: number) { status = code; },
        end(data: string) { output = JSON.parse(data); },
      } as unknown as ServerResponse;
      await handle(req, res, playerId);
      return { status, output };
    }
    const [a, b] = await Promise.all([send(proof), send(proof)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.deepEqual(a.output.progressionAward, b.output.progressionAward);
    assert.deepEqual(a.output.progressionAward, {
      granted: true, sourceType: 'wombo_completion', sourceId: proof.completionId,
      ruleVersion: 'progression-001.v1', xpDelta: 20, previousLevel: 1,
      awardedLevel: 1, levelsGained: 0, awardedTotalXP: 20, revision: 1, frameTier: 'neutral',
    });
    assert.equal((await send({ ...proof, completionId: 'wombo-pg-renamed-7' })).status, 409);
    assert.equal((await send(proof, 'player-wombo-b')).status, 409);
    assert.equal((await send({ ...proof, claimedScore: proof.claimedScore + 1 })).status, 409);
    const rows = await pool.query('SELECT xp, revision FROM player_progression WHERE player_id = $1', ['player-wombo-a']);
    assert.equal(Number(rows.rows[0]?.xp), 20);
    assert.equal(Number(rows.rows[0]?.revision), 1);
    assert.equal(Number((await pool.query('SELECT count(*) AS n FROM player_progression_award')).rows[0]?.n), 1);
  } finally {
    if (previousFlag === undefined) delete process.env.PZD_PLAYER_PROGRESSION_ENABLED;
    else process.env.PZD_PLAYER_PROGRESSION_ENABLED = previousFlag;
    resetProgressionSchemaProbe();
    await destroyDisposableProgressionDatabase(admin, pool, dbName);
  }
});
