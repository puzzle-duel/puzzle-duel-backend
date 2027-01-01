import assert from 'node:assert/strict';
import { test } from 'node:test';
import { partitionCompletedByProtocol,parseVerificationProtocol } from '../../../src/tournament/verification/claim-verification-protocol.mts';
const old={seriesId:'old',playerId:'player-a',originalUtcDate:'2027-01-01'};
const fresh={seriesId:'new',playerId:'player-b',originalUtcDate:'2027-01-01'};
const a={series_id:old.seriesId,player_id:old.playerId,original_utc_date:old.originalUtcDate,verification_protocol:'legacy_sync',queue_state:null};
const b={series_id:fresh.seriesId,player_id:fresh.playerId,original_utc_date:fresh.originalUtcDate,verification_protocol:'deferred_v1',queue_state:'published'};
test('mixed protocol in same day remains one ranking; only explicit legacy replays',()=>{
  assert.deepEqual(partitionCompletedByProtocol([old,fresh],[b,a]),{legacy:[old],deferred:[fresh]});
});
test('deferred missing, pending, rejected or quarantined queue cannot silently select replay',()=>{
  for(const state of [null,'pending','running','rejected','quarantined'])
    assert.throws(()=>partitionCompletedByProtocol([fresh],[{...b,queue_state:state}]),/VERIFICATION_PUBLICATION_UNSETTLED/);
});
test('wrong owner/date, missing claim, duplicate rows, unknown protocol and legacy queue fail closed',()=>{
  assert.throws(()=>partitionCompletedByProtocol([old,fresh],[a]),/VERIFICATION_PROTOCOL_INCOMPLETE/);
  assert.throws(()=>partitionCompletedByProtocol([old,fresh],[a,a]),/VERIFICATION_PROTOCOL_INCOMPLETE/);
  assert.throws(()=>partitionCompletedByProtocol([fresh],[{...b,player_id:'wrong'}]),/VERIFICATION_PROTOCOL_UNBOUND/);
  assert.throws(()=>partitionCompletedByProtocol([old],[{...a,queue_state:'published'}]),/VERIFICATION_PROTOCOL_CONFLICT/);
  assert.throws(()=>parseVerificationProtocol(undefined),/VERIFICATION_PROTOCOL_INVALID/);
});
