import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error Native Node audit runner is intentionally JavaScript.
import { searchStop } from '../../scripts/engine/solver14-current-settlement.mjs';
const budget={maxSlices:32,stepMs:1000};
test('pending joint work continues even when native history is not partial',()=>{
  assert.equal(searchStop('4',{status:'consistent',coverage:{status:'local',canRefine:true,joint:{status:'pending'}}},false,1,20,budget),null);
});
test('hard joint limits are distinguished from finished work',()=>{
  assert.equal(searchStop('4',{status:'consistent',coverage:{canRefine:false,joint:{unknown:1}}},false,1,20,budget),'joint-limited');
});
test('time and work limits do not report a solved search',()=>{
  const view={status:'consistent',coverage:{canRefine:true}};
  assert.equal(searchStop('4',view,false,32,20,budget),'slice-limit');
  assert.equal(searchStop('4',view,false,1,1000,budget),'time-limit');
  assert.equal(searchStop('1',{status:'incomplete'},true,1,20,budget),'solver-paused');
});
