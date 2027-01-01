import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  applySharedWomboCelestialMove, startFinalWomboCelestial, startRefillWomboCelestial,
  replayRefillWomboCelestial, womboRefillBatch, WOMBO_FUTURE_PIECE_COUNT,
  WOMBO_REFILL_RULESET_ID, WOMBO_REFILL_GENERATOR_ID,
  type SharedWomboCelestialState,
} from '../../src/engine/wombo/wombo-engine.mts';
import type {Move} from '../../src/engine/core001v3/types.mts';

const vector = JSON.parse(readFileSync(new URL('./long-refill-vector.json',import.meta.url),'utf8')) as {
  seed:number; moves:Move[]; score:number; bonus:number; turns:number; moveLimit:number; status:string;
};

test('v6 starts with the exact historical v5 board and offer prefix; new epoch explicit', () => {
  const old = startFinalWomboCelestial(vector.seed,true);
  const fresh = startRefillWomboCelestial(vector.seed);
  assert.equal(fresh.board.rulesetId,WOMBO_REFILL_RULESET_ID);
  assert.equal(fresh.board.generatorId,WOMBO_REFILL_GENERATOR_ID);
  const {rulesetId: _r1, rulesetVersion: _v1, generatorId: _g1, ...a}=old.board;
  const {rulesetId: _r2, rulesetVersion: _v2, generatorId: _g2, ...b}=fresh.board;
  assert.deepEqual(a,b);
  assert.deepEqual(old.queue,fresh.queue);
});

test('independent bounded refill batches are deterministic and balanced', () => {
  const a=womboRefillBatch(42,1);
  assert.deepEqual(a,womboRefillBatch(42,1));
  assert.notDeepEqual(a,womboRefillBatch(42,2));
  assert.equal(a.length,WOMBO_FUTURE_PIECE_COUNT);
  assert.equal(womboRefillBatch(42,1000000).length,a.length);
  for(let i=0;i<a.length;i+=3) assert.equal(new Set(a.slice(i,i+3).map(p=>p.shape)).size,3);
  assert.deepEqual(a.slice(0,3), [{shape:'triangle',direction:'left'},{shape:'diamond',direction:'down'},{shape:'circle',direction:'right'}]);
  for(const index of [0,-1,0.5,Infinity]) assert.throws(()=>womboRefillBatch(42,index));
});

test('real seed42 125-move transcript continues past original 99 boundary', () => {
  let fresh=startRefillWomboCelestial(vector.seed);
  let historical=startFinalWomboCelestial(vector.seed,true);
  for(let i=0;i<vector.moves.length;i++) {
    const out=applySharedWomboCelestialMove(fresh,vector.moves[i]!);
    assert.equal(out.ok,true,'move '+(i+1));
    fresh=out.state;
    assert.equal(fresh.board.offers.every(x=>x.kind==='piece'),true);
    assert.ok(fresh.board.futurePieces.length<=WOMBO_FUTURE_PIECE_COUNT);
    if(i<96) {
      const old=applySharedWomboCelestialMove(historical,vector.moves[i]!);
      assert.equal(old.ok,true);
      historical=old.state;
      assert.equal(historical.board.score,fresh.board.score);
      assert.equal(historical.board.moveLimit,fresh.board.moveLimit);
      assert.deepEqual(historical.board.cells,fresh.board.cells);
      assert.deepEqual(historical.board.offers,fresh.board.offers);
    }
    if(i===95) assert.equal(fresh.board.futurePieces.length,0);
    if(i===96) assert.equal(fresh.board.futurePieces.length,95);
    if(i===98) {
      assert.equal(fresh.board.turnsUsed,99);
      assert.equal(fresh.board.status,'in_progress');
      assert.ok(fresh.board.moveLimit>99);
    }
  }
  assert.equal(fresh.board.turnsUsed,125);
  assert.equal(fresh.board.moveLimit,206);
  assert.equal(fresh.board.status,'in_progress');
  assert.equal(fresh.board.score,795030);
  assert.equal(fresh.board.futurePieces.length,67);
  const replay=replayRefillWomboCelestial(vector.seed,vector.moves);
  assert.equal(replay.ok,true);
  assert.deepEqual(replay.state,fresh);
});

test('rejected boundary move is atomic; malformed cursor fails closed',()=>{
  const replay=replayRefillWomboCelestial(vector.seed,vector.moves.slice(0,96));
  assert.equal(replay.ok,true);
  const before=replay.state;
  const bad=applySharedWomboCelestialMove(before,{offerIndex:0,tap:{row:9,column:9}});
  assert.equal(bad.ok,false);
  assert.equal(bad.state,before);
  assert.equal(before.board.futurePieces.length,0);
  const tampered:SharedWomboCelestialState={...before,board:{...before.board,futurePieces:womboRefillBatch(42,3)}};
  const refused=applySharedWomboCelestialMove(tampered,vector.moves[96]!);
  assert.equal(refused.ok,false);
  assert.equal(refused.state,tampered);
});

test('natural budget exhaustion and a real full board terminate, even with live offers',()=>{
  const original=startRefillWomboCelestial(42);
  const allEmpty=Array.from({length:8},()=>Array(8).fill(null));
  const budget:SharedWomboCelestialState={...original,board:{...original.board,cells:allEmpty,moveLimit:1}};
  const out=applySharedWomboCelestialMove(budget,{offerIndex:0,tap:{row:1,column:1}});
  assert.equal(out.ok,true);
  assert.equal(out.state.board.status,'ended');
  assert.equal(out.state.board.turnsUsed,out.state.board.moveLimit);
  const shapes=['circle','diamond','triangle'] as const;
  const almostFull=Array.from({length:8},(_,row)=>Array.from({length:8},(_,column)=>
    row===0&&column===0?null:{shape:shapes[(row+column)%3]!,direction:'up' as const}));
  const fullProbe:SharedWomboCelestialState={...original,board:{...original.board,cells:almostFull,
    offers:[{kind:'piece',shape:'circle',direction:'up'},original.board.offers[1],original.board.offers[2]]}};
  const full=applySharedWomboCelestialMove(fullProbe,{offerIndex:0,tap:{row:0,column:0}});
  assert.equal(full.ok,true);
  assert.equal(full.state.board.status,'ended');
  assert.ok(full.state.board.turnsUsed<full.state.board.moveLimit);
  assert.equal(full.state.board.offers.every(x=>x.kind==='piece'),true);
});

test('second refill boundary remains bounded and grants last-turn bonuses before terminal', () => {
  const longer=JSON.parse(readFileSync(new URL('./multi-refill-vector.json',import.meta.url),'utf8')) as {seed:number;moves:Move[]};
  let state=startRefillWomboCelestial(longer.seed);
  let testedLastTurnBonus=false;
  for(let i=0;i<longer.moves.length;i++) {
    const before=state;
    const result=applySharedWomboCelestialMove(state,longer.moves[i]!);
    assert.equal(result.ok,true);
    state=result.state;
    if(!testedLastTurnBonus&&result.move.bonusMovesAwarded>0) {
      const lastTurn:SharedWomboCelestialState={...before,board:{...before.board,moveLimit:before.board.turnsUsed+1}};
      const earned=applySharedWomboCelestialMove(lastTurn,longer.moves[i]!);
      assert.equal(earned.ok,true);
      assert.equal(earned.state.board.status,'in_progress');
      assert.equal(earned.state.board.moveLimit-earned.state.board.turnsUsed,earned.move.bonusMovesAwarded);
      testedLastTurnBonus=true;
    }
    if(i===191)assert.equal(state.board.futurePieces.length,0);
    if(i===192)assert.equal(state.board.futurePieces.length,95);
    assert.ok(state.board.futurePieces.length<=96);
  }
  assert.equal(testedLastTurnBonus,true);
  assert.equal(state.board.turnsUsed,220);
  assert.equal(state.board.moveLimit,332);
  assert.equal(state.board.score,1300300);
  assert.equal(state.board.futurePieces.length,68);
  assert.equal(state.board.status,'in_progress');
});
