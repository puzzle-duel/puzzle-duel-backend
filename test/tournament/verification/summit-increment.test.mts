import assert from 'node:assert/strict';
import {test} from 'node:test';
import {nextSummitTier,type SummitTierState} from '../../../src/tournament/league/summit-increment.mts';
const top:SummitTierState={tierIndex:2,leagueId:'silver',division:0,eligibleCount:20};
const change={tierIndex:2,leagueId:'silver',division:0,beforeCount:1,afterCount:2,changed:true};
test('same tier additional official day changes revision, never eligible count',()=>{
 assert.deepEqual(nextSummitTier(top,change),{kind:'update',tier:top});
});
test('new eligible member adds only one; retries are no-ops',()=>{
 const next=nextSummitTier(top,{...change,beforeCount:0,afterCount:1});
 assert.deepEqual(next,{kind:'update',tier:{...top,eligibleCount:21}});
 assert.deepEqual(nextSummitTier({...top,eligibleCount:21},{...change,afterCount:1,changed:false}),{kind:'unchanged'});
});
test('lower tier cannot modify Summit',()=>{
 assert.deepEqual(nextSummitTier(top,{...change,tierIndex:1,leagueId:'bronze',beforeCount:0,afterCount:1}),{kind:'unchanged'});
});
test('first eligible higher tier replaces previous top with count one',()=>{
 assert.deepEqual(nextSummitTier(top,{...change,tierIndex:3,leagueId:'gold',beforeCount:0,afterCount:1}),{kind:'update',tier:{tierIndex:3,leagueId:'gold',division:0,eligibleCount:1}});
});
test('missing or inconsistent higher summary requests canonical reconciliation',()=>{
 assert.deepEqual(nextSummitTier(null,change),{kind:'repair'});
 assert.deepEqual(nextSummitTier(top,{...change,tierIndex:3,leagueId:'gold'}),{kind:'repair'});
});
test('reject decreasing/invalid counts and mismatched tier identity',()=>{
 for(const bad of [{...change,beforeCount:2,afterCount:1},{...change,afterCount:8},{...change,leagueId:'gold'}])
  assert.throws(()=>nextSummitTier(top,bad),/SUMMIT_PROJECTION_INCONSISTENT/);
});
