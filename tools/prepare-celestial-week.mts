/** Explicit operator command. Never called by staging startup or HTTP.
 * The secret file is outside the checkout; do not pass secrets on command line.
 */
import { constants, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import pg from 'pg';
import { isNodeEnvProductionHardDeny } from '../src/tournament/auth/ranked-feature-gate.mts';
import { assertMigrationStartupReady } from '../src/tournament/migrations/f2-migrator.mts';
import { FINAL_CELESTIAL_RANKED_RULES } from '../src/engine/dynamic-fun/celestial-ranked.mts';
import { celestialWeekDates, prepareCelestialWeek, initializeCurrentStagingCelestialWeek } from '../src/tournament/uat/celestial-week-preparation.mts';

async function main(){
  const env=process.env;
  if(isNodeEnvProductionHardDeny() || env.PZD_RUNTIME_PROFILE!=='staging' ||
      env.PZD_STAGING_TOURNAMENT_ENABLED!=='true') throw new Error('STAGING_ONLY');
  const [weekArg,confirmation,...rest]=process.argv.slice(2);
  const monday=weekArg?.startsWith('--week=')?weekArg.slice(7):'';
  celestialWeekDates(monday);
  const initialization=rest.length===1 && rest[0]==='--initialize-current-week';
  if (initialization ? confirmation!=='--confirm=INITIALIZE pzd_staging '+monday :
      rest.length!==0 || confirmation!=='--confirm=PREPARE pzd_staging '+monday)
    throw new Error('EXACT_CONFIRMATION_REQUIRED');
  const url=new URL(env.PZD_STAGING_DATABASE_URL??'');
  if(!['postgres:','postgresql:'].includes(url.protocol)||
      !['127.0.0.1','localhost'].includes(url.hostname)||url.pathname!=='/pzd_staging'||
      url.search||url.hash) throw new Error('STAGING_DATABASE_REQUIRED');
  const path=env.PZD_CELESTIAL_ROW_PLAN_KEY_FILE;
  if(!path||!path.startsWith('/')) throw new Error('PRIVATE_KEY_FILE_REQUIRED');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  let secret:Buffer;
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||(stat.mode&0o777)!==0o600||stat.size>128||
        (typeof process.getuid==='function'&&stat.uid!==process.getuid())) throw new Error('PRIVATE_KEY_FILE_PERMISSIONS');
    const hex=readFileSync(fd,'utf8').trim();
    if(!/^[a-fA-F0-9]{64}$/.test(hex)) throw new Error('PRIVATE_KEY_FILE_FORMAT');
    secret=Buffer.from(hex,'hex');
  }finally{closeSync(fd);}
  const pool=new pg.Pool({connectionString:url.toString(),max:1,connectionTimeoutMillis:5000});
  try{
    await assertMigrationStartupReady(pool);
    const identity=await pool.query("SELECT current_database() AS db, pg_is_in_recovery() AS recovery");
    if(identity.rows[0]?.db!=='pzd_staging'||identity.rows[0]?.recovery!==false) throw new Error('STAGING_PRIMARY_REQUIRED');
    const prepared=initialization ? await initializeCurrentStagingCelestialWeek(pool,monday,secret) :
      await prepareCelestialWeek(pool,monday,secret,FINAL_CELESTIAL_RANKED_RULES);
    // Only dates and public manifest digests; no secrets/row payloads.
    console.log(JSON.stringify({status:initialization?'INITIALIZED':'PREPARED',weekStart:monday,days:prepared,plans:42}));
  }finally{secret.fill(0);await pool.end();}
}
try{await main();}
catch{
  // Do not print DB errors, URLs, private file paths or secret data.
  console.error('CELESTIAL_WEEK_PREPARATION_BLOCKED: inspect private operator configuration and migration readiness.');
  process.exitCode=1;
}
