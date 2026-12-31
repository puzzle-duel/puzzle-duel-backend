import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { prepareCelestialWeek, initializeCurrentStagingCelestialWeek } from '../../../src/tournament/uat/celestial-week-preparation.mts';

const monday = '2026-12-28';
const key = new Uint8Array(32);
function fixture(options: {date?:string; denied?:string} = {}) {
  const queries: string[] = [];
  const client = {
    async query(sql:string) {
      queries.push(sql);
      if (sql.includes('clock_timestamp()')) return {rowCount:1,rows:[{ms:String(Date.parse(options.date ?? '2026-12-30T12:00:00Z'))}]};
      if (sql.includes('FROM pg_roles')) return {rowCount:1,rows:[{staging:true,primary:true,runtime_member:true,no_owner:true,unprivileged:options.denied !== 'role'}]};
      if (sql.includes('tournament_utc_daily_manifest')) return {rowCount:options.denied === 'pinned' ? 1 : 0,rows:[]};
      if (sql.includes('tournament_daily_claim')) return {rowCount:options.denied === 'claims' ? 1 : 0,rows:[]};
      if (sql.includes('tournament_f2c_settlement')) return {rowCount:options.denied === 'settlement' ? 1 : 0,rows:[]};
      if (sql.startsWith('INSERT')) throw new Error('UNEXPECTED_WRITE');
      return {rowCount:0,rows:[]};
    },
    release() {},
  };
  return { pool: {async connect(){return client;}} as unknown as pg.Pool, queries };
}
test('staging initialization rejects unsafe state; normal preparation remains future-only', async () => {
  const settings = ['NODE_ENV','PZD_RUNTIME_PROFILE','PZD_STAGING_TOURNAMENT_ENABLED','PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED'] as const;
  const original = settings.map(name => process.env[name]);
  try {
    process.env.NODE_ENV='test';
    process.env.PZD_RUNTIME_PROFILE='staging';
    process.env.PZD_STAGING_TOURNAMENT_ENABLED='true';
    process.env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED='false';
    for (const [denied,error] of [
      ['role','CELESTIAL_INITIALIZATION_DATABASE_DENIED'],
      ['pinned','CELESTIAL_INITIALIZATION_PARTIAL_WEEK'],
      ['claims','CELESTIAL_WEEK_HAS_CLAIMS'],
      ['settlement','CELESTIAL_WEEK_ALREADY_SETTLED'],
    ] as const) {
      const {pool,queries}=fixture({denied});
      await assert.rejects(initializeCurrentStagingCelestialWeek(pool,monday,key),new RegExp(error));
      assert.equal(queries.filter(q=>q.includes('pg_advisory_xact_lock')).length,2);
      assert.equal(queries.at(-1),'ROLLBACK');
      assert.ok(!queries.some(q=>q.startsWith('INSERT')));
    }
    const past=fixture({date:'2027-01-04T00:00:00Z'});
    await assert.rejects(initializeCurrentStagingCelestialWeek(past.pool,monday,key),/CELESTIAL_INITIALIZATION_NOT_CURRENT/);
    const normal=fixture();
    await assert.rejects(prepareCelestialWeek(normal.pool,monday,key),/CELESTIAL_WEEK_NOT_FUTURE/);
    await assert.rejects(initializeCurrentStagingCelestialWeek(normal.pool,'2027-01-04',key),/CELESTIAL_INITIALIZATION_NOT_CURRENT/);
    process.env.NODE_ENV='production';
    await assert.rejects(initializeCurrentStagingCelestialWeek(normal.pool,monday,key),/CELESTIAL_INITIALIZATION_DENIED/);
  } finally {
    settings.forEach((name,i)=>{const value=original[i];if(value===undefined) delete process.env[name]; else process.env[name]=value;});
  }
});

test('empty current staging week initializes all seven final manifests and 42 validated private plans', async () => {
  const settings = ['NODE_ENV','PZD_RUNTIME_PROFILE','PZD_STAGING_TOURNAMENT_ENABLED','PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED'] as const;
  const original = settings.map(name => process.env[name]);
  const manifests = new Map<string, {manifest_digest:string;content_version:string;manifest_text:string}>();
  const plans = new Map<string, Record<string, unknown>>();
  const queries:string[]=[];
  const client = {
    async query(sql:string, args:unknown[] = []) {
      queries.push(sql);
      const result=(rows:unknown[])=>({rowCount:rows.length,rows});
      if (sql.includes('clock_timestamp()')) return result([{ms:String(Date.parse('2026-12-30T12:00:00Z'))}]);
      if (sql.includes('FROM pg_roles')) return result([{staging:true,primary:true,runtime_member:true,no_owner:true,unprivileged:true}]);
      if (sql.startsWith('INSERT INTO public.tournament_utc_daily_manifest')) {
        manifests.set(String(args[0]),{manifest_digest:String(args[1]),content_version:String(args[2]),manifest_text:String(args[3])});
        return result([{}]);
      }
      if (sql.startsWith('INSERT INTO public.tournament_celestial_row_plan')) {
        const [digest,ordinal,row_plan_version,manifest_id,board_size,move_limit,row_capacity,row_payload,row_plan_digest]=args;
        plans.set(String(digest)+':'+String(ordinal),{row_plan_version,manifest_id,board_size,move_limit,row_capacity,row_payload,row_plan_digest});
        return result([{}]);
      }
      if (sql.startsWith('SELECT utc_date FROM public.tournament_utc_daily_manifest')) return result([...manifests.keys()].map(utc_date=>({utc_date})));
      if (sql.includes('SELECT manifest_text')) {
        const m=manifests.get(String(args[0]));
        return result(m ? [m] : []);
      }
      if (sql.includes('FROM public.tournament_celestial_row_plan')) {
        const p=plans.get(String(args[0])+':'+String(args[1]));
        return result(p ? [p] : []);
      }
      return result([]);
    },
    release(){},
  };
  try {
    process.env.NODE_ENV='test';
    process.env.PZD_RUNTIME_PROFILE='staging';
    process.env.PZD_STAGING_TOURNAMENT_ENABLED='true';
    process.env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED='false';
    const pool={async connect(){return client;}} as unknown as pg.Pool;
    const result=await initializeCurrentStagingCelestialWeek(pool,monday,key);
    assert.equal(result.length,7);
    assert.equal(manifests.size,7);
    assert.equal(plans.size,42);
    assert.ok([...manifests.values()].every(m=>m.content_version.startsWith('pzd-daily-celestial-geometric-v2:')));
    assert.equal(queries.at(-1),'COMMIT');
    const retried=await initializeCurrentStagingCelestialWeek(pool,monday,new Uint8Array(32).fill(1));
    assert.deepEqual(retried,result);
    assert.equal(manifests.size,7);
    assert.equal(plans.size,42);
  } finally {
    settings.forEach((name,i)=>{const value=original[i];if(value===undefined) delete process.env[name];else process.env[name]=value;});
  }
});
