import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import {
  assertCommittedEvidenceMatches, readCommittedVerificationEvidence,
} from '../../../src/tournament/verification/committed-evidence.mts';

const seriesId='00000000-0000-0000-0000-000000000001';
const finalAdmissionId='00000000-0000-0000-0000-000000000002';
const identity={seriesId,finalAdmissionId,evidenceDigest:'a'.repeat(64)};
const valid={series_id:seriesId,final_admission_id:finalAdmissionId,evidence_digest:identity.evidenceDigest,
  player_id:'trusted-player',writer_generation:'2'};

test('committed evidence must match series, final receipt and exact digest',()=>{
  assert.doesNotThrow(()=>assertCommittedEvidenceMatches(identity,{...identity}));
  assert.throws(()=>assertCommittedEvidenceMatches(identity,{...identity,evidenceDigest:'b'.repeat(64)}),/EVIDENCE_CHANGED/);
  assert.throws(()=>assertCommittedEvidenceMatches(identity,{...identity,seriesId:finalAdmissionId}),/EVIDENCE_CHANGED/);
  assert.throws(()=>assertCommittedEvidenceMatches(identity,{...identity,finalAdmissionId:seriesId}),/EVIDENCE_CHANGED/);
});

function mock(rows: unknown[]): pg.PoolClient {
  return {query:async (_sql:string,params:unknown[])=>{
    assert.deepEqual(params,[seriesId,finalAdmissionId]);
    return {rows,rowCount:rows.length};
  }} as unknown as pg.PoolClient;
}

test('evidence identity comes only from one exact trusted result row',async()=>{
  const response=await readCommittedVerificationEvidence(mock([valid]),seriesId,finalAdmissionId);
  assert.deepEqual(response,{...identity,playerId:'trusted-player',writerGeneration:2});
  assert.ok(Object.isFrozen(response));
  for(const rows of [[],[valid,valid],[{...valid,series_id:finalAdmissionId}],
    [{...valid,final_admission_id:seriesId}],[{...valid,evidence_digest:'invalid'}],
    [{...valid,writer_generation:'9007199254740992'}],[{...valid,writer_generation:'0'}],
    [{...valid,player_id:''}]]) {
    await assert.rejects(readCommittedVerificationEvidence(mock(rows),seriesId,finalAdmissionId),/COMMITTED_EVIDENCE_UNAVAILABLE/);
  }
  await assert.rejects(readCommittedVerificationEvidence(mock([valid]),'invalid',finalAdmissionId),/IDENTITY_INVALID/);
});
