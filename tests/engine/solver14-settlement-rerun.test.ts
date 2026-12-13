import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error Standalone Node audit runner intentionally uses native JS.
import { planTargets, comparePoints } from '../../scripts/engine/solver14-settlement-rerun.mjs';

test('problem and downstream settlements are sampled without splitting simultaneous reports',()=>{
  const history=[{sequence:1},{sequence:2,simultaneousGroup:2,simultaneousSize:2},
    {sequence:3,simultaneousGroup:2,simultaneousSize:2},
    {sequence:4,completion:{scope:'window',interrupted:false}},{sequence:5}];
  const targets=planTargets(history,[{batch:10,through:1},{batch:10,through:1}]);
  assert.deepEqual(targets.map((t:any)=>t.through),[1,3,4]);
  assert.deepEqual(targets[0].origins,[10]);
  assert.deepEqual(targets.at(-1).kinds,['window-closed']);
});
test('interrupted windows do not end downstream tracking',()=>{
  const targets=planTargets([{sequence:1},{sequence:2,completion:{scope:'window',interrupted:true}},
    {sequence:3,completion:{scope:'window',interrupted:false}}],[{batch:1,through:1}]);
  assert.deepEqual(targets.at(-1).kinds,['window-closed']);assert.equal(targets.at(-1).through,3);
});
const point=()=>({through:3,inputHash:'same',candidates:{'identity:c0':['A','B']},plots:['x'],probes:[],searchComplete:false});
test('partial search is not represented as completed when step outputs match',()=>{
  const r=comparePoints(point(),point());assert.equal(r.classification,'same');assert.equal(r.bothSearchComplete,false);
});
test('different same-length public prefixes are not compared',()=>{
  assert.equal(comparePoints(point(),{...point(),inputHash:'other'}).classification,'misaligned');
});
test('missing side never counts as agreement',()=>{
  assert.equal(comparePoints(point(),undefined).classification,'missing');
});
test('joint difference is detected despite equal marginal candidates',()=>{
  const a=point(),b=point();
  const literals=[{key:'identity:c0',value:'A',negated:true}];
  const result=comparePoints({...a,probes:[{literals,result:{judgment:'excluded'}}]},
    {...b,probes:[{literals,result:{judgment:'not-ruled-out'}}]});
  assert.equal(result.classification,'different');assert.equal(result.differences.length,0);assert.equal(result.joint.length,1);
});
