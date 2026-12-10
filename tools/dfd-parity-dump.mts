/**
 * PZD-64 Phase 1C — TypeScript mirror of client
 * `packages/puzzle_duel_rules/tool/tournament_dfd_parity_dump.dart`.
 * Emits byte-comparable JSON lines for Dart↔TS ranked parity.
 *
 *   node --experimental-strip-types tools/dfd-parity-dump.mts initial <easy|medium|hard> <start> <count> [--full]
 *   node --experimental-strip-types tools/dfd-parity-dump.mts games <easy|medium|hard> <random|greedy> <start> <count>
 */
import { Pcg32 } from '../src/generator.mts';
import { applyMove, type GameState, type Move } from '../src/engine/core001v3/index.mts';
import {
  applyDynamicFunMove,
  dynamicFunMoveTrace,
  dynamicFunStateHash,
  dynamicFunStateToJson,
  generateDynamicFunChallenge,
  parseDynamicFunState,
  replayDynamicFun,
  type DynamicFunDifficulty,
  type DynamicFunState,
} from '../src/engine/dynamic-fun/ranked.mts';
import { waveMatchGroupCounts } from '../src/engine/dynamic-fun/director.mts';

const DIFF_INDEX: Record<DynamicFunDifficulty, number> = { easy: 0, medium: 1, hard: 2 };

export function parityInitialSeed(index: number, d: DynamicFunDifficulty): number {
  return Number((BigInt(index) * 2654435761n + BigInt(DIFF_INDEX[d]) * 40503n + 17n) & 0xffffffffn);
}

export function parityGameSeed(index: number, d: DynamicFunDifficulty): number {
  return Number((BigInt(index) * 2246822519n + BigInt(DIFF_INDEX[d]) * 3266489917n + 101n) & 0xffffffffn);
}

function seeded(seed: number): Pcg32 {
  const rng = new Pcg32();
  rng.seed32(seed);
  return rng;
}

export function* initialLines(d: DynamicFunDifficulty, start: number, count: number, full: boolean): Generator<string> {
  for (let i = start; i < start + count; i++) {
    const seed = parityInitialSeed(i, d);
    const gen = generateDynamicFunChallenge(d, seed);
    if ('error' in gen) {
      yield JSON.stringify({ i, seed, error: gen.error === 'invalid_config' ? 'invalidConfig' : 'generationExhausted' });
      continue;
    }
    const line: Record<string, unknown> = {
      i,
      seed,
      candidate: gen.candidateIndex,
      score: gen.selectedScore,
      hash: dynamicFunStateHash(gen.state),
    };
    if (full) line.state = dynamicFunStateToJson(gen.state);
    yield JSON.stringify(line);
  }
}

function legalMoves(s: GameState): Move[] {
  const legal: Move[] = [];
  for (let o = 0; o < s.offers.length; o++) {
    if (s.offers[o]!.kind !== 'piece') continue;
    for (let r = 0; r < s.boardSize; r++) {
      for (let c = 0; c < s.boardSize; c++) {
        if (s.cells[r]![c] !== null) continue;
        if (s.blocked.some((b) => b.row === r && b.column === c)) continue;
        legal.push({ offerIndex: o as 0 | 1 | 2, tap: { row: r, column: c } });
      }
    }
  }
  return legal;
}

function illegalProbe(s: GameState, rng: Pcg32): Move | null {
  const occupied: { row: number; column: number }[] = [];
  for (let r = 0; r < s.boardSize; r++) {
    for (let c = 0; c < s.boardSize; c++) if (s.cells[r]![c] !== null) occupied.push({ row: r, column: c });
  }
  occupied.push(...s.blocked);
  if (occupied.length === 0) return null;
  const live: number[] = [];
  for (let o = 0; o < s.offers.length; o++) if (s.offers[o]!.kind === 'piece') live.push(o);
  if (live.length === 0) return null;
  const offerIndex = live[rng.randBound(live.length)]! as 0 | 1 | 2;
  const tap = occupied[rng.randBound(occupied.length)]!;
  return { offerIndex, tap };
}

const moveJson = (m: Move) => ({ offerIndex: m.offerIndex, tap: [m.tap.row, m.tap.column] });

export function* gameLines(
  d: DynamicFunDifficulty,
  policy: 'random' | 'greedy',
  start: number,
  count: number,
): Generator<string> {
  for (let i = start; i < start + count; i++) {
    const seed = parityGameSeed(i, d);
    const gen = generateDynamicFunChallenge(d, seed);
    if ('error' in gen) {
      yield JSON.stringify({ g: i, seed, error: 'generation' });
      continue;
    }
    let state: DynamicFunState = gen.state;
    const initialJson = JSON.parse(JSON.stringify(dynamicFunStateToJson(state)));
    const rng = seeded((seed ^ 0x5eed) >>> 0);
    yield JSON.stringify({ g: i, seed, step: 0, hash: dynamicFunStateHash(state) });
    const moves: Move[] = [];
    let step = 0;
    while (state.board.status === 'in_progress') {
      const legal = legalMoves(state.board);
      if (legal.length === 0) break;
      if (rng.randBound(4) === 0) {
        const bad = illegalProbe(state.board, rng);
        if (bad !== null) {
          const rejected = applyDynamicFunMove(state, bad);
          const r = rejected.result;
          yield JSON.stringify({
            g: i,
            step,
            probe: moveJson(bad),
            rejected: r.kind === 'rejected' ? r.code : r.kind === 'unsafe' ? r.reason : 'applied',
            unchanged: rejected.state === state,
          });
        }
      }
      let move: Move;
      if (policy === 'greedy') {
        let best = -1;
        move = legal[0]!;
        for (const m of legal) {
          const r = applyMove(state.board, m);
          if (r.kind !== 'applied') continue;
          const slot = state.board.offers[m.offerIndex]!;
          if (slot.kind !== 'piece') continue;
          let combo = 0;
          for (const g of waveMatchGroupCounts(state.board, { shape: slot.shape, direction: slot.direction }, r)) {
            combo += g;
          }
          const value = r.scoreDelta * 10 + combo;
          if (value > best) {
            best = value;
            move = m;
          }
        }
      } else {
        move = legal[rng.randBound(legal.length)]!;
      }
      const outcome = applyDynamicFunMove(state, move);
      if (outcome.result.kind !== 'applied') {
        yield JSON.stringify({ g: i, step: step + 1, error: 'not_applied' });
        break;
      }
      step += 1;
      moves.push(move);
      state = outcome.state;
      yield JSON.stringify({
        g: i,
        step,
        move: moveJson(move),
        trace: dynamicFunMoveTrace(outcome),
        score: state.board.score,
        status: state.board.status,
        terminalReason: state.board.terminalReason,
        pool: state.remainingPool.length,
        cycle: state.cycleIndex,
        hash: dynamicFunStateHash(state),
      });
    }
    const replay = replayDynamicFun(initialJson, moves);
    const resumed = parseDynamicFunState(JSON.parse(JSON.stringify(dynamicFunStateToJson(state))));
    yield JSON.stringify({
      g: i,
      final: true,
      moves: moves.length,
      replayHash: replay.stateHash,
      resumeHash: dynamicFunStateHash(resumed),
      hash: dynamicFunStateHash(state),
    });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode, ...rest] = process.argv.slice(2);
  const out = (it: Iterable<string>) => {
    for (const line of it) process.stdout.write(`${line}\n`);
  };
  if (mode === 'initial') {
    out(initialLines(rest[0] as DynamicFunDifficulty, Number(rest[1]), Number(rest[2]), rest.includes('--full')));
  } else if (mode === 'games') {
    out(gameLines(rest[0] as DynamicFunDifficulty, rest[1] as 'random' | 'greedy', Number(rest[2]), Number(rest[3])));
  } else {
    process.stderr.write('mode required: initial | games\n');
    process.exit(64);
  }
}
