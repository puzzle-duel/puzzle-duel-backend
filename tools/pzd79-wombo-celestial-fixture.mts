// Offline cross-runtime test vectors; never a server receipt or XP authority.
import { pathToFileURL } from 'node:url';
import { Pcg32 } from '../src/generator.mts';
import { canonicalJsonV3, sha256HexOfUtf8 } from '../src/engine/core001v3/canonical.mts';
import { pieceOrNull, type Move, type Coordinate, type Piece } from '../src/engine/core001v3/types.mts';
import { applySharedWomboCelestialMove, profileById, startSharedWomboCelestial, type SharedWomboCelestialState, type SharedWomboCelestialResult } from '../src/engine/wombo/wombo-engine.mts';

const coord = (c: Coordinate) => [c.row, c.column];
const digest = (data: unknown) => sha256HexOfUtf8(canonicalJsonV3(data));

export function sharedWomboStateDigest(s: SharedWomboCelestialState): string {
  const b = s.board;
  return digest({
    board: {
      rulesetId: b.rulesetId, rulesetVersion: b.rulesetVersion, boardSize: b.boardSize,
      moveLimit: b.moveLimit, moveLimitStatus: 'configured', blocked: b.blocked.map(coord),
      cells: b.cells, offers: b.offers.map(pieceOrNull), futurePieces: b.futurePieces,
      turnsUsed: b.turnsUsed, score: b.score, status: b.status,
    },
    generatorId: b.generatorId, seed: b.seed, profileId: b.profileId,
    bonusMovesGranted: b.bonusMovesGranted, bestWaveCount: b.bestWaveCount,
    queue: s.queue, nextRowIndex: s.nextRowIndex,
  });
}

function rowWire(row: readonly (Piece | null)[], blocked: readonly Coordinate[] = [], rowIndex = 0) {
  return row.map((piece, column) => ({ piece, blocked: blocked.some(c => c.row === rowIndex && c.column === column) }));
}

export function sharedWomboTraceDigest(out: Extract<SharedWomboCelestialResult, { ok: true }>): string {
  return digest({
    landing: coord(out.move.landing), turnsUsed: out.move.turnsUsed, scoreDelta: out.move.scoreDelta,
    bonusMovesAwarded: out.move.bonusMovesAwarded, preFlowWaves: out.preFlowWaves,
    waves: out.move.waves.map(w => ({
      waveIndex: w.waveIndex, scoreDelta: w.scoreDelta,
      matchedGroups: w.matchedGroups.map(g => ({ groupId: g.groupId, groupSize: g.groupSize, shape: g.shape, matchedCells: g.cells.map(coord) })),
      clearedCells: w.clearedCells.map(coord),
      movedPieces: w.movedPieces.map(p => ({ sourceIndex: p.sourceIndex, from: coord(p.from), to: coord(p.to), shape: p.shape, direction: p.direction })),
      boardAfterClear: w.boardAfterClear, boardAfterShift: w.boardAfterShift,
    })),
    rows: out.rows.map(r => ({
      entered: rowWire(r.entered), exited: rowWire(r.exited, r.exitedBlocked, 7),
      board: r.after.board.cells.map((row, i) => rowWire(row, r.after.board.blocked, i)),
      queue: r.after.queue.map(row => rowWire(row)), nextRowIndex: r.after.nextRowIndex,
    })),
  });
}

function legal(s: SharedWomboCelestialState): Move[] {
  const out: Move[] = [];
  const b = s.board;
  for (let offer = 0; offer < 3; offer++) {
    if (b.offers[offer]?.kind !== 'piece') continue;
    for (let row = 0; row < 8; row++) for (let column = 0; column < 8; column++) {
      if (!b.cells[row]![column] && !b.blocked.some(c => c.row === row && c.column === column)) {
        out.push({ offerIndex: offer as 0 | 1 | 2, tap: { row, column } });
      }
    }
  }
  return out;
}

export function buildSharedWomboFixture() {
  const profile = profileById('chain-4-42')!;
  return {
    version: 'pzd79.synthetic.wombo-celestial.v2',
    cases: [{ seed: 7, policy: 'random', maxTurns: 99 }, { seed: 42, policy: 'greedy', maxTurns: 10 }].map(c => {
      let state = startSharedWomboCelestial(c.seed, profile);
      const initialDigest = sharedWomboStateDigest(state);
      const rng = new Pcg32();
      rng.seed32((c.seed ^ 0x71f0cb12) >>> 0);
      const moves = [];
      while (state.board.status !== 'ended' && moves.length < c.maxTurns) {
        const candidates = legal(state);
        let move = candidates[rng.randBound(candidates.length)]!;
        let out = applySharedWomboCelestialMove(state, move);
        if (c.policy === 'greedy') {
          for (const candidate of candidates) {
            const probe = applySharedWomboCelestialMove(state, candidate);
            if (probe.ok && (!out.ok || probe.move.scoreDelta > out.move.scoreDelta)) {
              out = probe; move = candidate;
            }
          }
        }
        if (!out.ok) throw new Error('fixture rejected: ' + out.reason);
        moves.push({ move: { offerIndex: move.offerIndex, tap: coord(move.tap) }, scoreDelta: out.move.scoreDelta,
          waves: out.move.waveCount, rows: out.rows.length, bonus: out.move.bonusMovesAwarded,
          traceDigest: sharedWomboTraceDigest(out), stateDigest: sharedWomboStateDigest(out.state) });
        state = out.state;
      }
      return { ...c, profile: profile.id, initialDigest, moves, status: state.board.status, finalScore: state.board.score,
        finalLimit: state.board.moveLimit, totalBonus: state.board.bonusMovesGranted };
    }),
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(buildSharedWomboFixture()));
}
