// Staging operational aggregates only. No request IDs, player data, SQL,
// payloads, URLs, or raw error messages. One writer per service.
import { constants } from 'node:fs';
import { lstat, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';

export const PERFORMANCE_FILE_BYTES = 4 * 1024 * 1024;
export const PERFORMANCE_RETENTION_MS = 48 * 60 * 60 * 1000;
export const PERFORMANCE_INTERVAL_MS = 10_000;
export const LATENCY_BUCKETS_MS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 30000, 120000] as const;
export const ROUTE_GROUPS = ['all', 'league_standings', 'league_summit', 'tournament_command', 'tournament_other', 'wombo_replay', 'other'] as const;
type RouteGroup = typeof ROUTE_GROUPS[number];
type Service = 'api' | 'worker';
const ROOT = '/home/pzd-staging/pzd-staging';
const round = (n: number) => Math.round(n * 10) / 10;
const validNumber = (n: number) => Number.isFinite(n) && n >= 0;

function emptyBucket() {
  return { count: 0, clientErrors: 0, serverErrors: 0, busy: 0,
    bins: new Array<number>(LATENCY_BUCKETS_MS.length + 1).fill(0) };
}
export class HttpWindow {
  private groups = this.empty();
  private empty() {
    return Object.fromEntries(ROUTE_GROUPS.map(k => [k, emptyBucket()])) as Record<RouteGroup, ReturnType<typeof emptyBucket>>;
  }
  record(route: string | undefined, status: number | null, durationMs: number, errorCode?: string) {
    if (!validNumber(durationMs) || status === null || !Number.isInteger(status) || status < 100 || status > 599) return;
    const group: RouteGroup = route === 'league_standings' || route === 'league_summit' ||
      route === 'tournament_command' || route === 'wombo_replay' ? route :
      route?.startsWith('tournament_') ? 'tournament_other' : 'other';
    const index = LATENCY_BUCKETS_MS.findIndex(bound => durationMs <= bound);
    for (const key of ['all', group] as const) {
      const b = this.groups[key];
      b.count++;
      if (status >= 400 && status < 500) b.clientErrors++;
      if (status >= 500) b.serverErrors++;
      if (errorCode === 'VERIFICATION_QUEUE_BUSY' || errorCode === 'WOMBO_QUEUE_BUSY') b.busy++;
      const bin = index < 0 ? LATENCY_BUCKETS_MS.length : index;
      b.bins[bin] = (b.bins[bin] ?? 0) + 1;
    }
  }
  take() { const result = this.groups; this.groups = this.empty(); return result; }
}

async function privateFile(path: string) {
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (info && (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid()))) throw new Error('UNSAFE_PERFORMANCE_FILE');
  return info;
}

// Daily or size rotation, at most two files per service. On restart, recover
// the first record's day, not the last modification date. A stopped service
// cannot prune files; the Inspector independently enforces the 48h read limit.
export class PerformanceFile {
  private day: number | null = null;
  private readonly path: string;
  private readonly limit: number;
  constructor(path: string, limit = PERFORMANCE_FILE_BYTES) {
    this.path = path; this.limit = limit;
  }
  async append(record: object, now = Date.now()) {
    const line = JSON.stringify(record) + '\n';
    const bytes = Buffer.byteLength(line);
    if (bytes > this.limit || bytes > 16 * 1024) throw new Error('PERFORMANCE_RECORD_TOO_LARGE');
    const old = this.path + '.1';
    const rotated = await privateFile(old);
    if (rotated && (rotated.size > this.limit || now - rotated.mtimeMs > PERFORMANCE_RETENTION_MS)) await unlink(old);
    const current = await privateFile(this.path);
    const day = Math.floor(now / 86_400_000);
    if (current && this.day === null && current.size > 0) {
      const fd = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const buf = Buffer.alloc(16 * 1024);
        const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
        const first = buf.subarray(0, bytesRead).toString('utf8').split('\n')[0] ?? '';
        try {
          const ts = JSON.parse(first).atMs;
          if (typeof ts === 'number' && Number.isSafeInteger(ts) && ts >= 0 && ts <= now) this.day = Math.floor(ts / 86_400_000);
        } catch { /* unknown first record: rotate */ }
      } finally { await fd.close(); }
    }
    if (current && current.size > 0 && (this.day !== day || current.size + bytes > this.limit)) {
      // Do not preserve a preexisting oversized or expired active segment.
      if (current.size > this.limit || now - current.mtimeMs > PERFORMANCE_RETENTION_MS) await unlink(this.path);
      else await rename(this.path, old);
    }
    const fd = await open(this.path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const s = await fd.stat();
      if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o077) !== 0 ||
          (process.getuid && s.uid !== process.getuid()) || s.size + bytes > this.limit) throw new Error('UNSAFE_PERFORMANCE_FILE');
      await fd.writeFile(line);
      this.day = day;
    } finally { await fd.close(); }
  }
}

const read = (path: string) => readFile(path, 'utf8').catch(() => null);
export function parseHostCpu(input: string | null) {
  const line = input?.match(/^cpu\s+([^\n]+)/m)?.[1];
  const a = line?.trim().split(/\s+/).slice(0, 8).map(Number);
  if (!a || a.length !== 8 || a.some(n => !validNumber(n))) return null;
  const [user=0,nice=0,system=0,idle=0,io=0,irq=0,softirq=0,steal=0] = a;
  return { total: a.reduce((x,y) => x+y,0), busy: user+nice+system+irq+softirq, idle, io, steal };
}
export function hostCpuDelta(a: ReturnType<typeof parseHostCpu>, b: ReturnType<typeof parseHostCpu>) {
  if (!a || !b || b.total <= a.total || b.busy < a.busy || b.io < a.io || b.steal < a.steal) return null;
  const pct = (x: number) => round(100*x/(b.total-a.total));
  return { busyPct: pct(b.busy-a.busy), ioWaitPct: pct(b.io-a.io), stealPct: pct(b.steal-a.steal) };
}
export function parseMemory(input: string | null) {
  const total = Number(input?.match(/^MemTotal:\s+(\d+)\s+kB/m)?.[1]);
  const available = Number(input?.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1]);
  return total > 0 && validNumber(available) && available <= total ?
    { usedPct: round(100*(total-available)/total), availableMiB: round(available/1024) } : null;
}
// Fail closed if PG is not in an identifiable dedicated systemd service.
// The counter measures the whole PostgreSQL service/cluster, NOT a database.
export function postgresCpuPath(input: string | null) {
  const path = input?.match(/^0::(\/[^\n]+)$/m)?.[1];
  if (!path || !/^\/system\.slice\/(?:system-postgresql\.slice\/)?postgresql(?:@[a-zA-Z0-9_.-]+)?\.service$/.test(path)) return null;
  return '/sys/fs/cgroup' + path + '/cpu.stat';
}
async function pgCounter(path: string | null) {
  if (!path) return null;
  try {
    const [s, data] = await Promise.all([stat(path), read(path)]);
    const usage = Number(data?.match(/^usage_usec\s+(\d+)$/m)?.[1]);
    return validNumber(usage) ? { id: s.ino, usage } : null;
  } catch { return null; }
}
type Queue = { pending: number; oldestMs: number; openUploads?: number; sampledAtMs: number };
const workWindow = () => ({ finished: 0, failed: 0, queueUnavailable: 0, cpuMs: 0, elapsedMs: 0 });

export class StagingPerformanceMonitor {
  private writer: PerformanceFile;
  private http = new HttpWindow();
  private queues: Partial<Record<'ranked' | 'wombo', Queue>> = {};
  private work = workWindow();
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private pgPath: string | null = null;
  private priorPg: Awaited<ReturnType<typeof pgCounter>> = null;
  private priorHost: ReturnType<typeof parseHostCpu> = null;
  private last = performance.now();
  private cpu = process.cpuUsage();
  private readonly service: Service;
  private readonly poolState: (() => { total: number; idle: number; waiting: number }) | undefined;
  private readonly quotaCores: number | undefined;
  constructor(service: Service, poolState?: () => { total: number; idle: number; waiting: number },
    root = ROOT, quotaCores?: number) {
    this.service = service; this.poolState = poolState; this.quotaCores = quotaCores;
    this.writer = new PerformanceFile(join(root, 'performance-' + service + '.jsonl'));
  }
  async identifyPostgres(pid: number) {
    if (this.service !== 'api' || !Number.isSafeInteger(pid) || pid <= 1) return;
    const [comm, cgroup] = await Promise.all([read('/proc/'+pid+'/comm'), read('/proc/'+pid+'/cgroup')]);
    if (comm?.trim() === 'postgres') this.pgPath = postgresCpuPath(cgroup);
  }
  recordHttp(route: string | undefined, status: number | null, durationMs: number, errorCode?: string) {
    this.http.record(route, status, durationMs, errorCode);
  }
  recordQueue(kind: 'ranked' | 'wombo', pending: number, oldestMs: number, openUploads?: number) {
    if (![pending, oldestMs, ...(openUploads === undefined ? [] : [openUploads])].every(n => Number.isSafeInteger(n) && n >= 0)) {
      delete this.queues[kind]; return;
    }
    this.queues[kind] = { pending, oldestMs, openUploads, sampledAtMs: Date.now() };
  }
  invalidateQueues() { this.queues = {}; }
  recordWorker(event: string, cpuMs: number, elapsedMs: number) {
    if (!validNumber(cpuMs) || !validNumber(elapsedMs)) return;
    if (event === 'job_finished') this.work.finished++;
    else if (event === 'job_failed') this.work.failed++;
    else if (event === 'queue_unavailable') this.work.queueUnavailable++;
    else return;
    this.work.cpuMs += cpuMs; this.work.elapsedMs += elapsedMs;
  }
  start() {
    if (this.timer) return;
    this.last = performance.now(); this.cpu = process.cpuUsage();
    this.timer = setInterval(() => {
      // Never queue samples behind slow filesystem I/O or block gameplay.
      if (this.inFlight) return;
      this.inFlight = this.sample().catch(() => {}).finally(() => { this.inFlight = undefined; });
    }, PERFORMANCE_INTERVAL_MS);
    this.timer.unref();
  }
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }
  private async sample() {
    const [host, mem, pg] = await Promise.all([
      this.service === 'api' ? read('/proc/stat') : null,
      this.service === 'api' ? read('/proc/meminfo') : null,
      pgCounter(this.pgPath),
    ]);
    const now = Date.now(), mono = performance.now(), elapsed = mono-this.last;
    if (elapsed <= 0) return;
    const cpu = process.cpuUsage();
    const processCpuPctOneCore = round((cpu.user+cpu.system-this.cpu.user-this.cpu.system)/(elapsed*10));
    const pgCpuPctOneCore = pg && this.priorPg && pg.id === this.priorPg.id && pg.usage >= this.priorPg.usage ?
      round((pg.usage-this.priorPg.usage)/(elapsed*10)) : null;
    const currentHost = parseHostCpu(host);
    const hostCpu = hostCpuDelta(this.priorHost,currentHost);
    this.last = mono; this.cpu = cpu; this.priorPg = pg; this.priorHost = currentHost;
    const work = this.work; this.work = workWindow();
    await this.writer.append({ version: 1, service: this.service, atMs: now, intervalMs: Math.round(elapsed),
      processCpuPctOneCore, rssMiB: round(process.memoryUsage.rss()/1048576),
      ...(this.service === 'api' ? { hostCpu, memory: parseMemory(mem), pgCpuPctOneCore,
        pool: this.poolState?.(), http: this.http.take() } : { queues: { ...this.queues }, quotaCores: this.quotaCores,
        work: { ...work, cpuMs: round(work.cpuMs), elapsedMs: round(work.elapsedMs) } }) }, now);
  }
}
