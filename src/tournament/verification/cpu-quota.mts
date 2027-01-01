/** Effective cgroup v2 CPU bandwidth in cores. Fail closed for an unbounded,
 * absent or malformed quota; process.cpuUsage pacing is not a hard OS cap. */
export function assertVerificationCpuQuota(cpuMax:string,maximumCores=0.25):number{
  if(!Number.isFinite(maximumCores)||maximumCores<=0||maximumCores>1)
    throw new Error('VERIFICATION_CPU_QUOTA_INVALID');
  const match=/^([1-9][0-9]*) ([1-9][0-9]*)$/.exec(cpuMax.trim());
  if(!match)throw new Error('VERIFICATION_CPU_QUOTA_REQUIRED');
  const quota=Number(match[1]),period=Number(match[2]);
  if(!Number.isSafeInteger(quota)||!Number.isSafeInteger(period)||quota/period>maximumCores)
    throw new Error('VERIFICATION_CPU_QUOTA_EXCEEDED');
  return quota/period;
}
