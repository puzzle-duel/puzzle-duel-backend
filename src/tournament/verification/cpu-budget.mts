/** Cooperative CPU pacing for a dedicated (not HTTP) Node process.
 * Not a hard scheduler quota; deployment must separately enforce an OS quota.
 */
export const DEFAULT_CPU_FRACTION = 0.25;
export function cpuCooldownMs(cpuMs: number, elapsedMs: number, fraction = DEFAULT_CPU_FRACTION): number {
  if (!Number.isFinite(cpuMs) || cpuMs < 0 || !Number.isFinite(elapsedMs) || elapsedMs < 0
    || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
    throw new Error('VERIFICATION_CPU_BUDGET_INVALID');
  }
  return Math.max(0, Math.ceil(cpuMs / fraction - elapsedMs));
}
