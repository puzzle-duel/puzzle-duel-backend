import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, lstat, writeFile, symlink, link, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpWindow, PerformanceFile, StagingPerformanceMonitor, LATENCY_BUCKETS_MS, ROUTE_GROUPS,
  parseHostCpu, hostCpuDelta, parseMemory, postgresCpuPath, PERFORMANCE_RETENTION_MS } from '../../src/diagnostics/staging-performance-monitor.mts';

test('fixed histogram aggregates only approved categories, status counts and bounded bins', () => {
  const w = new HttpWindow();
  w.record('league_summit', 200, 2);
  w.record('league_standings', 503, 300, 'VERIFICATION_QUEUE_BUSY');
  w.record('wombo_replay', 429, 130000, 'WOMBO_QUEUE_BUSY');
  w.record('some-secret-player-id', 200, 4);
  w.record('tournament_command', 500, NaN);
  const r = w.take();
  assert.deepEqual(Object.keys(r), [...ROUTE_GROUPS]);
  assert.equal(r.all.count, 4);
  assert.equal(r.all.clientErrors, 1);
  assert.equal(r.all.serverErrors, 1);
  assert.equal(r.all.busy, 2);
  assert.equal(r.other.count, 1);
  assert.equal(r.wombo_replay.bins[LATENCY_BUCKETS_MS.length], 1);
  assert.equal(r.league_summit.bins[1], 1);
  assert.equal(r.all.bins.reduce((sum,n) => sum+n,0), 4);
  assert.equal(w.take().all.count, 0);
  assert.doesNotMatch(JSON.stringify(r), /secret-player/);
});

test('two private files only, size rotation, restart day recovery and expired cleanup', async () => {
  const d = await mkdtemp(join(tmpdir(),'pzd-perf-'));
  try {
    const p = join(d,'test.jsonl'), now = Date.now();
    const record = (atMs: number) => ({ atMs, value: 'a'.repeat(40) });
    const writer = new PerformanceFile(p, 180);
    for (let i=0;i<12;i++) await writer.append(record(now), now);
    for (const f of [p,p+'.1']) {
      const s = await lstat(f); assert.ok(s.size <= 180); assert.equal(s.mode & 0o077,0);
      const lines = (await readFile(f,'utf8')).trim().split('\n');
      assert.ok(lines.length > 0); for (const l of lines) JSON.parse(l);
    }
    const nextDay = now + 86_400_000;
    await new PerformanceFile(p,180).append(record(nextDay),nextDay);
    assert.equal((await readFile(p,'utf8')).trim().split('\n').length,1);
    const stale = new Date(nextDay-PERFORMANCE_RETENTION_MS-1000);
    await utimes(p+'.1',stale,stale);
    await new PerformanceFile(p,180).append(record(nextDay),nextDay);
    await assert.rejects(lstat(p+'.1'), { code:'ENOENT' });
  } finally { await rm(d,{recursive:true,force:true}); }
});

test('unsafe symlink, hardlink and public mode never overwritten', async () => {
  const d = await mkdtemp(join(tmpdir(),'pzd-perf-'));
  try {
    const p=join(d,'test.jsonl'), target=join(d,'untouched');
    await writeFile(target,'sentinel',{mode:0o600});
    await symlink(target,p);
    await assert.rejects(new PerformanceFile(p).append({atMs:Date.now()}), /UNSAFE/);
    await rm(p); await link(target,p);
    await assert.rejects(new PerformanceFile(p).append({atMs:Date.now()}), /UNSAFE/);
    await rm(p); await writeFile(p,'public',{mode:0o644});
    await assert.rejects(new PerformanceFile(p).append({atMs:Date.now()}), /UNSAFE/);
    assert.equal(await readFile(target,'utf8'),'sentinel');
    assert.equal(await readFile(p,'utf8'),'public');
  } finally { await rm(d,{recursive:true,force:true}); }
});

test('Linux host counters respect reset/unavailable and dedicated PostgreSQL scope', () => {
  const a=parseHostCpu('cpu 1 2 3 4 5 6 7 8 99 99\n'), b=parseHostCpu('cpu 11 2 3 14 7 6 7 10 99 99\n');
  assert.deepEqual(hostCpuDelta(a,b),{busyPct:41.7,ioWaitPct:8.3,stealPct:8.3});
  assert.equal(hostCpuDelta(b,a),null);
  assert.equal(parseHostCpu('bad'),null);
  assert.deepEqual(parseMemory('MemTotal: 4096 kB\nMemAvailable: 2048 kB'),{usedPct:50,availableMiB:2});
  assert.equal(parseMemory('MemTotal: 10 kB'),null);
  assert.equal(postgresCpuPath('0::/system.slice/postgresql@18-main.service\n'),'/sys/fs/cgroup/system.slice/postgresql@18-main.service/cpu.stat');
  assert.equal(postgresCpuPath('0::/system.slice/system-postgresql.slice/postgresql@18-main.service\n'),'/sys/fs/cgroup/system.slice/system-postgresql.slice/postgresql@18-main.service/cpu.stat');
  for (const s of ['0::/','0::/system.slice/pzd-staging.service','0::/../../postgresql.service','1:cpu:/system.slice/postgresql.service'])
    assert.equal(postgresCpuPath(s),null);
});

test('actual writer sample is aggregate only and queue measurements keep their own timestamp', async () => {
  const d=await mkdtemp(join(tmpdir(),'pzd-perf-'));
  try {
    const api=new StagingPerformanceMonitor('api',() => ({total:3,idle:1,waiting:0}),d);
    const worker=new StagingPerformanceMonitor('worker',undefined,d,0.25);
    api.recordHttp('league_summit',200,9);
    worker.recordQueue('ranked',7,1234);
    worker.recordQueue('wombo',0,0,1);
    worker.recordWorker('job_finished',12.5,20);
    worker.recordWorker('job_failed',5,10);
    await api['sample'](); await worker['sample']();
    const a=JSON.parse(await readFile(join(d,'performance-api.jsonl'),'utf8'));
    const w=JSON.parse(await readFile(join(d,'performance-worker.jsonl'),'utf8'));
    assert.equal(a.http.league_summit.count,1);
    assert.equal(a.pgCpuPctOneCore,null);
    assert.equal(a.pool.total,3);
    assert.equal(w.queues.ranked.pending,7);
    assert.ok(w.queues.ranked.sampledAtMs<=w.atMs);
    assert.equal(w.queues.wombo.openUploads,1);
    assert.equal(w.quotaCores,0.25);
    assert.deepEqual(w.work,{finished:1,failed:1,queueUnavailable:0,cpuMs:17.5,elapsedMs:30});
    worker.invalidateQueues();
    await worker['sample']();
    const latest=JSON.parse((await readFile(join(d,'performance-worker.jsonl'),'utf8')).trim().split('\n').at(-1)!);
    assert.deepEqual(latest.queues,{});
    assert.equal(latest.work.finished,0);
    api.start(); worker.start(); await api.stop(); await worker.stop();
  } finally { await rm(d,{recursive:true,force:true}); }
});
