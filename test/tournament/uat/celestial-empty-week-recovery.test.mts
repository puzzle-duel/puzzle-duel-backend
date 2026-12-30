import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { prepareCelestialWeek, recoverEmptyCurrentStagingCelestialWeek } from '../../../src/tournament/uat/celestial-week-preparation.mts';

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
test('one-time staging recovery rejects unsafe state; normal preparation remains future-only', async () => {
  const settings = ['NODE_ENV','PZD_RUNTIME_PROFILE','PZD_STAGING_TOURNAMENT_ENABLED','PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED'] as const;
  const original = settings.map(name => process.env[name]);
  try {
    process.env.NODE_ENV='test';
    process.env.PZD_RUNTIME_PROFILE='staging';
    process.env.PZD_STAGING_TOURNAMENT_ENABLED='true';
    process.env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED='false';
    for (const [denied,error] of [
      ['role','CELESTIAL_RECOVERY_DATABASE_DENIED'],
      ['pinned','CELESTIAL_RECOVERY_HAS_PINNED_DAYS'],
      ['claims','CELESTIAL_WEEK_HAS_CLAIMS'],
      ['settlement','CELESTIAL_WEEK_ALREADY_SETTLED'],
    ] as const) {
      const {pool,queries}=fixture({denied});
      await assert.rejects(recoverEmptyCurrentStagingCelestialWeek(pool,monday,key),new RegExp(error));
      assert.equal(queries.filter(q=>q.includes('pg_advisory_xact_lock')).length,2);
      assert.equal(queries.at(-1),'ROLLBACK');
      assert.ok(!queries.some(q=>q.startsWith('INSERT')));
    }
    const past=fixture({date:'2027-01-04T00:00:00Z'});
    await assert.rejects(recoverEmptyCurrentStagingCelestialWeek(past.pool,monday,key),/CELESTIAL_RECOVERY_NOT_CURRENT/);
    const normal=fixture();
    await assert.rejects(prepareCelestialWeek(normal.pool,monday,key),/CELESTIAL_WEEK_NOT_FUTURE/);
    await assert.rejects(recoverEmptyCurrentStagingCelestialWeek(normal.pool,'2027-01-04',key),/CELESTIAL_RECOVERY_DENIED/);
    process.env.NODE_ENV='production';
    await assert.rejects(recoverEmptyCurrentStagingCelestialWeek(normal.pool,monday,key),/CELESTIAL_RECOVERY_DENIED/);
  } finally {
    settings.forEach((name,i)=>{const value=original[i];if(value===undefined) delete process.env[name]; else process.env[name]=value;});
  }
});
