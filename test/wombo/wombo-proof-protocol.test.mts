import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWomboProofRequest,womboChunkDigest,womboRootDigest,canonicalWomboMoves,type WomboChunkRequest } from '../../src/wombo/wombo-proof-protocol.mts';
import {womboXpForVerifiedScore} from '../../src/wombo/wombo-xp.mts';

function wire() {
  return {kind:'wombo_chunk_v1',completionId:'wombo-proof-01', seed:42, rulesetId:'core-001.wombo.v6',
    rulesetVersion:6,generatorId:'gen-001.wombo.v5',profileId:'chain-0-42',sequence:0,startTurn:0,
    previousDigest:womboRootDigest(42),moves:Array.from({length:16},(_,i)=>({offerIndex:i%3,tap:[i%8,Math.floor(i/8)]})),final:false};
}
function chunk(body:unknown):WomboChunkRequest {
  const v=parseWomboProofRequest(body); assert.ok(v?.kind==='wombo_chunk_v1'); return v;
}
test('canonical chunks are bounded, strict epoch and no user-supplied identity or checkpoint',()=>{
  const base=wire(), p=chunk(base);
  assert.equal(canonicalWomboMoves(p)?.length,48);
  assert.match(womboChunkDigest(p)!,/^[0-9a-f]{64}$/);
  for (const invalid of [{...base,playerId:'someone-else'},{...base,checkpoint:{}},
    {...base,rulesetVersion:5},{...base,seed:43},{...base,profileId:'other'},
    {...base,moves:base.moves.slice(0,15)},{...base,moves:[...base.moves,base.moves[0]]},
    {...base,sequence:1},{...base,startTurn:1},{...base,claimedScore:0},
    {...base,moves:[...base.moves.slice(0,15),{offerIndex:0,tap:[-0,0]}]}]) {
    assert.equal(parseWomboProofRequest(invalid),null);
  }
});
test('same transcript hashes identically under different completion IDs, forged score is not authority',()=>{
  const first=chunk(wire()), digest=womboChunkDigest(first);
  assert.equal(digest,womboChunkDigest(chunk({...wire(),completionId:'wombo-proof-02'})));
  const final={...wire(),sequence:1,startTurn:16,previousDigest:digest,moves:[wire().moves[1]],
    final:true,claimedScore:0,claimedBonusMoves:0};
  const a=chunk(final), b=chunk({...final,claimedScore:999999});
  assert.equal(womboChunkDigest(a),womboChunkDigest(b));
  assert.notEqual(womboChunkDigest(a),womboChunkDigest(chunk({...final,moves:[wire().moves[0]]})));
  assert.equal(parseWomboProofRequest({...final,claimedScore:Number.MAX_SAFE_INTEGER+1}),null);
  assert.equal(parseWomboProofRequest({...final,claimedBonusMoves:-1}),null);
  assert.equal(parseWomboProofRequest({...final,claimedScore:0.1}),null);
  assert.equal(parseWomboProofRequest({...final,final:false}),null);
});
test('status has no untrusted score or authority fields',()=>{
  assert.deepEqual(parseWomboProofRequest({kind:'wombo_status_v1',completionId:'wombo-proof-01'}),
    {kind:'wombo_status_v1',completionId:'wombo-proof-01'});
  assert.equal(parseWomboProofRequest({kind:'wombo_status_v1',completionId:'wombo-proof-01',playerId:'other'}),null);
});
test('verified Wombo score-based XP, half-up, zero and full safe integer range',()=>{
  for (const [score,xp] of [[0,0],[4999,0],[5000,1],[30000,3],[300000,30],[304000,30],[305000,31],[310000,31],[446010,45],
    [Number.MAX_SAFE_INTEGER,900719925474]]) assert.equal(womboXpForVerifiedScore(score!),xp);
  for (const invalid of [NaN,Infinity,-1,1.5,Number.MAX_SAFE_INTEGER+1]) assert.throws(()=>womboXpForVerifiedScore(invalid));
});
