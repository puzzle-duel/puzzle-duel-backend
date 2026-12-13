import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHmac} from 'node:crypto';
import {CertificateKeyPolicy,type CertificateKeyConfig} from '../../../src/tournament/results/certificate-key-policy.mts';

const oldSecret='11'.repeat(32);
const newSecret='22'.repeat(32);
const provenance='test-only-independent-provenance-secret';
const payload='immutable evidence and result';
const sign=(id:string,secret:string,body=payload)=>createHmac('sha256',Buffer.from(secret,'hex'))
  .update(JSON.stringify(['pzd-certificate-key-policy-v1',id,body]),'utf8').digest('hex');
const old={id:'cert-v1',state:'active',secretHex:oldSecret} as const;
const next={id:'cert-v2',state:'active',secretHex:newSecret} as const;

test('rotation preserves retired verification and only the new active ID may issue',()=>{
  const before=new CertificateKeyPolicy([old],provenance);
  const oldSeal=sign(old.id,oldSecret);
  assert.equal(before.verify(old.id,payload,oldSeal),true);
  const after=new CertificateKeyPolicy([{...old,state:'retired'},next],provenance);
  assert.equal(after.activeKeyId,next.id);
  assert.equal(after.canIssueWith(old.id),false);
  assert.equal(after.canIssueWith(next.id),true);
  assert.equal(after.verify(old.id,payload,oldSeal),true);
  assert.equal(after.verify(next.id,payload,sign(next.id,newSecret)),true);
  assert.equal(after.verify(next.id,payload,oldSeal),false);
  assert.equal(after.verify(old.id,payload+'tampered',oldSeal),false);
  assert.equal(after.verify('cert-v999',payload,oldSeal),false);
  assert.equal(after.verify('prototype-v1',payload,oldSeal),false);
  assert.equal(after.verify(old.id,payload,'bad'),false);
});

test('revocation fails closed without removing the new authority',()=>{
  const policy=new CertificateKeyPolicy([{id:old.id,state:'revoked'},next],provenance);
  assert.equal(policy.canVerifyWith(old.id),false);
  assert.equal(policy.canIssueWith(old.id),false);
  assert.equal(policy.verify(old.id,payload,sign(old.id,oldSecret)),false);
  assert.equal(policy.verify(next.id,payload,sign(next.id,newSecret)),true);
});

test('reject ambiguous, weak, duplicate or shared authority configuration',()=>{
  const invalid:CertificateKeyConfig[][]=[
    [],[{...old,state:'retired'}],[old,next],[old,{...next,id:old.id,state:'retired'}],
    [old,{...next,secretHex:oldSecret,state:'retired'}],
    [{...old,secretHex:'11'}],[{...old,id:'prototype-v1'}],
    [next,{...old,state:'revoked'}],
    [{...old,secretHex:'GG'.repeat(32)}],
  ];
  for(const config of invalid)assert.throws(()=>new CertificateKeyPolicy(config,provenance),/CERTIFICATE_KEY_CONFIG_INVALID/);
  assert.throws(()=>new CertificateKeyPolicy([old],oldSecret),/CERTIFICATE_KEY_CONFIG_INVALID/);
  assert.throws(()=>new CertificateKeyPolicy([old],'short'),/CERTIFICATE_KEY_CONFIG_INVALID/);
});

test('configuration mutation does not silently replace the in-memory key',()=>{
  const config={...old};
  const policy=new CertificateKeyPolicy([config],provenance);
  config.secretHex=newSecret as typeof config.secretHex;
  assert.equal(policy.verify(old.id,payload,sign(old.id,oldSecret)),true);
  assert.equal(policy.verify(old.id,payload,sign(old.id,newSecret)),false);
});
