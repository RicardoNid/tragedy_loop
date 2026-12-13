import { lifecycle, characterCounter } from './shared-lifecycle.js';
import { assignDerivedValue, copyStateValue, readStateValue, projectRelatedState,pickStateFields,derivedStateValue, type IdempotentValue } from './state-copy.js';
import type { Area, Board, Counter, Counters } from '../../../contracts/src/game.js';
import {
  BOARDS,
  COUNTERS,
  canonical,
  type Condition,
  type EngineState,
  type Environment,
  type RulePack,
  type Selector,
  type Value,
} from './model.js';

export function ref(value: string, env: Environment): string {
  return value.startsWith('$') ? readStateValue(env[value.slice(1)] ?? '') : value;
}
export function bind(state: EngineState, env: Environment): Environment {
  const result = { ...env };
  for (const [key, id] of Object.entries(env)) {
    if(typeof id!=='string')continue;
    const c = state.characters[id];
    if (c) {
      result[`${key}.area`] = c.area;
      result[`${key}.initialArea`] = c.initialArea;
    } else if (id.startsWith('victim:')) result[`${key}.area`] = id.split(':')[1]!;
  }
  if (env.effectiveArea) result['self.area'] = env.effectiveArea;
  return result;
}
export function effective(state: EngineState, target: string, counter: Counter): number {
  if (BOARDS.includes(target as Board)) {
    const modifier =
      state.setup.y === '封印的终末'
        ? Object.values(state.characters)
            .filter((c) => c.status === 'alive' && c.area === target)
            .reduce((n, c) => n + c.counters.despair - c.counters.hope, 0)
        : 0;
    return counter === 'intrigue' ? Math.max(0, state.boards[target as Board] + modifier) : 0;
  }
  const c = state.characters[target]?.counters;
  if (!c) return 0;
  return characterCounter(c, counter);
}
export function identities(state: EngineState, id: string, wanted?: ReadonlySet<string>): string[] {
  const c = state.characters[id];
  if (!c) return [];
  const needs = (identity: string) => !wanted || wanted.has(identity);
  const result = needs(c.identity) ? [c.identity] : [];
  if (c.identity === lifecycle.borrowed.identity) {
    if (needs(lifecycle.borrowed.school) && effective(state, 'school', 'intrigue') >= lifecycle.borrowed.threshold) result.push(lifecycle.borrowed.school);
    if (needs(lifecycle.borrowed.city) && effective(state, 'city', 'intrigue') >= lifecycle.borrowed.threshold) result.push(lifecycle.borrowed.city);
  }
  if (c.identity === '无面者') { const identity = state.ex <= 1 ? '传谣人' : '深潜者'; if (needs(identity)) result.push(identity); }
  if (c.identity === '偏执狂' && needs('关键人物') && state.setup.x.includes('深渊之都的私语')) result.push('关键人物');
  if (c.identity === '怪杰' && state.day % 3 === 0) result.push(...['传谣人', '主谋', '杀人狂'].filter(needs));
  return result;
}
export function refusal(
  pack: RulePack,
  state: EngineState,
  id: string,
): 'none' | 'optional' | 'mandatory' {
  const c = state.characters[id];
  return c ? projectRelatedState(state, { character: pickStateFields(c, ['identity', 'counters']),
    setup: pickStateFields(state.setup, ['x']) }, 'native-refusal:' + id, ({ character, setup }) =>
    roleRefusal(pack, () => setup.x, character.identity, character.counters)) : 'none';
}
export function roleRefusal(pack: RulePack, x: readonly string[] | (() => readonly string[]), identity: string, counters: Counters) {
  if (counters.hope > 0) return 'none';
  const selected = (name: string) => (typeof x === 'function' ? x() : x).includes(name);
  const puppetOverride = () => !!pack.plots['傀儡之线'] && selected('傀儡之线');
  if (counters.despair > 0) return puppetOverride() ? 'optional' : 'mandatory';
  if (identity === '纸老虎' && characterCounter(counters, 'paranoia') >= 2) return 'mandatory';
  if (identity === '密钥' && selected('捏造的秘密')) return 'optional';
  const mode = pack.identities[identity]?.ignore ?? 'none';
  return mode !== 'none' && puppetOverride() ? 'optional' : mode;
}
export function immortal(pack: RulePack, state: EngineState, id: string): boolean {
  const c = state.characters[id];
  return !!c && projectRelatedState(state, pickStateFields(c, ['identity', 'counters']),
    'native-immortal:' + id, character => roleImmortal(pack, character.identity, character.counters));
}
export function roleImmortal(pack: RulePack, identity: string, counters: Counters) {
  if (identity === '纸老虎' && characterCounter(counters, 'paranoia') >= 2) return false;
  return Boolean(pack.identities[identity]?.immortal);
}
export function value(
  pack: RulePack,
  state: EngineState,
  expression: Value,
  env: Environment,
): string | number | boolean | null {
  if (expression === null || typeof expression !== 'object') return expression;
  if ('ref' in expression) return ref(expression.ref, env);
  if ('gameFlag' in expression) return state.flags[expression.gameFlag] ?? '';
  if ('game' in expression) {
    if (expression.game === 'world') return state.ex % 2;
    if (expression.game === 'days' || expression.game === 'loops')
      return state.setup[expression.game];
    return state[expression.game];
  }
  if ('count' in expression) return select(pack, state, expression.count, env).length;
  if ('sum' in expression)
    return select(pack, state, expression.sum, env).reduce(
      (total, id) =>
        total + Number(value(pack, state, expression.value, bind(state, { ...env, it: id }))),
      0,
    );
  if ('op' in expression) {
    const args = expression.args.map((a) => Number(value(pack, state, a, env)));
    if (expression.op === 'add') return args.reduce((a, b) => a + b, 0);
    if (expression.op === 'subtract') return (args[0] ?? 0) - (args[1] ?? 0);
    return expression.op === 'min' ? Math.min(...args) : Math.max(...args);
  }
  const target = ref(expression.target, env);
  if ('counter' in expression)
    return expression.raw
      ? (state.characters[target]?.counters[expression.counter] ??
          (expression.counter === 'intrigue' ? (state.boards[target as Board] ?? 0) : 0))
      : effective(state, target, expression.counter);
  const c = state.characters[target];
  if (!c && target.startsWith('victim:')) {
    if (expression.field === 'area' || expression.field === 'initialArea')
      return target.split(':')[1]!;
    if (expression.field === 'identity') return state.setup.y === '古墓活尸' ? '丧尸' : '平民';
    if (expression.field === 'status') return 'dead';
    return 0;
  }
  if (!c) return expression.field === 'area' || expression.field === 'initialArea' ? target : null;
  if (expression.field === 'area' && target === env.self && env.effectiveArea)
    return env.effectiveArea;
  if (expression.field === 'rawTotal') return COUNTERS.reduce((sum, k) => sum + c.counters[k], 0);
  if (expression.field === 'kinds') return COUNTERS.filter((k) => c.counters[k] > 0).length;
  if (expression.field === 'paranoiaLimit') return c.character === '仙人' ? 0 : c.paranoiaLimit;
  return c[expression.field];
}
// Native conditions are pure predicates. Evaluate inexpensive public operands
// before identity/history operands; their authored order has no rule meaning.
function valueReadCost(expression: Value): number {
  if (expression === null || typeof expression !== 'object') return 0;
  if ('field' in expression) return expression.field === 'identity' ? 4 : 1;
  if ('counter' in expression) return 1;
  if ('count' in expression) return 2 + conditionReadCost(expression.count.where);
  if ('op' in expression) return Math.max(0, ...expression.args.map(valueReadCost));
  return 0;
}
function conditionReadCost(condition: Condition | undefined): number {
  if (condition === undefined || typeof condition === 'boolean') return 0;
  if ('all' in condition || 'any' in condition)
    return Math.min(Infinity, ...('all' in condition ? condition.all : condition.any).map(conditionReadCost));
  if ('not' in condition) return conditionReadCost(condition.not);
  if ('cmp' in condition) return Math.max(valueReadCost(condition.left), valueReadCost(condition.right));
  return 'attribute' in condition ? 1 : 'incidentOccurred' in condition ? 3 : 4;
}
function orderedConditions(conditions: readonly Condition[]) {
  return [...conditions].sort((a, b) => conditionReadCost(a) - conditionReadCost(b));
}
export function test(
  pack: RulePack,
  state: EngineState,
  condition: Condition | undefined,
  env: Environment,
): boolean {
  if (condition === undefined) return true;
  if (typeof condition === 'boolean') return condition;
  if ('all' in condition) return orderedConditions(condition.all).every((c) => test(pack, state, c, env));
  if ('any' in condition) return orderedConditions(condition.any).some((c) => test(pack, state, c, env));
  if ('not' in condition) return !test(pack, state, condition.not, env);
  if ('attribute' in condition)
    return (
      state.characters[ref(condition.target, env)]?.attributes.includes(condition.attribute) ??
      false
    );
  if ('hasAbility' in condition)
    return identities(state, ref(condition.target, env)).includes(condition.hasAbility);
  if ('flag' in condition)
    return Boolean(
      condition.target
        ? state.characters[ref(condition.target, env)]?.flags[condition.flag]
        : state.flags[condition.flag],
    );
  if ('incidentOccurred' in condition)
    return state.incidents.some(
      (i) => i.loop === state.loop && i.name === condition.incidentOccurred,
    );
  const a = value(pack, state, condition.left, env);
  const b = value(pack, state, condition.right, env);
  if (condition.cmp === 'eq') return a === b;
  if (condition.cmp === 'ne') return a !== b;
  if (condition.cmp === 'ge') return Number(a) >= Number(b);
  if (condition.cmp === 'gt') return Number(a) > Number(b);
  if (condition.cmp === 'le') return Number(a) <= Number(b);
  return Number(a) < Number(b);
}
export function boardVictims(module: RulePack['module'], intrigue: number) {
  return module === 'HSA' ? intrigue : 0;
}
export function incidentThresholdMet(
  pack: RulePack,
  name: string,
  character: string,
  identity: string,
  counters: Counters,
  limit: number,
  ex: number,
  y: string,
  x: string[],
  prophetAlive: boolean,
) {
  return limit <= incidentLimitCeiling(pack, name, character, identity, counters, ex, y, x, prophetAlive);
}
/** Largest printed paranoia limit that satisfies the native trigger in this state. */
export function incidentLimitCeiling(
  pack: RulePack,
  name: string,
  character: string,
  identity: string,
  counters: Counters,
  ex: number,
  y: string,
  x: string[],
  prophetAlive: boolean,
) {
  const definition = pack.incidents[name]!;
  const traits = pack.characters[character]?.incident;
  const counter =
    definition.thresholdCounter ??
    (pack.module === 'AHR' && ex % 2 === 1 ? 'goodwill' : 'paranoia');
  let amount = characterCounter(counters, counter);
  if (counter === 'paranoia') {
    if (traits?.totalThreshold) amount = COUNTERS.reduce((n, k) => n + counters[k], 0);
    else if (
      identity === '祭品' ||
      (y === '士的宁毒液' && [lifecycle.incident.repeatCulprit, '自杀'].includes(name))
    )
      amount += counters.intrigue;
  }
  const offset = (definition.thresholdOffset ?? 0) * (traits?.thresholdMultiplier ?? 1);
  const discount = prophetAlive && identity === '平民' && x.includes('灭亡讴歌') ? 1 : 0;
  return amount - offset + discount;
}
export function incidentExGain(pack: RulePack, name: string, character: string) {
  return pack.characters[character]?.incident?.execution === 'cancel'
    ? 1
    : (pack.incidents[name]?.exGain ?? 1);
}
export function goodwillCounter(
  module: RulePack['module'],
  ex: number,
  actor: string,
  ability: string,
) {
  return module === 'AHR' &&
    ex % 2 === 1 &&
    !(actor === 'mastermind' && ['doctor-counter', 'higher-being'].includes(ability))
    ? 'paranoia'
    : 'goodwill';
}
export function select(
  pack: RulePack,
  state: EngineState,
  selector: Selector,
  env: Environment,
  eachWhen?: Condition,
): string[] {
  const candidates:{id:string;character:boolean}[]=selector.kind==='boards'?BOARDS.map(id=>({id,character:false})):
    Object.values(state.characters).map(c=>({id:c.id,character:true}));
  if (selector.kind === 'alive-or-boards') candidates.push(...BOARDS.map(id=>({id,character:false})));
  if (pack.module === 'HSA' && selector.kind === 'dead')
    for (const board of BOARDS)
      for (let n = 0; n < boardVictims(pack.module,state.boards[board]); n++)
        candidates.push({id:`victim:${board}:${n}`,character:false});
  // A selector needs membership, not the complete identities of rejected targets.
  // Include the environment in the native projection: hidden references and
  // effective areas must stay bound to the same complete candidate.
  const key=canonical(selector)+(eachWhen===undefined?'':':bound-each-when:'+canonical(eachWhen)),snapshot={state,env};
  return candidates.filter(({id,character})=>projectRelatedState(state,snapshot,
    'selector:'+key+':'+character+':'+id,({state,env})=>{
      if(character&&selector.kind!=='cards'){
        const status=state.characters[id]!.status;
        if(selector.kind==='dead'?status!=='dead':status!=='alive')return false;
      }
      // Copy bindings without reading unrelated deferred parameters (for example X).
      const targetEnv=copyStateValue(env);targetEnv.it=id;
      if(eachWhen!==undefined){
        // A single inner when is a pure membership condition on the same
        // settlement snapshot. Keep its rebound it.area/initialArea separate
        // from the original selector's inherited environment (nested each).
        return test(pack,state,selector.where,targetEnv)&&test(pack,state,eachWhen,bind(state,targetEnv));
      }
      return test(pack,state,selector.where,targetEnv);
    })).map(candidate=>candidate.id);
}
const identityCharacterFields=['id','character','initialIdentity','identity','status','counters','flags'] as const;
const identitySetupFields=['module','y','x','characters'] as const;
const identityFlagFields=['causal-ex'] as const;
type IdentityCharacter=Omit<Pick<EngineState['characters'][string],typeof identityCharacterFields[number]>,'flags'>&{
  flags:Partial<Pick<EngineState['characters'][string]['flags'],typeof identityFlagFields[number]>>;
};
interface IdentityInput {
  setup:Pick<EngineState['setup'],typeof identitySetupFields[number]>;
  characters:Record<string,IdentityCharacter>;
  ex:number;
}
const nativeIdentityResults = Object.freeze({ civilian: '平民', killer: '杀人狂', key: '关键人物', corpse: '丧尸' });
/** An upper bound on identities from legal setup and native identity writes.
 * Copying, replacement and resetting retain an already configured identity;
 * the effect language has no arbitrary identity-assignment operation. */
export function nativeIdentityRange(pack: RulePack): ReadonlySet<string> {
  return new Set([
    ...Object.keys(pack.identities), ...Object.values(nativeIdentityResults),
    lifecycle.transformation.initial, lifecycle.transformation.effective,
    ...Object.values(pack.characters).flatMap(character => character.fixedIdentity === undefined ? [] : [character.fixedIdentity]),
    ...(pack.setupRules.anniversaryConversion ? [pack.setupRules.anniversaryConversion.to] : []),
    ...(pack.setupRules.civilian ? [pack.setupRules.civilian] : []),
    ...(pack.setupRules.extraIdentity ?? []).flatMap(rule => rule.choices),
  ]);
}
// With fixed remaining inputs, native identity conversion is idempotent:
// virus/causal overrides have a fixed result; the corpse conversion maps into
// an already-stable identity. Explicit identity writes still supply new input.
const identityFixedPoint: IdempotentValue<IdentityInput, string> = Object.freeze({
  feedback: (snapshot: IdentityInput) => Object.values(snapshot.characters)[0]!.identity,
  parameters: (snapshot: IdentityInput) => ({ ...snapshot, characters: Object.fromEntries(
    Object.entries(snapshot.characters).map(([id, character]) => [id,
      pickStateFields(character, identityCharacterFields.filter(field => field !== 'identity'))])) }),
});
/** The reader and snapshot share this type-checked native input boundary. A new
 * field read must expand the same field selection rather than invalidate caches silently. */
export function currentIdentityInput(state:Pick<EngineState,'setup'|'characters'|'ex'>,id:string):IdentityInput {
  const character=pickStateFields(state.characters[id]!,identityCharacterFields);
  character.flags=derivedStateValue(pickStateFields(character,['flags']),character,
    snapshot=>pickStateFields(snapshot.flags,identityFlagFields),'identity-flags');
  return {setup:pickStateFields(state.setup,identitySetupFields),characters:{[id]:character},ex:state.ex};
}
export function currentIdentity(state: IdentityInput, id: string): string {
    const c = state.characters[id]!;
    let identity: string;
    if (state.setup.module === 'AHR') {
      const config = state.setup.characters.find((t) => t.id === c.id);
      identity =
        state.ex % 2 === 1 && config?.reverseIdentity ? config.reverseIdentity : c.initialIdentity;
      if (c.character === '临时工') identity = nativeIdentityResults.civilian;
      if (
        state.ex % 2 === 1 &&
        ['平民', '因果残片'].includes(identity) &&
        c.status === 'alive' &&
        COUNTERS.filter((k) => c.counters[k] > 0).length >= 2 &&
        state.setup.x.includes('空想扩大病毒')
      )
        identity = nativeIdentityResults.killer;
    } else identity = c.identity;
    if (c.initialIdentity === lifecycle.transformation.initial &&
      (identity!==lifecycle.transformation.initial || (c.status==='alive'&&characterCounter(c.counters,'paranoia')>=lifecycle.transformation.paranoia)) &&
      state.setup.x.includes(lifecycle.transformation.plot)) {
      identity =
        c.status === 'alive' && characterCounter(c.counters, 'paranoia') >= lifecycle.transformation.paranoia
          ? lifecycle.transformation.effective
          : c.initialIdentity;
    }
    if (c.flags['causal-ex'] && state.setup.y === '因果之绊') identity = nativeIdentityResults.key;
    if (
      c.status === 'dead' &&
      ['平民', '胆小鬼', '纸老虎'].includes(identity) &&
      state.setup.y === '古墓活尸'
    )
      identity = nativeIdentityResults.corpse;
    return identity;
}
export function recompute(state: EngineState): void {
  for (const c of Object.values(state.characters)) {
    const id = c.id;
    assignDerivedValue(currentIdentityInput(state,id), c, 'identity',
      snapshot => currentIdentity(snapshot, id),'current-identity:'+id,identityFixedPoint);
  }
  checkSpecialVictory(state);
}
export function traitors(state: EngineState): ('p0' | 'p1' | 'p2')[] {
  if (!state.ll || state.ll.finalTraitorsDisabled) return [];
  if (
    state.setup.y === '最终计划' &&
    Object.values(state.characters).some((c) => c.identity === '关键人物' && c.counters.hope >= 1)
  )
    return [];
  const active = [
    state.setup.x.includes('真正的怪物') ? 'A' : '',
    state.setup.x.includes('神话收集者') ? 'B' : '',
    state.setup.x.includes('我才是名侦探') ? 'C' : '',
  ];
  return (['p0', 'p1', 'p2'] as const).filter((p) => active.includes(state.ll!.roles[p]));
}
export function checkSpecialVictory(state: EngineState): void {
  if (!state.ll || state.latchedWinner || state.winner) return;
  // Neither native victory can fire outside its phase and public count threshold.
  // Do not read private seats or hidden allegiance before that is possible.
  if (!(state.phase === 'day-end' && state.ll.died.length >= 5) &&
      !(state.phase === 'protagonist-abilities' && state.ll.communicated.length >= 6)) return;
  for (const actor of traitors(state)) {
    const role = state.ll.roles[actor];
    if (
      (role === 'A' && state.phase === 'day-end' && state.ll.died.length >= 5) ||
      (role === 'B' && state.phase === 'protagonist-abilities' && state.ll.communicated.length >= 6)
    )
      state.latchedWinner = actor;
  }
}
export function destination(area: Area, directions: string[]): Area {
  const moves = [...new Set(directions)];
  if (area === 'far' || moves.length === 0) return area;
  const bits = moves.reduce((n, d) => n ^ ({ horizontal: 1, vertical: 2, diagonal: 3 }[d] ?? 0), 0);
  return BOARDS[BOARDS.indexOf(area) ^ bits] ?? area;
}
