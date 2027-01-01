import {test} from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import {enrichLeaderboardRows,PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION} from '../../../src/tournament/profile/player-public-profile.mts';
const ids=['self','blocked','hidden','no-consent','no-profile'];
function row(player_id:string,i:number){
  return {player_id,public_id:'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),nickname:'nickname-'+i,
    avatar_kind:'bundled',avatar_key:'avatar_02',avatar_revision:1,terms_version:PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION,
    moderation_status:'clear',provider_photo_url:'https://lh3.googleusercontent.com/test',blocked:false,xp:'1000'};
}
test('league fresh SQL joins profiles, both block directions and progression without exposing private XP',async()=>{
  const names=['PZD_PUBLIC_PROFILE_ENABLED','PZD_PLAYER_PROGRESSION_ENABLED','PZD_VISIBILITY_TERMS_VERSION'];
  const original=names.map(n=>process.env[n]);
  try{
    process.env.PZD_PUBLIC_PROFILE_ENABLED='true';process.env.PZD_PLAYER_PROGRESSION_ENABLED='true';
    process.env.PZD_VISIBILITY_TERMS_VERSION=PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION;
    let queries=0,fail=false,blocked=true;
    const pool={async query(sql:string,params?:unknown[]){
      queries++;
      if(sql.includes('to_regclass'))return {rows:[{ready:true,photo:true,progression:true}]};
      assert.match(sql,/LEFT JOIN public.player_progression/);
      assert.match(sql,/b.blocker_player_id=\$2 AND b.blocked_player_id=i.player_id/);
      assert.match(sql,/b.blocker_player_id=i.player_id AND b.blocked_player_id=\$2/);
      assert.deepEqual(params,[ids,'self']);
      if(fail)throw new Error('unavailable');
      const rows=ids.map(row);
      rows[1]!.blocked=blocked;rows[2]!.moderation_status='hidden';rows[3]!.terms_version='old';
      return {rows:[...rows.slice(0,4),{...rows[4]!,public_id:null}]};
    }} as unknown as pg.Pool;
    const source=ids.map((playerId,i)=>({playerId,score:100-i,rank:i+1,displayPosition:i+1,onTimeAwarded:false,self:i===0}));
    const result=await enrichLeaderboardRows(pool,'self',source,true,true);
    assert.equal(queries,2);
    assert.equal(result[0]!.nickname,'nickname-0');assert.ok(result[0]!.level);
    assert.equal(result[0]!.providerPhotoUrl,'https://lh3.googleusercontent.com/test');
    assert.equal(result[1]!.identityHidden,true);assert.equal(result[1]!.publicId,undefined);assert.equal(result[1]!.level,undefined);
    assert.equal(result[2]!.identityHidden,true);assert.equal(result[2]!.level,undefined);
    assert.notEqual(result[3]!.nickname,'nickname-3');assert.equal(result[3]!.level,undefined);
    assert.equal(result[3]!.providerPhotoUrl,undefined);
    assert.equal(result[4]!.publicId,undefined);assert.ok(result[4]!.nickname);
    assert.ok(result.every(r=>!('xp' in r)&&!('totalXP' in r)&&!('playerId' in r)));
    blocked=false;
    const changed=await enrichLeaderboardRows(pool,'self',source,true,true);
    assert.equal(changed[1]!.nickname,'nickname-1');assert.equal(queries,4);
    fail=true;
    const unavailable=await enrichLeaderboardRows(pool,'self',source,true,true);
    assert.ok(unavailable.every(r=>r.publicId===undefined&&r.nickname===undefined&&r.level===undefined));
  }finally{for(let i=0;i<names.length;i++)if(original[i]===undefined)delete process.env[names[i]!];else process.env[names[i]!]=original[i]!;}
});
