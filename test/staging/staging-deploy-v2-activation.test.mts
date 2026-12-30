import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';

const sha='a'.repeat(40);
const final='core-001.v3.celestial-flow.geometric.v2';
function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'pzd-deploy-v2-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const base=join(dir,'staging'),bin=join(dir,'bin'),previous=join(base,'releases','previous');
  mkdirSync(previous,{recursive:true});mkdirSync(bin);
  const current=join(base,'current'),envfile=join(base,'staging.env'),trace=join(dir,'trace');
  symlinkSync(previous,current);
  const original='PZD_RUNTIME_PROFILE=staging\nPZD_RANKED_CELESTIAL_FLOW_RULES=core-001.v3.celestial-flow.v1\nPZD_RANKED_CELESTIAL_FLOW_FROM_UTC_DATE=2026-12-07\n';
  writeFileSync(envfile,original,{mode:0o600});
  const archive=join(dir,'release.tgz');writeFileSync(archive,'fixture');
  const mocked={
    node:[
      '#!/usr/bin/env bash',
      'printf "node %s\\n" "$*" >> "$TRACE"',
      'case "$*" in',
      '  *"const current = celestialWeekStart"*) printf "2026-12-28 2027-01-04 2026-12-28\\n";;',
      '  *"console.log(celestialWeekStart"*) printf "2026-12-28\\n";;',
      '  *"--initialize-current-week"*) [[ "${FAIL_INIT:-}" != 1 ]];;',
      '  *"--confirm=PREPARE"*) [[ "${FAIL_NEXT:-}" != 1 ]];;',
      '  *) exit 0;;',
      'esac',
    ].join('\n'),
    tar:'#!/usr/bin/env bash\nexit 0',
    sudo:'#!/usr/bin/env bash\nprintf "sudo %s\\n" "$*" >> "$TRACE"\nexit 0',
    curl:'#!/usr/bin/env bash\nif [[ "$*" == *healthz* ]]; then [[ "${FAIL_HEALTH:-}" != 1 ]]; else printf 401; fi',
  };
  for(const [name,content] of Object.entries(mocked)){const target=join(bin,name);writeFileSync(target,content+'\n');chmodSync(target,0o755);}
  const script=readFileSync('ops/staging/deploy-remote.sh','utf8')
    .replace('base="/home/pzd-staging/pzd-staging"', 'base="'+base+'"')
    .replace('archive="/home/pzd-staging/pzd-staging-release.tgz"','archive="'+archive+'"')
    .replaceAll('/opt/pzd-node26/bin/node',join(bin,'node'));
  const scriptFile=join(dir,'deploy.sh');writeFileSync(scriptFile,script);
  const run=(extra:Record<string,string>={})=>spawnSync('bash',[scriptFile,sha],{encoding:'utf8',env:{...process.env,PATH:bin+':'+process.env.PATH,TRACE:trace,...extra}});
  return {run, trace, current, previous, envfile, original, release:join(base,'releases',sha)};
}
test('deployment prepares both UTC weeks before activation and restarts only staging',t=>{
  const f=fixture(t),r=f.run();
  assert.equal(r.status,0,r.stdout+r.stderr);
  assert.equal(readlinkSync(f.current),f.release);
  assert.match(readFileSync(f.envfile,'utf8'),new RegExp('PZD_RANKED_CELESTIAL_FLOW_RULES='+final.replaceAll('.','\\.')));
  assert.match(readFileSync(f.envfile,'utf8'),/PZD_RANKED_CELESTIAL_FLOW_FROM_UTC_DATE=2026-12-28/);
  const trace=readFileSync(f.trace,'utf8');
  assert.ok(trace.indexOf('--initialize-current-week')<trace.indexOf('--confirm=PREPARE'));
  assert.ok(trace.indexOf('--confirm=PREPARE')<trace.indexOf('systemctl restart pzd-staging.service'));
});
for(const failure of ['FAIL_INIT','FAIL_NEXT','FAIL_HEALTH'])test('deployment failure restores config and release: '+failure,t=>{
  const f=fixture(t),r=f.run({[failure]:'1'});
  assert.notEqual(r.status,0);
  assert.equal(readlinkSync(f.current),f.previous);
  assert.equal(readFileSync(f.envfile,'utf8'),f.original);
  if(failure!=='FAIL_HEALTH') assert.doesNotMatch(existsSync(f.trace)?readFileSync(f.trace,'utf8'):'',/systemctl restart/);
});
