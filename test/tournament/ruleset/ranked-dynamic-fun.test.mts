import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import pg from 'pg';
import { ControllableClock } from '../../../src/tournament/ingress/clock.mts';
import { MemoryAdmissionJournal } from '../../../src/tournament/ingress/journal.mts';
import { PostgresAdmissionJournal } from '../../../src/tournament/ingress/postgres-journal.mts';
import { MemorySeriesFenceStore, PostgresSeriesFenceStore } from '../../../src/tournament/ingress/series-fence.mts';
import { idleDeadlineFrom } from '../../../src/tournament/ingress/types.mts';
import {
  bindTrustedChallenge,
  MemoryAcceptedMoveLedger,
  MemoryAuthoritativeSnapshotStore,
  MemoryTrustedChallengeStore,
  MemoryVerifiedAuthorizationGateway,
  PostgresAcceptedMoveLedger,
  PostgresAuthoritativeSnapshotStore,
  PostgresTrustedChallengeStore,
  PostgresTrustedUnitOfWork,
  TrustedGameplayService,
} from '../../../src/tournament/adjudication/index.mts';
import { bindingInitialJson } from '../../../src/tournament/adjudication/trusted-challenge.mts';
import {
  dynamicFunStateHash,
  dynamicFunStateToJson,
  generateDynamicFunChallenge,
  parseDynamicFunState,
  replayDynamicFun,
} from '../../../src/engine/dynamic-fun/ranked.mts';
import { stateHashV3 } from '../../../src/engine/core001v3/index.mts';
import {
  rankedDynamicFunActivation,
  rulesForNewDailyManifest,
} from '../../../src/tournament/ruleset/ranked-dynamic-fun-flag.mts';
import {
  DYNAMIC_FUN_RANKED_RULES,
  LEGACY_RANKED_RULES,
  replayRanked,
  rulesOfManifestState,
} from '../../../src/tournament/ruleset/ranked-ruleset.mts';
import {
  clientSupportsRankedRules,
  manifestRulesVersion,
} from '../../../src/tournament/claims/atomic-claim-bootstrap.mts';
import { generateUtcDailyDynamicFunManifest } from '../../../src/tournament/uat/utc-daily-dynamic-fun-manifest.mts';
import { generateUtcDailyManifest } from '../../../src/tournament/uat/utc-daily-manifest.mts';
import { FIXTURE, makeAuth, T0 } from '../adjudication/helpers.mts';

const DAY = '2026-12-14';
const MANIFEST = generateUtcDailyDynamicFunManifest(DAY);

function moveCmd(key: string, offerIndex: 0 | 1 | 2, tap: [number, number], revision: number) {
  return {
    commandType: 'move' as const,
    idempotencyKey: key,
    move: { offerIndex, tap, expectedBoardRevision: revision, writerGeneration: 1 },
  };
}

function firstLegal(state: ReturnType<typeof parseDynamicFunState>, i: number) {
  const b = state.board;
  const legal: { o: 0 | 1 | 2; r: number; c: number }[] = [];
  for (let o = 0; o < 3; o++) {
    if (b.offers[o]!.kind !== 'piece') continue;
    for (let r = 0; r < b.boardSize; r++) {
      for (let c = 0; c < b.boardSize; c++) {
        if (b.cells[r]![c] !== null || b.blocked.some((x) => x.row === r && x.column === c)) continue;
        legal.push({ o: o as 0 | 1 | 2, r, c });
      }
    }
  }
  return legal[(i * 11) % legal.length]!;
}

type Stores = {
  journal: MemoryAdmissionJournal | PostgresAdmissionJournal;
  fence: MemorySeriesFenceStore | PostgresSeriesFenceStore;
  challenges: MemoryTrustedChallengeStore | PostgresTrustedChallengeStore;
  ledger: MemoryAcceptedMoveLedger | PostgresAcceptedMoveLedger;
  snapshots: MemoryAuthoritativeSnapshotStore | PostgresAuthoritativeSnapshotStore;
  uow?: PostgresTrustedUnitOfWork;
};

async function bootDynamicFun(stores: Stores, seriesKey: string, playerId: string, ordinal = 1) {
  const clock = new ControllableClock(T0);
  const authGw = new MemoryVerifiedAuthorizationGateway();
  const auth = makeAuth({ seriesKey, playerId, ordinal });
  authGw.register(auth);
  await stores.fence.put({
    seriesKey,
    boardRevision: 0,
    writerGeneration: 1,
    status: 'ACTIVE',
    idleDeadlineAt: idleDeadlineFrom(T0, 300),
    hardCutoffAt: new Date('2099-01-01T00:00:00.000Z'),
    score: 0,
    resultsPublished: false,
    lastAppliedAdmissionId: null,
    thinkingExtensionConsumed: false,
  });
  const subgame = MANIFEST.subgames[ordinal - 1]!;
  const binding = bindTrustedChallenge({
    seriesKey,
    playerId,
    subgameOrdinal: ordinal,
    challengeId: subgame.challengeId,
    generatorVersion: subgame.generatorVersion,
    contentVersion: subgame.contentVersion,
    initialStateRaw: subgame.initialState,
    assignedAt: T0,
  });
  await stores.challenges.put(binding);
  await stores.snapshots.put({
    seriesKey,
    playerId,
    subgameOrdinal: ordinal,
    challengeId: binding.challengeId,
    boardRevision: 0,
    moveCursor: 0,
    stateHash: binding.initialStateDigest,
    score: 0,
    status: 'in_progress',
    terminalReason: null,
    state: binding.initialState,
    rankedStateJson: bindingInitialJson(binding),
    ledgerAdmissionSeq: 0,
    writerGeneration: 1,
    producedByAdmissionId: null,
  });
  const service = new TrustedGameplayService({
    journal: stores.journal,
    fence: stores.fence,
    challenges: stores.challenges,
    ledger: stores.ledger,
    snapshots: stores.snapshots,
    clock,
    authorization: authGw,
    ...(stores.uow ? { postgresUow: stores.uow } : {}),
    resolveActiveOrdinal: async () => ordinal,
  });
  return {
    service,
    binding,
    hints: { seriesKeyHint: seriesKey, playerIdHint: playerId, writerGenerationHint: 1 },
  };
}

function memoryStores(): Stores {
  return {
    journal: new MemoryAdmissionJournal({ clock: new ControllableClock(T0) }),
    fence: new MemorySeriesFenceStore(),
    challenges: new MemoryTrustedChallengeStore(),
    ledger: new MemoryAcceptedMoveLedger(),
    snapshots: new MemoryAuthoritativeSnapshotStore(),
  };
}

async function playSeries(stores: Stores, seriesKey: string, playerId: string, n: number) {
  const ctx = await bootDynamicFun(stores, seriesKey, playerId);
  const hashes: string[] = [];
  let state = parseDynamicFunState(bindingInitialJson(ctx.binding), { initial: true });
  for (let i = 0; i < n && state.board.status === 'in_progress'; i++) {
    const m = firstLegal(state, i);
    const decision = await ctx.service.handleClientCommand(
      moveCmd(`${playerId}-m${i}`, m.o, [m.r, m.c], i),
      ctx.hints,
    );
    assert.equal(decision.decision, 'apply', `move ${i} must apply`);
    const snap = await stores.snapshots.get(seriesKey, playerId, 1);
    assert.ok(snap?.rankedStateJson, 'snapshot persists the full ranked envelope');
    state = parseDynamicFunState(snap!.rankedStateJson);
    assert.equal(dynamicFunStateHash(state), snap!.stateHash);
    hashes.push(snap!.stateHash);
  }
  return { ctx, hashes, state };
}

describe('PZD-64 1C flag: separate, version-pinned, staging-only, production OFF', () => {
  it('defaults OFF and denies production', () => {
    assert.equal(rankedDynamicFunActivation({}).enabled, false);
    const prod = rankedDynamicFunActivation({
      NODE_ENV: 'production',
      PZD_RUNTIME_PROFILE: 'staging',
      PZD_RANKED_DYNAMIC_FUN_RULES: DYNAMIC_FUN_RANKED_RULES,
      PZD_RANKED_DYNAMIC_FUN_FROM_UTC_DATE: DAY,
    });
    assert.deepEqual(prod, { enabled: false, reason: 'production_process_denied' });
    assert.equal(
      rankedDynamicFunActivation({
        PZD_RUNTIME_PROFILE: 'production',
        PZD_RANKED_DYNAMIC_FUN_RULES: DYNAMIC_FUN_RANKED_RULES,
        PZD_RANKED_DYNAMIC_FUN_FROM_UTC_DATE: DAY,
      }).enabled,
      false,
    );
  });
  it('requires exact rules pin and a UTC Monday cutover', () => {
    const base = { PZD_RUNTIME_PROFILE: 'staging', PZD_RANKED_DYNAMIC_FUN_FROM_UTC_DATE: DAY };
    assert.equal(rankedDynamicFunActivation({ ...base, PZD_RANKED_DYNAMIC_FUN_RULES: 'true' }).enabled, false);
    assert.equal(
      rankedDynamicFunActivation({
        ...base,
        PZD_RANKED_DYNAMIC_FUN_RULES: DYNAMIC_FUN_RANKED_RULES,
        PZD_RANKED_DYNAMIC_FUN_FROM_UTC_DATE: '2026-12-15',
      }).enabled,
      false,
    );
    const on = rankedDynamicFunActivation({ ...base, PZD_RANKED_DYNAMIC_FUN_RULES: DYNAMIC_FUN_RANKED_RULES });
    assert.equal(on.enabled, true);
    assert.equal(rulesForNewDailyManifest('2026-12-13', on), LEGACY_RANKED_RULES);
    assert.equal(rulesForNewDailyManifest(DAY, on), DYNAMIC_FUN_RANKED_RULES);
    assert.equal(rulesForNewDailyManifest(DAY, { enabled: false, reason: 'flag_off' }), LEGACY_RANKED_RULES);
  });
  it('is independent of the core-001.v4 PZD_GAMEPLAY2_ENABLED flag', () => {
    assert.equal(rankedDynamicFunActivation({ PZD_RUNTIME_PROFILE: 'staging', PZD_GAMEPLAY2_ENABLED: 'true' }).enabled, false);
  });
});

describe('PZD-64 1C shared daily Dynamic Fun manifest', () => {
  it('is deterministic per UTC day and identical for every caller', () => {
    const again = generateUtcDailyDynamicFunManifest(DAY);
    assert.equal(again.digest, MANIFEST.digest);
    assert.equal(MANIFEST.subgames.length, 6);
    assert.deepEqual(
      MANIFEST.subgames.map((s) => (s.initialState as { board: { boardSize: number } }).board.boardSize),
      [5, 5, 5, 6, 6, 7],
    );
    assert.equal(manifestRulesVersion(MANIFEST), DYNAMIC_FUN_RANKED_RULES);
    for (const s of MANIFEST.subgames) assert.equal(rulesOfManifestState(s.initialState), DYNAMIC_FUN_RANKED_RULES);
  });
  it('differs across days and protects adjacent-day same-slot boards', () => {
    const next = generateUtcDailyDynamicFunManifest('2026-12-15', [MANIFEST]);
    assert.notEqual(next.digest, MANIFEST.digest);
    for (let i = 0; i < 6; i++) {
      assert.notDeepEqual(
        (next.subgames[i]!.initialState as { board: unknown }).board,
        (MANIFEST.subgames[i]!.initialState as { board: unknown }).board,
      );
    }
  });
  it('legacy manifest generation is unchanged and never mixed with Dynamic Fun', () => {
    const legacy = generateUtcDailyManifest(DAY);
    assert.equal(manifestRulesVersion(legacy), LEGACY_RANKED_RULES);
    const mixed = { ...MANIFEST, subgames: [...MANIFEST.subgames.slice(0, 5), legacy.subgames[5]!] };
    assert.equal(manifestRulesVersion(mixed), null);
  });
  it('legacy clients are explicitly rejected for Dynamic Fun days only', () => {
    assert.equal(clientSupportsRankedRules(undefined, LEGACY_RANKED_RULES), true);
    assert.equal(clientSupportsRankedRules(undefined, DYNAMIC_FUN_RANKED_RULES), false);
    assert.equal(clientSupportsRankedRules(['core-001.v3'], DYNAMIC_FUN_RANKED_RULES), false);
    assert.equal(clientSupportsRankedRules(['core-001.v3', DYNAMIC_FUN_RANKED_RULES], DYNAMIC_FUN_RANKED_RULES), true);
  });
});

describe('PZD-64 1C trusted adjudication (memory)', () => {
  it('binds the full envelope; digest covers board + adaptive supply', () => {
    const s = MANIFEST.subgames[0]!;
    const binding = bindTrustedChallenge({
      seriesKey: 'k', playerId: 'p', subgameOrdinal: 1, challengeId: s.challengeId,
      generatorVersion: s.generatorVersion, contentVersion: s.contentVersion,
      initialStateRaw: s.initialState, assignedAt: T0,
    });
    assert.equal(binding.rulesVersion, DYNAMIC_FUN_RANKED_RULES);
    assert.equal(binding.initialStateDigest, dynamicFunStateHash(parseDynamicFunState(s.initialState, { initial: true })));
    assert.notEqual(binding.initialStateDigest, stateHashV3(binding.initialState));
    const legacy = bindTrustedChallenge({
      seriesKey: 'k', playerId: 'p', subgameOrdinal: 1, challengeId: 'c', generatorVersion: 'g',
      contentVersion: 'v', initialStateRaw: FIXTURE.initialState, assignedAt: T0,
    });
    assert.equal(legacy.rulesVersion, LEGACY_RANKED_RULES);
    assert.equal(legacy.rankedInitialJson, undefined);
    assert.equal(legacy.initialStateDigest, stateHashV3(legacy.initialState));
  });

  it('two players with the same manifest + same moves get identical states (fairness)', async () => {
    const a = await playSeries(memoryStores(), 'series-a', 'player-a', 12);
    const b = await playSeries(memoryStores(), 'series-b', 'player-b', 12);
    assert.deepEqual(a.hashes, b.hashes);
  });

  it('accepted ledger replays to the stored hash (publication-grade full replay)', async () => {
    const stores = memoryStores();
    const run = await playSeries(stores, 'series-r', 'player-r', 25);
    const ledger = await stores.ledger.list('series-r', 'player-r', 1);
    assert.ok(ledger.every((e) => e.rulesVersion === DYNAMIC_FUN_RANKED_RULES));
    const replay = replayRanked(DYNAMIC_FUN_RANKED_RULES, bindingInitialJson(run.ctx.binding), ledger.map((e) => e.move));
    assert.ok(replay.ok);
    assert.equal(replay.stateHash, run.hashes[run.hashes.length - 1]);
    for (let i = 0; i < ledger.length; i++) {
      assert.equal(ledger[i]!.stateHashAfter, run.hashes[i]);
      assert.equal(replay.steps[i]!.afterHash, ledger[i]!.stateHashAfter);
    }
    const direct = replayDynamicFun(bindingInitialJson(run.ctx.binding), ledger.map((e) => e.move));
    assert.equal(direct.stateHash, replay.stateHash);
  });

  it('duplicate idempotency key never consumes the pool twice', async () => {
    const stores = memoryStores();
    const ctx = await bootDynamicFun(stores, 'series-d', 'player-d');
    const init = parseDynamicFunState(bindingInitialJson(ctx.binding), { initial: true });
    const m = firstLegal(init, 0);
    const first = await ctx.service.handleClientCommand(moveCmd('dup', m.o, [m.r, m.c], 0), ctx.hints);
    const again = await ctx.service.handleClientCommand(moveCmd('dup', m.o, [m.r, m.c], 0), ctx.hints);
    assert.equal(first.decision, 'apply');
    assert.equal(again.decision, 'apply');
    assert.equal((await stores.ledger.list('series-d', 'player-d', 1)).length, 1);
    const snap = await stores.snapshots.get('series-d', 'player-d', 1);
    assert.equal(parseDynamicFunState(snap!.rankedStateJson).generatedCount, init.generatedCount + 1);
  });

  it('stale revision / out-of-order move is rejected without state change', async () => {
    const stores = memoryStores();
    const ctx = await bootDynamicFun(stores, 'series-o', 'player-o');
    const init = parseDynamicFunState(bindingInitialJson(ctx.binding), { initial: true });
    const m = firstLegal(init, 0);
    const r = await ctx.service.handleClientCommand(moveCmd('ooo', m.o, [m.r, m.c], 3), ctx.hints);
    assert.equal(r.decision, 'reject');
    assert.equal((await stores.ledger.list('series-o', 'player-o', 1)).length, 0);
  });

  it('illegal tap is rejected and never consumes the pool', async () => {
    const stores = memoryStores();
    const ctx = await bootDynamicFun(stores, 'series-i', 'player-i');
    const init = parseDynamicFunState(bindingInitialJson(ctx.binding), { initial: true });
    let occupied: [number, number] | null = null;
    for (let r = 0; r < init.board.boardSize && !occupied; r++) {
      for (let c = 0; c < init.board.boardSize; c++) if (init.board.cells[r]![c] !== null) { occupied = [r, c]; break; }
    }
    const r = await ctx.service.handleClientCommand(moveCmd('bad', 0, occupied!, 0), ctx.hints);
    assert.equal(r.decision, 'reject');
    const snap = await stores.snapshots.get('series-i', 'player-i', 1);
    assert.equal(snap!.stateHash, ctx.binding.initialStateDigest);
  });

  it('tampered snapshot envelope fails closed (REPLAY_MISMATCH), never adjudicates', async () => {
    const stores = memoryStores();
    const ctx = await bootDynamicFun(stores, 'series-t', 'player-t');
    const snap = (await stores.snapshots.get('series-t', 'player-t', 1))!;
    const forged = JSON.parse(JSON.stringify(snap.rankedStateJson));
    forged.supply.remainingPool.reverse();
    await stores.snapshots.put({ ...snap, rankedStateJson: forged });
    const init = parseDynamicFunState(bindingInitialJson(ctx.binding), { initial: true });
    const m = firstLegal(init, 0);
    const r = await ctx.service.handleClientCommand(moveCmd('t1', m.o, [m.r, m.c], 0), ctx.hints);
    assert.equal(r.decision, 'reject');
    if (r.decision === 'reject') assert.equal(r.reason, 'REPLAY_MISMATCH');
    assert.equal((await stores.ledger.list('series-t', 'player-t', 1)).length, 0);
  });
});

const DATABASE_URL = process.env.PZD_INGRESS_DATABASE_URL;

describe('PZD-64 1C trusted adjudication (PostgreSQL, no migration)', () => {
  it('persists envelope in existing JSONB columns; identical outcomes to memory; restart-safe', async (t) => {
    if (!DATABASE_URL) {
      if (process.env.CI === 'true') assert.fail('PZD_INGRESS_DATABASE_URL required in CI');
      t.skip('PZD_INGRESS_DATABASE_URL not set');
      return;
    }
    const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 8 });
    try {
      await pool.query(`
        DROP TABLE IF EXISTS accepted_move_ledger;
        DROP TABLE IF EXISTS authoritative_game_snapshot;
        DROP TABLE IF EXISTS trusted_challenge_binding;
        DROP TABLE IF EXISTS command_admission_journal;
        DROP TABLE IF EXISTS series_fence_state;
      `);
      const clock = new ControllableClock(T0);
      const journal = new PostgresAdmissionJournal(pool, clock);
      const fence = new PostgresSeriesFenceStore(pool);
      const uow = new PostgresTrustedUnitOfWork(pool);
      await journal.migrate();
      await fence.migrate();
      await uow.migrate();
      const stores: Stores = {
        journal,
        fence,
        challenges: new PostgresTrustedChallengeStore(pool),
        ledger: new PostgresAcceptedMoveLedger(pool),
        snapshots: new PostgresAuthoritativeSnapshotStore(pool),
        uow,
      };
      const pgRun = await playSeries(stores, 'pg-dfd-1', 'player-pg', 25);
      const memRun = await playSeries(memoryStores(), 'mem-dfd-1', 'player-mem', 25);
      assert.deepEqual(pgRun.hashes, memRun.hashes);
      const rows = await pool.query(
        `SELECT rules_version FROM accepted_move_ledger WHERE series_key='pg-dfd-1'`,
      );
      assert.ok(rows.rows.length > 0);
      assert.ok(rows.rows.every((r) => r.rules_version === DYNAMIC_FUN_RANKED_RULES));
      const binding = await pool.query(
        `SELECT rules_version, initial_state_json FROM trusted_challenge_binding WHERE series_key='pg-dfd-1'`,
      );
      assert.equal(binding.rows[0].rules_version, DYNAMIC_FUN_RANKED_RULES);
      assert.equal(binding.rows[0].initial_state_json.contract, DYNAMIC_FUN_RANKED_RULES);
      // "Restart": fresh store instances read back the same authoritative state.
      const reread = await new PostgresAuthoritativeSnapshotStore(pool).get('pg-dfd-1', 'player-pg', 1);
      assert.equal(dynamicFunStateHash(parseDynamicFunState(reread!.rankedStateJson)), reread!.stateHash);
      assert.deepEqual(
        dynamicFunStateToJson(parseDynamicFunState(reread!.rankedStateJson)),
        dynamicFunStateToJson(pgRun.state),
      );
      const challenge = await new PostgresTrustedChallengeStore(pool).get('pg-dfd-1', 'player-pg', 1);
      assert.equal(challenge!.rulesVersion, DYNAMIC_FUN_RANKED_RULES);
      assert.ok(challenge!.rankedInitialJson);
    } finally {
      await pool.end();
    }
  });

  it('first-move generation is independent of the challenge digest-only legacy path', () => {
    const g = generateDynamicFunChallenge('easy', 1);
    assert.ok(!('error' in g));
  });
});
