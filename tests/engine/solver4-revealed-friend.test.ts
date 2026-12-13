import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { initialState } from '../../packages/engine/src/runtime/setup.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import { drive } from '../../packages/engine/src/runtime/engine.js';
import { CausalScope } from '../../packages/engine/src/runtime/knowledge-scope.js';
import { buildProfiles, applyDisclosure } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { serializeBranch, executeProjection } from '../../packages/engine/src/solver4/compiler.js';
import type { Observation, GameSetup } from '../../packages/contracts/src/game.js';

const baseline = 'tests/engine/fixtures/solver4-revealed-friend-before.json';
test('revealed friend: repeated deterministic reports preserve candidates and complete joint assignments', () => {
  const pack = compileOfficial('FS');
  const setup: GameSetup = { module:'FS',anniversary:false,loops:3,days:2,captain:'p0',discussion:'allowed',
    y:'复仇的火种',x:['最黑暗的剧本'],incidents:[],characters:[
      {id:'a',character:'男学生',identity:'亲友'}, {id:'b',character:'女学生',identity:'主谋'},
      {id:'c',character:'巫女',identity:'传谣人'}, {id:'d',character:'刑警',identity:'平民'}] };
  const opening=initialPlacementView(initialState(pack,setup));
  const run=(disclose:boolean, amount:number, scholar=false, interference=false)=>{
    const rules=structuredClone(pack);
    if(interference) rules.plots['流言四起']!.abilities.push({id:'extra-start-goodwill',source:'test:extra-start-goodwill',timing:'loop-start',mandatory:true,
      steps:[{effects:[{op:'counter',target:'a',counter:'goodwill',amount:1}]}]});
    const view=structuredClone(opening);
    if(scholar) {view.characters[0]!.character='学者'; if(view.roster) view.roster[0]!.character='学者';}
    const profiles=buildProfiles(rules,view,{checks:0,removed:0,branches:0});
    const scope=new CausalScope(rules,view,{explicitClosure:true,nativeConditions:true,traceSources:true});
    let sequence=0;
    const obs=(type:Observation['type'],data:Observation['data'],phase:Observation['phase'],loop=1):Observation=>
      ({sequence:++sequence,type,data,phase,loop,day:1});
    const snapshot=()=>{
      const branches=profiles.filter(p=>p.active).map(serializeBranch);
      const universe=Object.fromEntries(view.characters.map(c=>['identity:'+c.id,Object.keys(pack.identities)]));
      const joint:string[]=[];
      for(const p of profiles.filter(p=>p.active)) {
        const keys=view.characters.map(c=>'identity:'+c.id);
        const walk=(i:number,chosen:Map<string,string>)=>{
          if(i===keys.length){if(p.store.probe(chosen))joint.push(JSON.stringify([p.id,...chosen]));return;}
          for(const v of p.store.values(keys[i]!)){chosen.set(keys[i]!,v);walk(i+1,chosen);chosen.delete(keys[i]!);}
        };walk(0,new Map());
      }
      return {candidates:executeProjection({kind:'projection',branches,universe}),joint:joint.sort()};
    };
    const before=snapshot();
    if(disclose){const o=obs('identity',{character:'a',identity:'亲友'},'loop-end');scope.consume(o,profiles);
      for(const p of profiles) if(p.active)p.active=applyDisclosure(p,view,o)&&p.store.propagate();}
    const disclosed=snapshot();
    const outcomes=[];
    for(const loop of [2,3]){
      scope.consume(obs('boundary',{},'loop-start',loop),profiles);
      const actor=view.characters[0]!;
      const result=scope.consume(obs('character',{character:'a',area:actor.area,status:'alive',
        counters:{...actor.counters,goodwill:(loop-1)*amount}},'loop-start',loop),profiles);
      outcomes.push({snapshot:snapshot(),explained:!!result?.locallyExplained,public:!!result?.publicSettlement,
        alternatives:result?.alternatives,sourceRecords:scope.sourceTrace().length});
    }
    return {before,disclosed,outcomes};
  };
  const results=Object.fromEntries([
    ['known',run(true,1)],['unknown',run(false,1)],['wrongAmount',run(true,2)],
    ['scholar',run(true,1,true)],['interference',run(true,1,false,true)],
  ]);
  const old=JSON.parse(readFileSync(baseline,'utf8')) as typeof results;
  for(const [name,r] of Object.entries(results)){
    assert.deepEqual(r.before,old[name]!.before,name+' before');
    assert.deepEqual(r.disclosed,old[name]!.disclosed,name+' disclosure');
    for(let i=0;i<r.outcomes.length;i++)assert.deepEqual(r.outcomes[i]!.snapshot,old[name]!.outcomes[i]!.snapshot,name+' joint '+i);
    if(name==='known'){
      assert.notDeepEqual(r.before,r.disclosed,'first disclosure still propagates');
      assert.ok(r.outcomes.every(o=>o.explained&&o.public));
      assert.ok(r.outcomes.every(o=>o.sourceRecords===0),'no redundant source branches');
      assert.ok(old[name]!.outcomes.every(o=>o.sourceRecords>0),'baseline searched sources');
      assert.ok(r.outcomes.every(o=>o.alternatives?.some(s=>s.includes('已公开的亲友'))),'retain explicit disclosure basis');
    } else assert.deepEqual(r.outcomes,old[name]!.outcomes,name+' fallback evidence');
  }
});

test('native lifecycle still places exactly one goodwill on the revealed friend', () => {
  const pack=compileOfficial('FS');
  for(const revealed of [false,true]) {
    const state=initialState(pack,{module:'FS',anniversary:false,loops:3,days:2,captain:'p0',discussion:'allowed',
      y:'复仇的火种',x:['最黑暗的剧本'],incidents:[],characters:[
        {id:'a',character:'男学生',identity:'亲友'},{id:'b',character:'女学生',identity:'主谋'},
        {id:'c',character:'巫女',identity:'传谣人'}]});
    state.loop=2;state.phase='loop-start';state.characters.a!.revealed=revealed;
    for(let i=0;i<100&&state.phase==='loop-start'&&!state.pending;i++)drive(pack,state,1);
    assert.equal(state.characters.a!.counters.goodwill,revealed?1:0);
    assert.equal(state.characters.b!.counters.goodwill,0);
    assert.equal(state.characters.c!.counters.goodwill,0);
  }
});
