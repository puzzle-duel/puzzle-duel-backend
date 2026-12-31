import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadCommittedMoveBoard } from '../../../src/tournament/auth/committed-move-board.mts';

type Args = Parameters<typeof loadCommittedMoveBoard>[1];
type DB = Parameters<typeof loadCommittedMoveBoard>[0];
const seriesId = '10000000-0000-4000-8000-000000000001';
const playerId = '10000000-0000-4000-8000-000000000002';
const sessionId = '10000000-0000-4000-8000-000000000003';
const admissionId = '10000000-0000-4000-8000-000000000004';
const contract = 'test-celestial-contract';
const hash = 'a'.repeat(64);
function fixture(): Args {
  return { seriesId, playerId, sessionId, celestialWire: true, declaredRules: [contract],
    decision: { decision: 'apply', score: 200, scoreDelta: 200, boardRevision: 1, stateHash: hash,
      subgameOrdinal: 1, terminal: false, awaitAdvance: false,
      fence: { status: 'ACTIVE', resultsPublished: false, lastAppliedAdmissionId: admissionId,
        boardRevision: 1, writerGeneration: 1 },
      admissionResult: { admissionId, playerId, seriesKey: seriesId, decision: 'apply',
        subgameOrdinal: 1, boardRevision: 1, score: 200, stateHash: hash, writerGeneration: 1,
        terminal: false, awaitAdvance: false,
        celestialPresentation: { afterHash: hash, snapshot: { contract, stateHash: hash,
          board: { status: 'in_progress', turnsUsed: 1 }, preview: [] } } } } } as unknown as Args;
}

test('PZD-79 committed public receipt uses one coherent metadata read', async () => {
  const args = fixture();
  let reads = 0;
  const db = { query: async (sql: string, params: unknown[]) => {
    reads++;
    assert.match(sql, /w.session_id=\$8::uuid/);
    assert.match(sql, /s.produced_by_admission_id=\$4::uuid/);
    assert.match(sql, /s.state_hash=\$6/);
    assert.match(sql, /f.board_revision=\$5/);
    assert.doesNotMatch(sql, /state_json|row_payload|manifest_text/);
    assert.deepEqual(params, [seriesId, playerId, 1, admissionId, 1, hash, 1, sessionId, contract, 1]);
    return { rowCount: 1, rows: [{ claim_status: 'ACTIVE', fence_status: 'ACTIVE',
      score: '200', series_score: '200', now_ms: '1000', idle_deadline_at_ms: '2000' }] };
  }} as unknown as DB;
  const result = await loadCommittedMoveBoard(db, args);
  assert.equal(reads, 1);
  assert.equal(result?.state, args.decision.admissionResult?.celestialPresentation?.snapshot);
  assert.equal(result?.writerSessionMatches, true);
  assert.equal(result?.boardRevision, 1);
  assert.equal(result?.ordinalLabel, 'E1');
  assert.equal(result?.seriesScore, 200);
});

test('PZD-79 duplicate, wrong owner, terminal, unadvertised capability and stale receipt fall back', async () => {
  const changes: ((a: Args) => void)[] = [
    a => { a.decision.duplicateReplay = true; },
    a => { a.playerId = seriesId; },
    a => { a.decision.terminal = true; },
    a => { a.declaredRules = []; },
    a => { a.celestialWire = false; },
    a => { a.decision.boardRevision = 2; },
    a => { a.decision.fence.writerGeneration = 2; },
  ];
  const db = { query: async () => { throw new Error('ineligible receipt must not query'); } } as unknown as DB;
  for (const change of changes) {
    const args = fixture(); change(args);
    assert.equal(await loadCommittedMoveBoard(db, args), null);
  }
});

test('PZD-79 changed database binding or inconsistent score never emits stale board', async () => {
  const db = { query: async () => ({ rowCount: 0, rows: [] }) } as unknown as DB;
  assert.equal(await loadCommittedMoveBoard(db, fixture()), null);
  const inconsistent = { query: async () => ({ rowCount: 1, rows: [{ score: 201, series_score: 200 }] }) } as unknown as DB;
  assert.equal(await loadCommittedMoveBoard(inconsistent, fixture()), null);
});
