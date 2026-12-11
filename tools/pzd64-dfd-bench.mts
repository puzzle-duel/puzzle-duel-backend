/**
 * PZD-64 1C benchmark: ranked Dynamic Fun vs legacy core-001.v3.
 * Engine CPU (generation, per-move snapshot path, publication full replay),
 * persisted size amplification and PostgreSQL end-to-end move latency.
 *
 * Uses ONLY a disposable database `pzd_dfd_bench` (created and dropped here).
 * Usage: PZD_INGRESS_DATABASE_URL=postgresql://.../pzd_ingress node --experimental-strip-types tools/pzd64-dfd-bench.mts
 */
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { applyMove, parseGameState, stateHashV3, stateToJson, type GameState } from '../src/engine/core001v3/index.mts';
import { canonicalJsonV3 } from '../src/engine/core001v3/canonical.mts';
import {
  dynamicFunStateHash,
  dynamicFunStateToJson,
  generateDynamicFunChallenge,
  parseDynamicFunState,
  type DynamicFunDifficulty,
} from '../src/engine/dynamic-fun/ranked.mts';
import {
  bindTrustedChallenge,
  MemoryVerifiedAuthorizationGateway,
  PostgresAcceptedMoveLedger,
  PostgresAuthoritativeSnapshotStore,
  PostgresTrustedChallengeStore,
  PostgresTrustedUnitOfWork,
  TrustedGameplayService,
} from '../src/tournament/adjudication/index.mts';
import { bindingInitialJson } from '../src/tournament/adjudication/trusted-challenge.mts';
import { ControllableClock } from '../src/tournament/ingress/clock.mts';
import { PostgresAdmissionJournal } from '../src/tournament/ingress/postgres-journal.mts';
import { PostgresSeriesFenceStore } from '../src/tournament/ingress/series-fence.mts';
import { idleDeadlineFrom } from '../src/tournament/ingress/types.mts';
import {
  applyRankedMove,
  parseRankedInitial,
  replayRanked,
  rulesOfManifestState,
  type RankedRuntime,
} from '../src/tournament/ruleset/ranked-ruleset.mts';
import type { Move } from '../src/engine/core001v3/index.mts';
import { generateUtcDailyDynamicFunManifest } from '../src/tournament/uat/utc-daily-dynamic-fun-manifest.mts';
import { generateUtcDailyManifest } from '../src/tournament/uat/utc-daily-manifest.mts';

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const stats = (xs: number[]) => ({
  n: xs.length,
  p50: +pct(xs, 50).toFixed(3),
  p95: +pct(xs, 95).toFixed(3),
  p99: +pct(xs, 99).toFixed(3),
  max: +Math.max(...xs).toFixed(3),
});

function legalMoves(b: GameState): Move[] {
  const out: Move[] = [];
  for (let o = 0; o < 3; o++) {
    if (b.offers[o]!.kind !== 'piece') continue;
    for (let r = 0; r < b.boardSize; r++) {
      for (let c = 0; c < b.boardSize; c++) {
        if (b.cells[r]![c] !== null || b.blocked.some((x) => x.row === r && x.column === c)) continue;
        out.push({ offerIndex: o as 0 | 1 | 2, tap: { row: r, column: c } });
      }
    }
  }
  return out;
}

function playMoves(initialRaw: unknown, salt: number): Move[] {
  let s: RankedRuntime = parseRankedInitial(rulesOfManifestState(initialRaw), initialRaw);
  const moves: Move[] = [];
  let i = 0;
  while (s.board.status === 'in_progress') {
    const legal = legalMoves(s.board);
    const m = legal[(i * 7 + salt) % legal.length]!;
    const r = applyRankedMove(s, m);
    if (r.kind !== 'applied') throw new Error('bench move must apply');
    moves.push(m);
    s = r.next;
    i++;
  }
  return moves;
}

function engineBench() {
  const gen: Record<string, ReturnType<typeof stats>> = {};
  for (const d of ['easy', 'medium', 'hard'] as DynamicFunDifficulty[]) {
    const xs: number[] = [];
    for (let i = 0; i < 150; i++) {
      const t0 = performance.now();
      const g = generateDynamicFunChallenge(d, (i * 2654435761) >>> 0);
      xs.push(performance.now() - t0);
      if ('error' in g) throw new Error('generation failed');
    }
    gen[d] = stats(xs);
  }
  // Per-move snapshot fast path (what the server does per accepted move):
  // parse stored envelope + apply + hash + serialize.
  const perMove: Record<string, ReturnType<typeof stats>> = { legacy: stats([0]), dynamicFun: stats([0]) };
  const replay: Record<string, ReturnType<typeof stats>> = {};
  const size: Record<string, unknown> = {};
  for (const [label, manifest] of [
    ['legacy', generateUtcDailyManifest('2026-12-14')],
    ['dynamicFun', generateUtcDailyDynamicFunManifest('2026-12-14')],
  ] as const) {
    const xs: number[] = [];
    const rs: number[] = [];
    let stateBytes = 0;
    let stateRows = 0;
    let initialBytes = 0;
    let seriesMoves = 0;
    for (let rep = 0; rep < 10; rep++) {
      const series: { initial: unknown; moves: Move[] }[] = manifest.subgames.map((sg, k) => ({
        initial: sg.initialState,
        moves: playMoves(sg.initialState, rep * 6 + k),
      }));
      const t0 = performance.now();
      for (const g of series) {
        const rules = rulesOfManifestState(g.initial);
        const out = replayRanked(rules, g.initial, g.moves);
        if (!out.ok) throw new Error('replay failed');
      }
      rs.push(performance.now() - t0);
      for (const g of series) {
        const rules = rulesOfManifestState(g.initial);
        initialBytes += Buffer.byteLength(JSON.stringify(g.initial));
        let stored: unknown = label === 'legacy'
          ? stateToJson(parseGameState(g.initial))
          : dynamicFunStateToJson(parseDynamicFunState(g.initial, { initial: true }));
        for (const m of g.moves) {
          seriesMoves++;
          const t1 = performance.now();
          if (label === 'legacy') {
            const s = parseGameState(stored);
            const r = applyMove(s, m);
            if (r.kind !== 'applied') throw new Error('apply failed');
            stateHashV3(r.finalState);
            stored = stateToJson(r.finalState);
          } else {
            const st = parseDynamicFunState(stored);
            const r = applyRankedMove({ rulesVersion: rules, board: st.board, dynamicFun: st }, m);
            if (r.kind !== 'applied') throw new Error('apply failed');
            dynamicFunStateHash(r.next.dynamicFun!);
            stored = dynamicFunStateToJson(r.next.dynamicFun!);
          }
          xs.push(performance.now() - t1);
          stateBytes += Buffer.byteLength(canonicalJsonV3(stored as never));
          stateRows++;
        }
      }
    }
    perMove[label] = stats(xs);
    replay[label] = stats(rs);
    size[label] = {
      avgMovesPerSeries: seriesMoves / 10,
      avgStateJsonBytes: Math.round(stateBytes / stateRows),
      avgInitialJsonBytes: Math.round(initialBytes / 60),
    };
  }
  return { generationMs: gen, perMoveServerPathMs: perMove, publicationFullReplayPerSeriesMs: replay, persistedSize: size };
}

async function pgBench(source: string) {
  const url = new URL(source);
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  url.pathname = '/pzd_dfd_bench';
  const a = new pg.Client({ connectionString: adminUrl.toString() });
  await a.connect();
  await a.query('DROP DATABASE IF EXISTS pzd_dfd_bench');
  await a.query('CREATE DATABASE pzd_dfd_bench');
  await a.end();
  const pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
  const out: Record<string, unknown> = {};
  try {
    const clock = new ControllableClock(new Date('2026-12-14T12:00:00.000Z'));
    const journal = new PostgresAdmissionJournal(pool, clock);
    const fence = new PostgresSeriesFenceStore(pool);
    const uow = new PostgresTrustedUnitOfWork(pool);
    await journal.migrate();
    await fence.migrate();
    await uow.migrate();
    const challenges = new PostgresTrustedChallengeStore(pool);
    const ledger = new PostgresAcceptedMoveLedger(pool);
    const snapshots = new PostgresAuthoritativeSnapshotStore(pool);
    for (const [label, manifest] of [
      ['legacy', generateUtcDailyManifest('2026-12-14')],
      ['dynamicFun', generateUtcDailyDynamicFunManifest('2026-12-14')],
    ] as const) {
      const lat: number[] = [];
      for (let rep = 0; rep < 8; rep++) {
        for (let ord = 1; ord <= 6; ord++) {
          const seriesKey = `bench-${label}-${rep}-${ord}`;
          const playerId = `bench-player-${label}-${rep}-${ord}`;
          const sg = manifest.subgames[ord - 1]!;
          const auth = new MemoryVerifiedAuthorizationGateway();
          auth.register({
            principal: { playerId },
            session: { sessionId: `s-${seriesKey}`, deviceId: 'bench-device', writerGeneration: 1 },
            series: { seriesKey, ownerPlayerId: playerId, activeSubgameOrdinal: ord, status: 'ACTIVE' },
            authorizedAt: clock.now(),
            authProofId: `proof-${seriesKey}`,
          });
          await fence.put({
            seriesKey, boardRevision: 0, writerGeneration: 1, status: 'ACTIVE',
            idleDeadlineAt: idleDeadlineFrom(clock.now(), 3600), hardCutoffAt: new Date('2099-01-01T00:00:00.000Z'),
            score: 0, resultsPublished: false, lastAppliedAdmissionId: null, thinkingExtensionConsumed: false,
          });
          const binding = bindTrustedChallenge({
            seriesKey, playerId, subgameOrdinal: ord, challengeId: sg.challengeId,
            generatorVersion: sg.generatorVersion, contentVersion: sg.contentVersion,
            initialStateRaw: sg.initialState, assignedAt: clock.now(),
          });
          await challenges.put(binding);
          await snapshots.put({
            seriesKey, playerId, subgameOrdinal: ord, challengeId: binding.challengeId, boardRevision: 0,
            moveCursor: 0, stateHash: binding.initialStateDigest, score: 0, status: 'in_progress',
            terminalReason: null, state: binding.initialState,
            ...(binding.rankedInitialJson ? { rankedStateJson: bindingInitialJson(binding) } : {}),
            ledgerAdmissionSeq: 0, writerGeneration: 1, producedByAdmissionId: null,
          });
          const service = new TrustedGameplayService({
            journal, fence, challenges, ledger, snapshots, clock, authorization: auth,
            postgresUow: uow, resolveActiveOrdinal: async () => ord,
          });
          const moves = playMoves(sg.initialState, rep * 6 + ord);
          for (let i = 0; i < moves.length; i++) {
            const m = moves[i]!;
            const t0 = performance.now();
            const d = await service.handleClientCommand({
              commandType: 'move', idempotencyKey: `${seriesKey}-${i}`,
              move: { offerIndex: m.offerIndex, tap: [m.tap.row, m.tap.column], expectedBoardRevision: i, writerGeneration: 1 },
            }, { seriesKeyHint: seriesKey, playerIdHint: playerId, writerGenerationHint: 1 });
            lat.push(performance.now() - t0);
            if (d.decision !== 'apply') throw new Error(`bench move rejected: ${JSON.stringify(d)}`);
          }
        }
      }
      const sizes = await pool.query(
        `SELECT avg(pg_column_size(state_json))::int AS snap, count(*)::int AS rows
           FROM authoritative_game_snapshot WHERE series_key LIKE $1`,
        [`bench-${label}-%`],
      );
      const ledgerSizes = await pool.query(
        `SELECT avg(pg_column_size(l.*))::int AS row_bytes, count(*)::int AS rows
           FROM accepted_move_ledger l WHERE series_key LIKE $1`,
        [`bench-${label}-%`],
      );
      const bindingSizes = await pool.query(
        `SELECT avg(pg_column_size(initial_state_json))::int AS bytes
           FROM trusted_challenge_binding WHERE series_key LIKE $1`,
        [`bench-${label}-%`],
      );
      out[label] = {
        moveLatencyMs: stats(lat),
        snapshotStateJsonAvgBytes: sizes.rows[0].snap,
        ledgerRowAvgBytes: ledgerSizes.rows[0].row_bytes,
        ledgerRows: ledgerSizes.rows[0].rows,
        bindingInitialJsonAvgBytes: bindingSizes.rows[0].bytes,
      };
    }
  } finally {
    await pool.end();
    const z = new pg.Client({ connectionString: adminUrl.toString() });
    await z.connect();
    await z.query('DROP DATABASE IF EXISTS pzd_dfd_bench');
    await z.end();
  }
  return out;
}

const engine = engineBench();
const source = process.env.PZD_INGRESS_DATABASE_URL;
const postgres = source ? await pgBench(source) : 'NOT_RUN (PZD_INGRESS_DATABASE_URL unset)';
const mem = process.memoryUsage();
process.stdout.write(`${JSON.stringify({
  schema: 'pzd64.phase1c.bench.v1',
  node: process.version,
  engine,
  postgres,
  processMemoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
}, null, 1)}\n`);
