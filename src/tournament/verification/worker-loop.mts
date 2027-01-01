/**
 * Dedicated worker loop foundation; not an executable/runtime wiring.
 * One leased job at a time, one successful replay per evidence in normal flow.
 * Handler MUST replay durable sealed evidence and atomically finalize via the
 * authoritative publisher or rejection transaction. Never use client score.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { cpuCooldownMs, DEFAULT_CPU_FRACTION } from './cpu-budget.mts';
import type { VerificationLease } from './verification-queue.mts';

export interface VerificationWorkerPort<Lease=VerificationLease> {
  claim(): Promise<Lease | null>;
  /** Return only after authoritative transaction has committed; throw otherwise. */
  verifyAndFinalize(lease: Lease): Promise<void>;
  retry(lease: Lease): Promise<boolean>;
  /** Structured bounded metrics only; no receipt, identity, transcript or error text. */
  report(event: 'job_finished' | 'job_failed' | 'queue_unavailable', cpuMs: number, elapsedMs: number): void;
}
export type WorkerOptions = Readonly<{
  signal: AbortSignal;
  cpuFraction?: number;
  pollMs?: number;
}>;
function usageMs(start: NodeJS.CpuUsage): number {
  const usage = process.cpuUsage(start);
  return (usage.user + usage.system) / 1_000;
}
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  try { await sleep(ms, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
}
export async function runVerificationWorker<Lease=VerificationLease>(port: VerificationWorkerPort<Lease>, options: WorkerOptions): Promise<void> {
  const fraction = options.cpuFraction ?? DEFAULT_CPU_FRACTION;
  const pollMs = options.pollMs ?? 1_000;
  cpuCooldownMs(0, 0, fraction);
  if (!Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > 60_000) throw new Error('VERIFICATION_POLL_INVALID');
  while (!options.signal.aborted) {
    const start = process.cpuUsage();
    const wallStart = performance.now();
    let lease: Lease | null;
    try { lease = await port.claim(); }
    catch {
      port.report('queue_unavailable', usageMs(start), performance.now() - wallStart);
      await pause(Math.max(pollMs, cpuCooldownMs(usageMs(start), performance.now() - wallStart, fraction)), options.signal);
      continue;
    }
    if (!lease) {
      await pause(Math.max(pollMs, cpuCooldownMs(usageMs(start), performance.now() - wallStart, fraction)), options.signal);
      continue;
    }
    // Once claimed, finish or return it even during graceful shutdown. A killed
    // process leaves a durable expired lease; a stale finalizer rolls back.
    let outcome: 'job_finished' | 'job_failed' = 'job_finished';
    try { await port.verifyAndFinalize(lease); }
    catch {
      outcome = 'job_failed';
      try { await port.retry(lease); }
      catch { /* Durable lease expiry is the recovery path. */ }
    }
    const used = usageMs(start);
    const elapsed = performance.now() - wallStart;
    port.report(outcome, used, elapsed);
    await pause(cpuCooldownMs(used, elapsed, fraction), options.signal);
  }
}

