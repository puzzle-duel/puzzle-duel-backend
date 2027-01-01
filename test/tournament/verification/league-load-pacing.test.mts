import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LeagueLoadPacer,LEAGUE_LOAD_MIN_INTERVAL_MS} from './league-load-pacing.mts';

test('league traffic stays below the unchanged player quota across read phases',async()=>{
  let clock=0;
  const pacer=new LeagueLoadPacer(()=>clock,async ms=>{clock+=ms;});
  const starts:number[]=[];
  for(let i=0;i<1200;i++){
    // Maintain shared account pacing across two board phases and windows.
    const wait=await pacer.beforeRequest('verified-account-a');
    assert.equal(wait,i===0?0:LEAGUE_LOAD_MIN_INTERVAL_MS);
    starts.push(clock);
  }
  for(let i=600;i<starts.length;i++)assert.ok(starts[i]!-starts[i-600]!>=60_000);
  assert.equal(clock,119_900);
});
test('distinct authenticated players are not artificially serialized',async()=>{
  let clock=0;
  const pacer=new LeagueLoadPacer(()=>clock,async ms=>{clock+=ms;});
  for(let i=0;i<1000;i++)assert.equal(await pacer.beforeRequest('player-'+i),0);
  assert.equal(clock,0);
  assert.equal(await pacer.beforeRequest('player-0'),100);
  assert.equal(await pacer.beforeRequest('player-1'),0);
});
test('late timer wake resumes from actual dispatch time, not a stale reservation',async()=>{
  let clock=0;
  const pacer=new LeagueLoadPacer(()=>clock,async ms=>{clock+=ms+13;});
  await pacer.beforeRequest('a');
  assert.equal(await pacer.beforeRequest('a'),113);
  assert.equal(await pacer.beforeRequest('a'),113);
});
