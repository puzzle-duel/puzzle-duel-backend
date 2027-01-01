/**
 * Process-local pacing for automatic league settlement retries. It does not
 * change the UTC cutoff, the due-week query, or the trusted FINAL transaction.
 * No permanent suppression: a still-OPEN week is retried after at most 15 min
 * (plus the ordinary scheduler tick); restart begins with a fresh attempt.
 */
const INITIAL_MS = 120_000;
const MAX_MS = 900_000;

export class LeagueSettlementRetrySchedule {
  readonly #entries = new Map<string, { delayMs: number; nextAt: number }>();
  readonly #now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  isReady(weekStart: string): boolean {
    const entry = this.#entries.get(weekStart);
    return entry === undefined || this.#now() >= entry.nextAt;
  }

  failed(weekStart: string): void {
    const old = this.#entries.get(weekStart);
    const delayMs = old === undefined ? INITIAL_MS : Math.min(MAX_MS, old.delayMs * 2);
    this.#entries.set(weekStart, { delayMs, nextAt: this.#now() + delayMs });
  }

  succeeded(weekStart: string): void {
    this.#entries.delete(weekStart);
  }

  retain(openWeeks: readonly string[]): void {
    const open = new Set(openWeeks);
    for (const week of this.#entries.keys()) if (!open.has(week)) this.#entries.delete(week);
  }
}
