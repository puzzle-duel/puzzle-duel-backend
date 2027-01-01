import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {replayRefillWomboCelestial} from '../../src/engine/wombo/wombo-engine.mts';
import {womboXpForVerifiedScore} from '../../src/wombo/wombo-xp.mts';
const v=JSON.parse(readFileSync(new URL('./zero-xp-terminal-vector.json',import.meta.url),'utf8'));
test('real zero-XP seed 1 naturally ends at 18 moves, no abandonment',()=>{
 const r=replayRefillWomboCelestial(v.seed,v.moves);
 assert.ok(r.ok);
 assert.equal(r.state.board.status,'ended');
 assert.equal(r.state.board.turnsUsed,18);
 assert.equal(r.state.board.score,0);
 assert.equal(r.state.board.bonusMovesGranted,0);
 assert.equal(womboXpForVerifiedScore(r.state.board.score),0);
});
