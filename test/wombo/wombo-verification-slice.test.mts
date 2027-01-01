import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import type {Move} from '../../src/engine/core001v3/types.mts';
import {applySharedWomboCelestialMove,startRefillWomboCelestial,replayRefillWomboCelestial} from '../../src/engine/wombo/wombo-engine.mts';
import {startWomboWorkerCheckpoint,verifyWomboReplaySlice,WOMBO_VERIFY_SLICE_MAX_MOVES,type WomboWorkerCheckpoint} from '../../src/wombo/wombo-verification-slice.mts';
const vector=JSON.parse(readFileSync(new URL('./multi-refill-vector.json',import.meta.url),'utf8')) as {seed:number;moves:Move[]};
function chunk(cp:WomboWorkerCheckpoint,moves:Move[],final=false){return {sequence:cp.sequence,startTurn:cp.state.board.turnsUsed,previousDigest:cp.digest,moves,final};}
test('208 real turns: bounded canonical chunks match full presentation replay, no 99 cap',()=>{
 let cp=startWomboWorkerCheckpoint(vector.seed);
 let detailed=startRefillWomboCelestial(vector.seed);
 const whole=vector.moves.slice(0,208);
 for(let i=0;i<whole.length;i+=WOMBO_VERIFY_SLICE_MAX_MOVES){
  const moves=whole.slice(i,i+WOMBO_VERIFY_SLICE_MAX_MOVES);
  for(const move of moves){
   const result=applySharedWomboCelestialMove(detailed,move);
   assert.ok(result.ok);detailed=result.state;
  }
  const result=verifyWomboReplaySlice(cp,chunk(cp,moves));
  assert.ok(result.ok);cp=result.checkpoint;
  assert.deepEqual(cp.state,detailed);
  assert.ok(cp.state.board.futurePieces.length<=96);
  assert.equal(result.terminal,false);
 }
 assert.equal(cp.state.board.turnsUsed,208);
 assert.equal(cp.sequence,13);
 assert.deepEqual(cp.state,replayRefillWomboCelestial(vector.seed,whole).state);
});
test('lean state is identical and skips only row presentation allocations',()=>{
 let before=startRefillWomboCelestial(vector.seed);
 let sawRows=false;
 for(const move of vector.moves.slice(0,32)){
  const full=applySharedWomboCelestialMove(before,move,true),lean=applySharedWomboCelestialMove(before,move,false);
  assert.ok(full.ok&&lean.ok);
  assert.deepEqual(lean.state,full.state);assert.equal(lean.rows.length,0);
  assert.deepEqual(lean.move,full.move);
  if(full.rows.length)sawRows=true;
  before=full.state;
 }
 assert.equal(sawRows,true);
});
test('reject oversized, stale, skipped and incorrect terminal chunks without changing checkpoint',()=>{
 const cp=startWomboWorkerCheckpoint(vector.seed),valid=chunk(cp,vector.moves.slice(0,16));
 const accepted=verifyWomboReplaySlice(cp,valid);assert.ok(accepted.ok);
 for(const bad of [{...valid,sequence:2},{...valid,startTurn:1},{...valid,previousDigest:'0'.repeat(64)},
  {...valid,moves:vector.moves.slice(0,17)},{...valid,final:true}]){
  assert.equal(verifyWomboReplaySlice(cp,bad).ok,false);
 }
 assert.equal(verifyWomboReplaySlice(accepted.checkpoint,valid).ok,false);
 assert.equal(cp.state.board.turnsUsed,0);
 assert.deepEqual(accepted,verifyWomboReplaySlice(cp,valid));
});
test('terminal only on natural last move; incomplete false final and post-terminal moves rejected',()=>{
 const cp=startWomboWorkerCheckpoint(42);
 // Internal deterministic terminal fixture, never a client-provided state.
 const probe={...cp,state:{...cp.state,board:{...cp.state.board,moveLimit:1,cells:Array.from({length:8},()=>Array(8).fill(null))}}};
 const move:Move={offerIndex:0,tap:{row:1,column:1}};
 const terminal=verifyWomboReplaySlice(probe,chunk(probe,[move],true));
 assert.ok(terminal.ok&&terminal.terminal);
 assert.equal(terminal.checkpoint.state.board.turnsUsed,1);
 assert.equal(verifyWomboReplaySlice(probe,chunk(probe,[move],false)).ok,false);
 assert.equal(verifyWomboReplaySlice(probe,chunk(probe,[move,move],true)).ok,false);
 assert.equal(verifyWomboReplaySlice(terminal.checkpoint,chunk(terminal.checkpoint,[move],true)).ok,false);
});
