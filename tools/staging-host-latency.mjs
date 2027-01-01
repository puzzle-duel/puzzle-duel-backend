// PZD-79: bounded, staging-only, read-only telemetry. No identifiers, SQL text,
// process names, device names, connection details, or raw request data emitted.
import { readFileSync, readdirSync, openSync, readSync, fstatSync, closeSync, constants } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
const round = (n) => Math.round(n * 10) / 10;
const delta = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null;
const pct = (n, d) => d > 0 && n !== null ? round(100 * n / d) : null;
const number = (v) => v == null || !Number.isFinite(Number(v)) ? null : Number(v);

export function parseCpu(s) {
  const line = s?.split('\n').find(l => /^cpu\s/.test(l));
  if (!line) return null;
  const a = line.trim().split(/\s+/).slice(1,9).map(Number);
  if (a.length !== 8 || a.some(v => !Number.isFinite(v))) return null;
  return { total:a.reduce((x,y)=>x+y,0), busy:a[0]+a[1]+a[2]+a[5]+a[6], idle:a[3], io:a[4], steal:a[7] };
}
export function cpuDelta(a,b) {
  if (!a || !b) return null;
  const t=delta(a.total,b.total);
  if (!t) return null;
  return {busy_pct:pct(delta(a.busy,b.busy),t), idle_pct:pct(delta(a.idle,b.idle),t),
    iowait_pct:pct(delta(a.io,b.io),t), steal_pct:pct(delta(a.steal,b.steal),t)};
}
export function parseDisk(s, names) {
  const m = new Map();
  for (const l of (s??'').split('\n')) {
    const a=l.trim().split(/\s+/);
    if (a.length<14 || !names.has(a[2])) continue;
    const n=[a[3],a[6],a[7],a[10],a[12]].map(Number);
    if(n.every(Number.isFinite)) m.set(a[2], {reads:n[0],readMs:n[1],writes:n[2],writeMs:n[3],busyMs:n[4]});
  }
  return m;
}
export function diskDelta(a,b,elapsedMs) {
  let maxAwait=null,maxBusy=null,ops=0,observed=0;
  for(const [k,v] of b) {
    const p=a.get(k); if(!p) continue;
    const vals=['reads','writes','readMs','writeMs','busyMs'].map(x=>delta(p[x],v[x]));
    if(vals.some(x=>x===null)) continue;
    observed++;
    const [r,w,rm,wm,busy]=vals; ops+=r+w;
    if(r+w>0) maxAwait=Math.max(maxAwait??0,(rm+wm)/(r+w));
    if(elapsedMs>0) maxBusy=Math.max(maxBusy??0,Math.min(100,busy/elapsedMs*100));
  }
  return observed?{ops, max_await_ms:maxAwait===null?null:round(maxAwait),
    max_busy_pct:maxBusy===null?null:round(maxBusy)}:null;
}
function pairs(s) {
  return Object.fromEntries((s??'').split('\n').map(l=>l.trim().split(/\s+/)).filter(x=>x.length===2).map(([k,v])=>[k,number(v)]));
}
export function cgroupDelta(a,b) {
  const n=delta(a?.nr_throttled,b?.nr_throttled), u=delta(a?.throttled_usec,b?.throttled_usec);
  return n===null||u===null?null:{throttled_periods:n,throttled_ms:round(u/1000)};
}
function pressure(s) {
  const m=s?.match(/^some\s+avg10=(\d+(?:\.\d+)?)/m);
  return m?Number(m[1]):null;
}
function memAvailable(s) {
  const m=s?.match(/^MemAvailable:\s+(\d+)\s+kB/m);
  return m?round(Number(m[1])/1024):null;
}
function host() {
  let names=new Set();
  try { names=new Set(readdirSync('/sys/block').filter(x=>/^(?:sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(x))); } catch {}
  return {time:performance.now(),cpu:parseCpu(read('/proc/stat')),disk:parseDisk(read('/proc/diskstats'),names),
    cg:pairs(read('/sys/fs/cgroup/system.slice/pzd-staging.service/cpu.stat')),
    mem:memAvailable(read('/proc/meminfo')), cpuPsi:pressure(read('/proc/pressure/cpu')),
    ioPsi:pressure(read('/proc/pressure/io')), memPsi:pressure(read('/proc/pressure/memory'))};
}
export function stagingDbUrl(config) {
  const line=config?.split(/\r?\n/).find(x=>/^PZD_STAGING_DATABASE_URL=/.test(x));
  if (!line) throw Error('STAGING_DB_CONFIG_UNAVAILABLE');
  let v=line.slice('PZD_STAGING_DATABASE_URL='.length).trim();
  if ((v.startsWith('"')&&v.endsWith('"'))||(v.startsWith("'")&&v.endsWith("'"))) v=v.slice(1,-1);
  let url; try { url=new URL(v); } catch { throw Error('STAGING_DB_CONFIG_INVALID'); }
  if (!['postgres:','postgresql:'].includes(url.protocol) ||
      !['127.0.0.1','localhost'].includes(url.hostname) || url.pathname!=='/pzd_staging' ||
      url.search || url.hash) throw Error('STAGING_DB_TARGET_REFUSED');
  return v;
}
const SQL = `
WITH a AS (
  SELECT state, wait_event_type, wait_event
    FROM pg_stat_activity WHERE datname = current_database()
      AND pid <> pg_backend_pid() AND backend_type='client backend'
), w AS (
 SELECT count(*)::int AS sessions,
   count(*) FILTER(WHERE state IS NULL)::int AS visibility_unknown,
   count(*) FILTER(WHERE state='active')::int AS active,
   count(*) FILTER(WHERE state='active' AND wait_event_type IS NULL)::int AS active_no_wait,
   count(*) FILTER(WHERE state='active' AND wait_event_type='Lock')::int AS lock_wait,
   count(*) FILTER(WHERE state='active' AND wait_event_type='LWLock')::int AS lwlock_wait,
   count(*) FILTER(WHERE state='active' AND wait_event_type='IO')::int AS io_wait,
   count(*) FILTER(WHERE state='active' AND wait_event IN ('WALSync','WALWrite','WALInitSync','WALInitWrite'))::int AS wal_wait,
   count(*) FILTER(WHERE state='active' AND wait_event IN ('DataFileRead','DataFileWrite','DataFileExtend','DataFileSync'))::int AS datafile_wait,
   count(*) FILTER(WHERE state='idle in transaction')::int AS idle_in_tx
 FROM a
)
SELECT w.*, d.blks_read, d.blks_hit, d.blk_read_time, d.blk_write_time,
       d.temp_bytes, d.deadlocks, d.stats_reset::text AS reset_marker,
       current_setting('track_io_timing')='on' AS io_timing
  FROM w CROSS JOIN pg_stat_database d WHERE d.datname=current_database()`;
const WAIT_FIELDS=['sessions','visibility_unknown','active','active_no_wait','lock_wait','lwlock_wait','io_wait','wal_wait','datafile_wait','idle_in_tx'];
export function pgSample(row, prev, queryMs) {
  if(!row) return null;
  const result={query_ms:round(queryMs),io_timing:row.io_timing===true};
  for(const k of WAIT_FIELDS) result[k]=number(row[k]);
  for(const k of ['blks_read','blks_hit','temp_bytes','deadlocks','blk_read_time','blk_write_time']){
    const valid=prev && row.reset_marker===prev.reset_marker && (!k.endsWith('_time') || row.io_timing===true && prev.io_timing===true);
    result[k+'_delta']=valid?delta(number(prev[k]),number(row[k])):null;
  }
  return result;
}
function percentile(a,p) {const v=a.filter(Number.isFinite).sort((x,y)=>x-y); return v.length?v[Math.ceil(v.length*p)-1]:null;}
export function summarize(rows) {
  const summary={samples:rows.length,pg_samples:rows.filter(r=>r.pg).length};
  const fields={
    host_steal_pct:r=>r.cpu?.steal_pct,host_busy_pct:r=>r.cpu?.busy_pct,
    host_iowait_pct:r=>r.cpu?.iowait_pct,host_disk_await_ms:r=>r.disk?.max_await_ms,
    staging_throttle_ms:r=>r.cgroup?.throttled_ms,pg_query_ms:r=>r.pg?.query_ms,
    pg_lock_wait:r=>r.pg?.lock_wait,pg_lwlock_wait:r=>r.pg?.lwlock_wait,
    pg_io_wait:r=>r.pg?.io_wait,pg_wal_wait:r=>r.pg?.wal_wait,pg_visibility_unknown:r=>r.pg?.visibility_unknown};
  for(const [k,f] of Object.entries(fields)){const a=rows.map(f);summary[k]={p50:percentile(a,.5),p95:percentile(a,.95),max:percentile(a,1)};}
  return summary;
}
// Aggregate only POST tournament_command durations in the capture window.
// Absolute request timestamps, request IDs, user IDs and payloads stay on host.
export function bucketMoves(lines, startMs, endMs) {
  const buckets=new Map();
  for(const line of lines) {
    let e;try{e=JSON.parse(line);}catch{continue;}
    if(!e || e.code!=='http_completed' || e.route!=='tournament_command' || e.method!=='POST')continue;
    const t=Date.parse(e.timestamp), ms=number(e.durationMs);
    if(!Number.isFinite(t)||t<startMs||t>endMs||ms===null||ms<0)continue;
    const second=Math.floor((t-startMs)/1000);
    const b=buckets.get(second)??{second,completed:0,slow_over_1000_ms:0,max_ms:0};
    b.completed++;if(ms>1000)b.slow_over_1000_ms++;b.max_ms=Math.max(b.max_ms,ms);
    buckets.set(second,b);
  }
  return [...buckets.values()].sort((a,b)=>a.second-b.second);
}
function logTail(path) {
  let fd;
  try {
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    const st=fstatSync(fd); if(!st.isFile())return null;
    const size=Math.min(st.size,1024*1024), buf=Buffer.alloc(size), start=st.size-size;
    const n=readSync(fd,buf,0,size,start);
    const lines=buf.subarray(0,n).toString('utf8').split('\n');
    if(start>0)lines.shift();
    return {lines,truncated:start>0};
  } catch { return null; }
  finally {if(fd!==undefined)closeSync(fd);}
}

async function main() {
  const duration=300_000, step=1000, rows=[];
  let client=null, pgReady=false, prevPg=null;
  try {
    const url=stagingDbUrl(read('/home/pzd-staging/pzd-staging/staging.env'));
    const {default:pg}=await import('pg');
    client=new pg.Client({connectionString:url,connectionTimeoutMillis:3000,query_timeout:3000,
      options:'-c default_transaction_read_only=on -c statement_timeout=2000',
      application_name:'pzd-staging-latency-sampler'});
    client.on('error',()=>{pgReady=false;});
    await client.connect();
    const check=await client.query("SELECT current_database()='pzd_staging' AS staging,current_setting('transaction_read_only')='on' AS readonly,current_setting('server_version_num')::int BETWEEN 180000 AND 189999 AS pg18");
    pgReady=check.rows[0]?.staging===true && check.rows[0]?.readonly===true && check.rows[0]?.pg18===true;
  } catch { pgReady=false; }
  let prev=host();const start=performance.now(), startWall=Date.now(), utc=new Date(startWall).toISOString();
  console.log('CAPTURE_START '+JSON.stringify({utc,duration_seconds:300,sample_interval_ms:1000,pg_available:pgReady,host_scope:'aggregate',db_scope:'pzd_staging',read_only:true}));
  const deadline=start+duration;
  let target=start+step;
  try {
    while(target<=deadline) {
      await sleep(Math.max(0,target-performance.now()));
      const now=host(); const elapsed=now.time-prev.time;
      let ps=null,pgError=false;
      if(pgReady){
        const q=performance.now();
        try {const r=await client.query(SQL);const row=r.rows[0];ps=pgSample(row,prevPg,performance.now()-q);prevPg=row;}
        catch {pgError=true;prevPg=null;}
      }
      const row={elapsed_ms:Math.round(now.time-start),interval_ms:Math.round(elapsed),
        cpu:cpuDelta(prev.cpu,now.cpu),disk:diskDelta(prev.disk,now.disk,elapsed),
        cgroup:cgroupDelta(prev.cg,now.cg),mem_available_mib:now.mem,
        psi_avg10_pct:{cpu:now.cpuPsi,io:now.ioPsi,memory:now.memPsi},pg:ps,pg_error:pgError};
      rows.push(row);console.log('SAMPLE '+JSON.stringify(row));prev=now;
      target=start+(Math.floor((performance.now()-start)/step)+1)*step;
    }
  } finally { if(client) await client.end().catch(()=>{}); }
  const endWall=Date.now();
  const base='/home/pzd-staging/pzd-staging/http-diagnostics.log';
  const logs=[logTail(base+'.1'),logTail(base)].filter(Boolean);
  if(logs.length) {
    const buckets=bucketMoves(logs.flatMap(x=>x.lines),startWall,endWall);
    for(const b of buckets)console.log('MOVE_BUCKET '+JSON.stringify(b));
    console.log('MOVE_BUCKET_SUMMARY '+JSON.stringify({buckets:buckets.length,completed:buckets.reduce((n,b)=>n+b.completed,0),bounded_tail_truncated:logs.some(x=>x.truncated),note:'aggregate staging commands; completion-second buckets; correlate individual device with report mode'}));
  } else console.log('MOVE_BUCKET_UNAVAILABLE');
  const summary=summarize(rows);
  console.log('SUMMARY '+JSON.stringify(summary));
  if(!rows.length || summary.pg_samples!==rows.length || rows.some(r=>r.cpu===null || r.disk===null))
    {console.log('CAPTURE_PARTIAL: unavailable or incomplete host/DB samples');process.exitCode=1;}
  else console.log('CAPTURE_COMPLETE');
}
if(process.argv[1]==='-') main().catch(()=>{console.log('CAPTURE_FAILED: sanitized collector failure');process.exitCode=1;});
