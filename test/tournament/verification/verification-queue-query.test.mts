import {test} from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import {claimVerification,MAX_ATTEMPTS,LEASE_MS} from '../../../src/tournament/verification/verification-queue.mts';
test('claim and bounded expired cleanup use one roundtrip and separate ready/expired predicates',async()=>{
 let calls=0;
 const db={query:async(sql:string,params:unknown[])=>{
  calls++;assert.match(sql,/state='pending' AND available_at<=statement_timestamp\(\)/);
  assert.match(sql,/state='running' AND lease_until<=statement_timestamp\(\) AND attempts<\$1/);
  assert.match(sql,/attempts >= \$1/);
  assert.match(sql,/FOR UPDATE SKIP LOCKED LIMIT 32/);
  assert.equal((sql.match(/FOR UPDATE SKIP LOCKED LIMIT 1/g)??[]).length,2);
  assert.equal(params[0],MAX_ATTEMPTS);assert.equal(params[2],LEASE_MS);
  return {rows:[]};
 }} as unknown as pg.Pool;
 assert.equal(await claimVerification(db),null);
 assert.equal(calls,1);
});
