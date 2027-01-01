import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { CertificateKeyPolicy } from '../../../src/tournament/results/certificate-key-policy.mts';
import { decodeCertifiedResultSnapshot, rotationPayload } from '../../../src/tournament/results/certificate-codec.mts';

const provenanceKey='test-only-provenance-key-not-a-secret';
const keyId='cert-v1';
const secretHex='11'.repeat(32);
const policy=new CertificateKeyPolicy([{id:keyId,state:'active',secretHex}],provenanceKey);
const evidence='a'.repeat(64);
const result={authorized:true as const,seriesId:'00000000-0000-0000-0000-000000000001',
  playerId:'trusted-player',originalUtcDate:'2027-01-01',revision:1,easy:6,medium:9,hard:6,all:21,onTimeAwarded:true};
const signature=createHmac('sha256',Buffer.from(secretHex,'hex'))
  .update(JSON.stringify(['pzd-certificate-key-policy-v1',keyId,rotationPayload(evidence,result)]),'utf8').digest('hex');
const row={series_id:result.seriesId,revision:'1',certificate_version:3,key_id:keyId,digest:evidence,
  evidence_digest:evidence,result_json:result,certificate_seal:signature,
  completion_player_id:result.playerId,completion_utc_date:result.originalUtcDate,completion_revision:'1',
  completed_at_ms:'1798770000000',provenance_seal:'b'.repeat(64),
  subgame_scores:[[1,'1'],[2,'2'],[3,'3'],[4,'4'],[5,'5'],[6,'6']]};

test('v3 certified snapshot yields exact individual board scores and bound completion',()=>{
  const decoded=decodeCertifiedResultSnapshot(row,policy,keyId);
  assert.ok(decoded);
  assert.deepEqual(decoded.result,result);
  assert.equal(decoded.completedAtMs,1798770000000);
  assert.deepEqual(decoded.subgameScores,[1,2,3,4,5,6].map(i=>({ordinal:i,score:i})));
  assert.equal(decoded.provenanceSeal,'b'.repeat(64));
});
test('deny altered evidence, signature, score, owner, epoch, count and unsafe number',()=>{
  const variants:Record<string,unknown>[]=[
    {...row,digest:'c'.repeat(64)},
    {...row,certificate_seal:'c'.repeat(64)},
    {...row,result_json:{...result,all:22}},
    {...row,result_json:{...result,playerId:'other'}},
    {...row,completion_player_id:'other'},
    {...row,completion_utc_date:'2027-01-02'},
    {...row,completion_revision:'2'},
    {...row,provenance_seal:'invalid'},
    {...row,completed_at_ms:'9007199254740992'},
    {...row,certificate_version:2},
    {...row,key_id:'cert-v2'},
    {...row,series_id:'00000000-0000-0000-0000-000000000002'},
    {...row,subgame_scores:[[1,'1'],[2,'2'],[3,'3'],[4,'4'],[5,'5']]},
    {...row,subgame_scores:[[1,'2'],[2,'2'],[3,'3'],[4,'4'],[5,'5'],[6,'6']]},
    {...row,subgame_scores:[[1,'1'],[2,'2'],[3,'3'],[4,'4'],[5,'5'],[5,'6']]},
    {...row,subgame_scores:[[1,'9007199254740992'],[2,'2'],[3,'3'],[4,'4'],[5,'5'],[6,'6']]},
  ];
  for(const altered of variants)assert.equal(decodeCertifiedResultSnapshot(altered,policy,keyId),null);
  const revoked=new CertificateKeyPolicy([{id:'cert-v2',state:'active',secretHex:'22'.repeat(32)},
    {id:keyId,state:'revoked'}],provenanceKey);
  assert.equal(decodeCertifiedResultSnapshot(row,revoked,keyId),null);
});
