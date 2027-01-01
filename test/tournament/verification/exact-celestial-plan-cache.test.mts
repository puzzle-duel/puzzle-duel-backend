import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExactCelestialPlanCache } from '../../../src/tournament/adjudication/exact-celestial-plan-cache.mts';
const evidence={key:'digest:1',manifestText:'pinned-server-manifest',planBytes:Buffer.from([1,2,3]),
  bindingIdentity:'pinned-binding',rowIdentity:'pinned-row'};
test('unchanged stored bytes reuse validated work; any changed byte or binding forces validation',()=>{
  const cache=new ExactCelestialPlanCache<number>();
  let calls=0;const validate=()=>++calls;
  assert.equal(cache.resolve(evidence,validate),1);
  assert.equal(cache.resolve({...evidence,planBytes:Buffer.from([1,2,3])},validate),1);
  for(const change of [{manifestText:'tamper'},{planBytes:Buffer.from([1,2,4])},{bindingIdentity:'other'},{rowIdentity:'other-version'}]){
    assert.throws(()=>cache.resolve({...evidence,...change},()=>{throw new Error('invalid evidence');}),/invalid evidence/);
    cache.resolve(evidence,validate);
  }
  assert.equal(calls,5);
});
test('bounded LRU; no mutable caller buffer alias and no cache on oversized evidence',()=>{
  const cache=new ExactCelestialPlanCache<number>(2);let calls=0;const validate=()=>++calls;
  const input={...evidence,planBytes:Buffer.from([1,2,3])};
  assert.equal(cache.resolve(input,validate),1);input.planBytes[0]=8;
  assert.equal(cache.resolve(evidence,validate),1);
  assert.equal(cache.resolve({...evidence,key:'digest:2'},validate),2);
  assert.equal(cache.resolve({...evidence,key:'digest:3'},validate),3);
  assert.equal(cache.resolve(evidence,validate),4);
  const huge={...evidence,key:'huge',manifestText:'x'.repeat(131_073)};
  assert.equal(cache.resolve(huge,validate),5);assert.equal(cache.resolve(huge,validate),6);
});
