/** PZD-79 staging-only worker configuration. No service start, DB write, or
 * key generation on import; actual process/runtime checks cannot be overridden. */
import { constants,openSync,fstatSync,readFileSync,readSync,closeSync } from 'node:fs';
import { isAbsolute,join } from 'node:path';
import { CertificateKeyPolicy,type CertificateKeyConfig } from '../results/certificate-key-policy.mts';
import { assertVerificationCpuQuota } from './cpu-quota.mts';

const forbidden=(env:NodeJS.ProcessEnv)=>['production','prod'].includes(env.NODE_ENV??'') ||
  ['production','prod'].includes(env.PZD_RUNTIME_PROFILE??'');
export function assertStagingVerificationProfile(env:NodeJS.ProcessEnv=process.env):void {
  if(forbidden(process.env)||forbidden(env)||env.PZD_RUNTIME_PROFILE!=='staging'||
    env.PZD_STAGING_TOURNAMENT_ENABLED!=='true'||env.PZD_RANKED_HTTP_ENABLED==='true'||
    env.PZD_UAT_APPLY_MIGRATIONS==='1'||env.PZD_PLAYER_PROGRESSION_ENABLED!=='true'||
    ['PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED','PZD_STAGING_CERTIFICATE_SCHEMA_BRIDGE_ENABLED',
      'PZD_STAGING_ROTATION_SCHEMA_BRIDGE_ENABLED'].some(k=>env[k]==='true'))
    throw new Error('VERIFICATION_STAGING_PROFILE_REQUIRED');
}

/** Role/password are never printed. Prevent URL query parameters overriding
 * the pg startup role, search_path or database identity. */
export function parseVerificationWorkerDatabaseUrl(raw:string|undefined):string{
  if(!raw)throw new Error('VERIFICATION_DATABASE_CONFIG_INVALID');
  let url:URL;
  try{url=new URL(raw);}catch{throw new Error('VERIFICATION_DATABASE_CONFIG_INVALID');}
  if(!['postgresql:','postgres:'].includes(url.protocol)||
     !['127.0.0.1','localhost'].includes(url.hostname)||url.pathname!=='/pzd_staging'||
     url.username!=='pzd_staging_verification'||!url.password||url.search||url.hash)
    throw new Error('VERIFICATION_DATABASE_CONFIG_INVALID');
  return raw;
}

export function readVerificationKeyConfig(path:string|undefined,provenanceKey:string):
Readonly<{keys:readonly CertificateKeyConfig[]; activeKeyId:string}>{
  if(!path||!isAbsolute(path))throw new Error('VERIFICATION_KEY_FILE_INVALID');
  let fd:number|undefined;
  try{
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=fstatSync(fd);
    if(!stat.isFile()||(stat.mode&0o777)!==0o600||stat.uid!==process.getuid?.()||
       stat.size<1||stat.size>16_384)throw new Error('VERIFICATION_KEY_FILE_INVALID');
    const bytes=Buffer.alloc(16_385);
    let count=0;
    while(count<bytes.length){
      const n=readSync(fd,bytes,count,bytes.length-count,null);
      if(n===0)break;
      count+=n;
    }
    if(count<1||count>16_384||count!==stat.size)throw new Error('VERIFICATION_KEY_FILE_INVALID');
    let value:unknown;
    try{value=JSON.parse(bytes.subarray(0,count).toString('utf8'));}
    finally{bytes.fill(0);}
    if(!Array.isArray(value)||value.some(item=>!item||typeof item!=='object'||
      Object.keys(item).some(k=>!['id','state','secretHex'].includes(k))))
      throw new Error('VERIFICATION_KEY_FILE_INVALID');
    const keys=Object.freeze(value.map(item=>Object.freeze({...item}))) as readonly CertificateKeyConfig[];
    const policy=new CertificateKeyPolicy(keys,provenanceKey);
    return Object.freeze({keys,activeKeyId:policy.activeKeyId});
  }catch{
    // Do not propagate OS paths, JSON fragments, exception detail or key bytes.
    throw new Error('VERIFICATION_KEY_FILE_INVALID');
  }finally{if(fd!==undefined)closeSync(fd);}
}

/** In a container the cgroup path may be root; in a systemd user unit it
 * is usually the unit-specific slice. Never accept root cpu.max blindly. */
export function verificationCgroupCpuMaxPath(cgroupText:string):string{
  const v2=cgroupText.trim().split('\n').filter(line=>line.startsWith('0::'));
  if(v2.length!==1)throw new Error('VERIFICATION_CGROUP_REQUIRED');
  const relative=v2[0]!.slice(3);
  if(!relative.startsWith('/')||relative.includes('\\')||relative.includes('\0')||
    relative.split('/').some(part=>part==='..'||part==='.'))
    throw new Error('VERIFICATION_CGROUP_REQUIRED');
  return join('/sys/fs/cgroup',relative,'cpu.max');
}
export function readVerificationCpuQuota():number{
  try{
    const path=verificationCgroupCpuMaxPath(readFileSync('/proc/self/cgroup','utf8'));
    return assertVerificationCpuQuota(readFileSync(path,'utf8'));
  }catch{
    throw new Error('VERIFICATION_CPU_QUOTA_REQUIRED');
  }
}
