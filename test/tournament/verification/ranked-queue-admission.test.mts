import {test} from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import {rankedClaimAdmission} from '../../../src/tournament/verification/ranked-queue-admission.mts';
test('new claim gate is a single bounded query, never an authority or final write',async()=>{
  let queries=0, available:unknown=true;
  const client={async query(sql:string,values:unknown[]){
    queries++;assert.match(sql,/CASE WHEN EXISTS/);
    assert.match(sql,/player_id=\$1 AND original_utc_date=\$2::date/);
    assert.match(sql,/pzd_ranked_queue_has_capacity\(256,300\)/);
    assert.doesNotMatch(sql,/UPDATE|INSERT|DELETE|FOR UPDATE/);
    assert.deepEqual(values,['owner','2027-01-01']);
    return {rows:[{available}]};
  }} as unknown as pg.PoolClient;
  assert.equal(await rankedClaimAdmission(client,'owner','2027-01-01'),true);
  available=false;assert.equal(await rankedClaimAdmission(client,'owner','2027-01-01'),false);
  available=null;assert.equal(await rankedClaimAdmission(client,'owner','2027-01-01'),false);
  assert.equal(queries,3);
});
