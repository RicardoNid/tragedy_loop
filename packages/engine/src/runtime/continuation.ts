import type { Observation } from '../../../contracts/src/game.js';
import type { Ability, EngineState, RulePack } from './model.js';
import { filterStateKeys } from './state-copy.js';

/** Native rule programs cannot read transport receipts or archived observation contents.
 * Their lengths determine only that channel's next publication number. */
export function retainObserverHistory(state:EngineState,audience:keyof EngineState['observations'],history:Observation[]):void {
  state.observations={public:[],protagonists:[],mastermind:[],[audience]:history};
  retireTransportHistory(state);
}
/** The local rule interpreter never reads command retries or archived choices. */
export function retireTransportHistory(state:EngineState):void {
  state.audit=[];state.choices=[];state.receipts={};state.revision=0;
}

const serialDependencies=new WeakMap<RulePack,boolean>();
export function serialIsObservable(pack:RulePack):boolean{
  const prior=serialDependencies.get(pack);if(prior!==undefined)return prior;
  const reads=(node:unknown):boolean=>typeof node==='string'?
    node==='$sourceId'||node==='pending-binding'||node.startsWith('completed:'):
    !!node&&typeof node==='object'&&(Array.isArray(node)?node.some(reads):
      (node as {op?:string}).op==='curse'||Object.values(node).some(reads));
  const result=reads(pack);serialDependencies.set(pack,result);return result;
}

/** Automatic advance and a private voluntary pass have the same rule state.
 * Before-declaration area markers expire at the ensuing phase transition; the
 * host reads them only while choosing an ability, which pass has just closed. */
const privateAdvances=new WeakMap<RulePack,boolean>();
export function canElidePrivateAdvance(pack:RulePack):boolean {
  const prior=privateAdvances.get(pack);if(prior!==undefined)return prior;
  const safe=!serialIsObservable(pack)&&!JSON.stringify(pack).includes('ability-area:');
  privateAdvances.set(pack,safe);return safe;
}

/** Once every source and decision has completed, their identifiers have no
 * remaining reader. Native packs that expose identifiers opt out completely. */
export function retireIdleSourceIdentifiers(pack:RulePack,state:EngineState):void {
  if(serialIsObservable(pack)||state.frames.length||state.batch||state.pending||state.refusal)return;
  state.flags=filterStateKeys(state.flags,key=>key!=='pending-binding'&&!key.startsWith('completed:'));state.serial=0;
}

/** Retire only interpreter bookkeeping with no remaining native reader.
 * Usage with a loop limit, delayed effects, identities, protections, cards and flags remain live.
 * Source IDs are alpha-renamed only when there are no suspended sources and no rule can expose them. */
export function retireClosedBookkeeping(pack:RulePack,state:EngineState):void {
  if(state.phaseEntered||state.frames.length||state.batch||state.pending)return;
  const liveLoopKeys=new Set<string>();
  const keep=(owner:string,ability:Ability)=>{
    if(ability.loopLimit!==undefined)liveLoopKeys.add(`loop:${state.loop}:${ability.sharedKey??owner+':'+ability.id}`);
  };
  for(const c of Object.values(state.characters)){
    for(const ability of pack.characters[c.character]?.abilities??[])keep(c.id,ability);
    // Borrowing and identity changes can grant any declared identity ability later.
    for(const definition of Object.values(pack.identities))for(const ability of definition.abilities)keep(c.id,ability);
  }
  for(const definition of Object.values(pack.plots))for(const ability of definition.abilities)keep('plot:'+definition.name,ability);
  for(const {owner,ability}of pack.moduleAbilities)keep(owner,ability);
  const currentPhase=`phase:${state.loop}:${state.day}:${state.phase}:`;
  state.uses=filterStateKeys(state.uses,key=>key.startsWith(currentPhase)||liveLoopKeys.has(key));
  if(!serialIsObservable(pack)){
    state.flags=filterStateKeys(state.flags,key=>key!=='pending-binding'&&!key.startsWith('completed:')&&!key.startsWith('passed:'));state.serial=0;
  }
}
