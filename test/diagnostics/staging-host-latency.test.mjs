import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCpu,cpuDelta,parseDisk,diskDelta,cgroupDelta,stagingDbUrl,pgSample,summarize,bucketMoves,summarizeFlows} from '../../tools/staging-host-latency.mjs';
test('CPU distinguishes steal, iowait and workload without double counting guest',()=>{
 const a=parseCpu('cpu 10 0 10 40 10 0 0 10 8 0');
 const b=parseCpu('cpu 20 0 20 90 20 0 0 30 18 0');
 assert.deepEqual(cpuDelta(a,b),{busy_pct:20,idle_pct:50,iowait_pct:10,steal_pct:20});
 assert.equal(cpuDelta(a,a),null);assert.equal(parseCpu('bad'),null);
});
test('disk uses only eligible devices, null on absent or reset, no device names in output',()=>{
 const names=new Set(['sda']);
 const a=parseDisk('8 0 sda 10 0 0 100 20 0 0 200 0 100 0\n8 1 sda1 99 0 0 999 99 0 0 999 0 999 0',names);
 const b=parseDisk('8 0 sda 12 0 0 120 23 0 0 230 0 200 0',names);
 assert.deepEqual(diskDelta(a,b,1000),{ops:5,max_await_ms:10,max_busy_pct:10});
 assert.equal(diskDelta(b,a,1000),null);
});
test('cgroup throttling metric reports missing and counter resets honestly',()=>{
 assert.deepEqual(cgroupDelta({nr_throttled:2,throttled_usec:1000},{nr_throttled:5,throttled_usec:8000}),{throttled_periods:3,throttled_ms:7});
 assert.equal(cgroupDelta({},{}),null);
 assert.deepEqual(cgroupDelta({nr_throttled:2,throttled_usec:1000,usage_usec:100000},{nr_throttled:5,throttled_usec:8000,usage_usec:900000},1000),{throttled_periods:3,throttled_ms:7,usage_pct_one_cpu:80});
 assert.equal(cgroupDelta({usage_usec:1},{usage_usec:0},1000),null);
});
test('database target only loopback exact staging, never arbitrary options or malformed target',()=>{
 const cfg=(x)=>'PZD_STAGING_DATABASE_URL='+x;
 assert.equal(stagingDbUrl(cfg('postgres://x:y@127.0.0.1:5432/pzd_staging')),'postgres://x:y@127.0.0.1:5432/pzd_staging');
 for(const x of ['postgres://x:y@prod.example/pzd_staging','postgres://localhost/production','postgres://localhost/pzd_staging?host=prod','not-a-url','https://localhost/pzd_staging'])assert.throws(()=>stagingDbUrl(cfg(x)));
});
test('PG samples aggregate numeric allowlist, preserve unknown timing, reset and visibility',()=>{
 const a={sessions:3,visibility_unknown:1,active:2,lock_wait:1,blks_read:'10',blk_read_time:'12.5',io_timing:false,reset_marker:'a',credential:'NOT_EMITTED'};
 const b={...a,blks_read:'15',blk_read_time:'21.5'};
 const v=pgSample(b,a,10.23);
 assert.equal(v.blks_read_delta,5);assert.equal(v.blk_read_time_delta,null);assert.equal(v.query_ms,10.2);assert.equal(v.visibility_unknown,1);
 assert.equal(pgSample({...b,reset_marker:'b'},a,5).blks_read_delta,null);
 assert.ok(!JSON.stringify(v).includes('NOT_EMITTED'));
});
test('summary preserves missing samples and percentile max',()=>{
 const v=summarize([{cpu:{steal_pct:0},pg:{query_ms:2}},{cpu:{steal_pct:20},pg:null},{cpu:{steal_pct:1},pg:{query_ms:1500}}]);
 assert.equal(v.samples,3);assert.equal(v.pg_samples,2);assert.equal(v.host_steal_pct.max,20);assert.equal(v.pg_query_ms.p95,1500);assert.equal(v.pg_wal_wait.max,null);
});

test('capture correlates aggregate command completion buckets without identity or out-of-window data',()=>{
 const start=Date.parse('2027-01-01T00:00:00Z');
 const e=(sec,durationMs,route='tournament_command')=>JSON.stringify({code:'http_completed',route,method:'POST',timestamp:new Date(start+sec*1000).toISOString(),durationMs,requestId:'private-id'});
 const b=bucketMoves([e(1,3143),e(1,56),e(2,3162),e(2,10,'other'),e(-1,500),'broken'],start,start+3000);
 assert.deepEqual(b,[{second:1,completed:2,slow_over_1000_ms:1,max_ms:3143},{second:2,completed:1,slow_over_1000_ms:1,max_ms:3162}]);
 assert.ok(!JSON.stringify(b).includes('private-id'));
});

test('capture separates claim, board, result, calendar, move, advance and publication; safe background intervals only',()=>{
 const start=Date.parse('2027-01-01T00:00:00Z');
 const event=(sec,e)=>JSON.stringify({timestamp:new Date(start+sec*1000).toISOString(),requestId:'private-id',playerId:'private-player',...e});
 const http=(sec,route,durationMs,performance={})=>event(sec,{code:'http_completed',route,durationMs,performance,status:200,method:route==='tournament_command'?'POST':'GET'});
 const t={durationMs:120,count:1};
 const rows=[
   http(-1,'tournament_calendar',99),
   http(1,'tournament_claim',700,{claim_plan_verify:t,private_stage:t}),
   http(2,'tournament_board',200),
   http(3,'tournament_results',1000,{results_authorization:t}),
   http(4,'tournament_calendar',8),
   http(5,'tournament_command',75,{move_authorization:t}),
   http(6,'tournament_command',900,{advance_admission:t}),
   http(7,'tournament_command',1200,{publication_proof:t}),
   event(8,{code:'background_started',operation:'league_lifecycle'}),
   event(9,{code:'background_completed',operation:'league_lifecycle',durationMs:1500,processCpuMs:1300,outcome:'completed',performance:{settlement_lock_held:t,private_stage:t},settlementOutcomes:[{outcome:'provisional',reason:'AUTHORIZATION_FAILED',playerId:'private-player'},{outcome:'error',reason:'private-stage'}]}),
   event(10,{code:'background_completed',operation:'private-operation',durationMs:100,processCpuMs:50,outcome:'completed'}),
   http(100,'tournament_claim',3000)
 ];
 const result=summarizeFlows(rows,start,start+11000);
 assert.equal(result.window_start_covered,true);
 assert.deepEqual(result.flows.map(x=>x.route),['command_advance','command_move','command_publication','tournament_board','tournament_calendar','tournament_claim','tournament_results']);
 assert.equal(result.flows.find(x=>x.route==='tournament_claim').p95_ms,700);
 assert.equal(result.background.length,2);
 assert.equal(result.background[1].process_cpu_ms,1300);
 assert.deepEqual(result.background[1].settlement_outcomes,[{outcome:'provisional',reason:'AUTHORIZATION_FAILED'},{outcome:'error'}]);
 assert.deepEqual(Object.keys(result.background[1].performance),['settlement_lock_held']);
 assert.doesNotMatch(JSON.stringify(result),/private-id|private-player|private-operation|private_stage|timestamp/);
 assert.equal(summarizeFlows(rows.slice(1),start,start+11000).window_start_covered,false);
});
