import type { Solver4RuleReference } from '../../../contracts/src/solver4.js';
import { canonical, type Ability, type RulePack, type RuleProgram } from './model.js';
import { lifecycle } from './shared-lifecycle.js';

/** Dependency metadata over the forward model. `native` is the actual rule;
 * these annotations never replace Condition/Selector/Effect or trait semantics. */
export interface ArrivalRead {
  path: string;
  role: 'owner' | 'selection' | 'script' | 'lifecycle' | 'indirect';
  participation: 'alive' | 'dead' | 'all-cards' | 'history' | 'arrival';
  reason: string;
  evidence: string[];
}
export interface ArrivalImpact {
  character: '神灵' | '转校生';
  construction: NonNullable<NonNullable<RulePack['characters'][string]['construction']>['arrival']>;
  /** False means timing of arrival does not gate this rule, not that a hidden
   * script slot may be deleted from its identity/culprit/all-card domain. */
  affected: boolean;
  rosterSensitive: boolean;
  reads: ArrivalRead[];
  evidence: string[];
}
export interface NativeSourceRule {
  id: string;
  reference: Solver4RuleReference;
  form: 'declaration' | 'ability' | 'trait' | 'setup' | 'lifecycle';
  native: unknown;
  program?: RuleProgram;
  evidence: string[];
  arrival: { deity: ArrivalImpact; transferStudent: ArrivalImpact };
  execution: 'native-setup' | 'native-program' | 'native-trait' | 'native-lifecycle';
}
const engine = 'packages/engine/src/runtime/';
const book = 'facts/sources/lunhui/tragedy_loop_game_rules(3)(1).md';
const faq = (id: string) => `facts/data/faq/${id}.json`;
export const sourceRuleId = (kind: Solver4RuleReference['kind'], owner: string, path: string) =>
  canonical([kind, owner, path]);

const configuration = new Set([
  'max', 'culpritRequirement', 'construction', 'forbiddenInitial', 'initial',
  'attributes', 'identities', 'pair', 'type', 'fixedIdentity',
  'paranoia', 'forbidden', 'ignore', 'immortal', 'puppet', 'baseIncidentArea',
]);
const metadata = new Set(['name', 'source', 'supported', 'abilities', 'steps', 'afterIncidentSteps']);

function arrivalImpact(
  pack: RulePack, character: ArrivalImpact['character'], rule: Omit<NativeSourceRule, 'arrival'>,
): ArrivalImpact {
  const reads: ArrivalRead[] = [];
  const own = rule.reference.kind === 'identity' ||
    (rule.reference.kind === 'character' && rule.reference.owner === character);
  const add = (path: string, role: ArrivalRead['role'], participation: ArrivalRead['participation'],
    reason: string, ...evidence: string[]) => reads.push({ path, role, participation, reason, evidence });
  const program = rule.program;
  if (program && own) {
    const cardScope = ['loop-end', 'death', 'incident-completed'].includes(program.timing);
    add('/ability', 'owner', cardScope ? 'history' : 'alive',
      cardScope ? '按原生时点和条件读取卡牌；死亡、完成后和轮末不能统一要求当前存活。' : '发动者须在该次发动时存活并已登场。',
      engine + 'engine.ts#abilities', faq('9dfdf7c12cee49bc'));
  }
  if (program?.kind === 'incident')
    add('/trigger', 'owner', 'alive', '预定事件的当事人须已登场且存活；只结算事件效果的调用另按调用者规则。',
      engine + 'engine.ts#incidentOccurrence');
  const visit = (node: unknown, path: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((v, i) => visit(v, `${path}/${i}`)); return; }
    const n = node as Record<string, unknown>;
    if (typeof n.kind === 'string' && ['alive', 'dead', 'cards', 'alive-or-boards'].includes(n.kind))
      add(path, 'selection', n.kind === 'cards' ? 'all-cards' : n.kind === 'dead' ? 'dead' : 'alive',
        n.kind === 'cards' ? 'cards 选择器包括未登场卡牌，仍须按 where 条件判断。' : '候选或计数集合按原生选择器的存活／死亡状态筛选。',
        engine + 'expressions.ts#select');
    if (n.op === 'reveal-culprit' || n.op === 'same-identity')
      add(path, 'script', 'all-cards', '读取剧本信息，不以所读角色已登场为条件。',
        engine + 'settlement.ts', faq('b87b00159409caf3'));
    if (n.op === 'invoke-goodwill' || n.op === 'invoke-incident' || n.op === 'schedule')
      add(path, 'indirect', 'history', '须追溯调用／安排时的来源及被调用原生规则；不能以当前状态否定过去发动。',
        engine + 'engine.ts', engine + 'settlement.ts');
    if (n.field === 'identity' || n.field === 'initialArea' || n.attribute)
      add(path, 'script', 'all-cards', '身份、属性及初始区域不会因尚未登场而消失；上层选择器可能另有存活条件。',
        engine + 'expressions.ts', faq('e8b11713ad9a2f67'));
    if (n.field === 'status')
      add(path, 'selection', 'history', '状态条件交由原生 Condition 判断，不能把 absent 当作 dead。', engine + 'expressions.ts');
    for (const [key, value] of Object.entries(n)) visit(value, `${path}/${key}`);
  };
  visit(rule.native, rule.reference.path);
  const field = rule.reference.path.split('/')[1];
  if (own && field === 'sameAreaIncidentSuppression')
    add(rule.reference.path, 'owner', 'alive',
      '事件资格判断只读取已登场且存活的能力持有者；能力作用区域可由角色原生 abilityArea 选择，事件区域不变。',
      engine + 'engine.ts#suppressesIncident', engine + 'engine.ts#prepareIncidentAreas');
  if (own && field === 'construction' && encodedArrival(rule.native))
    add(rule.reference.path, 'lifecycle', 'arrival', '该原生制作参数决定登场日／轮回；每轮重新按时点判断。',
      engine + 'engine.ts#resetLoop', engine + 'engine.ts#startDay');
  if (!program) {
    if (rule.form === 'setup' || configuration.has(field ?? ''))
      add(rule.reference.path, 'script', 'all-cards', '制作约束及身份名额读取整个已知剧本名单，包括未登场角色。',
        engine + 'setup.ts', faq('10bf5e91fadf3046'));
    else if (rule.form === 'lifecycle') {
      const key = rule.reference.path.split('/').at(-1);
      const alive = ['startPlacement', 'startCounter', 'dayEndDeath', 'previousFriend', 'revealedFriend', 'startLoop'].includes(key ?? '');
      if (rule.reference.kind !== 'character' || own)
        add(rule.reference.path, 'lifecycle', alive ? 'alive' : key === 'incident' ? 'all-cards' : 'history',
          alive ? '生命周期在原生时点只遍历当前存活角色；第1日登场的转校生在轮回开始时仍未登场。' :
            key === 'incident' ? '真实事件与当事人复用是剧本声明，不受当事人登场日期限制。' : '使用原生常驻／历史规则重算有效身份和资格。',
          engine + 'shared-lifecycle.ts', engine + 'engine.ts', faq('aa029c7a644c1d94'));
    } else if (rule.form === 'trait') {
      if (own || rule.reference.kind === 'plot' || rule.reference.kind === 'incident' ||
          ['partnerReaction', 'protects'].includes(field ?? ''))
        add(rule.reference.path, 'lifecycle', 'history',
          '特性随其原生使用点判断参与状态；不改写为阶段能力或一律要求存活。',
          engine + 'expressions.ts', engine + 'engine.ts', engine + 'settlement.ts');
    }
  }
  // Named runtime selectors have native implementations rather than an AST.
  // Keep their dependency explicit instead of incorrectly claiming independence.
  const encoded = JSON.stringify(rule.native);
  if (/\$previous|\$corpses|\$zombie|\$identities|\$characters/.test(encoded))
    add(rule.reference.path, 'indirect', 'history', '运行时选择器由正向引擎解析，保留其卡牌或历史依赖。', engine + 'expressions.ts#options');
  const arrival = pack.characters[character]?.construction?.arrival;
  if (!arrival) throw Error(`缺少登场规则：${character}`);
  return {
    character, construction: structuredClone(arrival),
    affected: reads.some(r => r.participation !== 'all-cards'),
    rosterSensitive: reads.length > 0,
    reads,
    evidence: [pack.characters[character]!.source, engine + 'engine.ts#resetLoop', engine + 'engine.ts#startDay'],
  };
}
function encodedArrival(native: unknown): boolean {
  return !!native && typeof native === 'object' &&
    ('arrival' in native || ('parameter' in native && ['enterDay', 'enterLoop'].includes(String(native.parameter))));
}

/** Inventory at native paths, including traits which have no Ability.steps.
 * No copied Chinese text is executable and no solver-only game opcodes exist. */
export function compileSourceRules(pack: RulePack): Map<string, NativeSourceRule> {
  const result = new Map<string, NativeSourceRule>();
  const add = (kind: Solver4RuleReference['kind'], owner: string, path: string,
    native: unknown, form: NativeSourceRule['form'], source: string, program?: RuleProgram) => {
    const id = sourceRuleId(kind, owner, path);
    const base: Omit<NativeSourceRule, 'arrival'> = {
      id, reference: { digest: pack.digest, kind, owner, path }, form,
      native: structuredClone(native), ...(program && { program: structuredClone(program) }),
      evidence: [source], execution: program ? 'native-program' : form === 'setup' ? 'native-setup' :
        form === 'lifecycle' ? 'native-lifecycle' : 'native-trait',
    };
    result.set(id, { ...base, arrival: {
      deity: arrivalImpact(pack, '神灵', base), transferStudent: arrivalImpact(pack, '转校生', base),
    } });
  };
  const ability = (kind: RuleProgram['kind'], owner: string, path: string, a: Ability,
    activation: RuleProgram['activation'] = a.mandatory ? 'mandatory' : 'optional', native: unknown = a) =>
    add(kind, owner, path, native, 'ability', a.source,
      { kind, owner, id: a.id, source: a.source, timing: a.timing, activation, ability: a, effects: [] });
  add('setup', pack.module, '/setupRules', pack.setupRules, 'setup', book);
  for (const [field, native] of Object.entries(pack.setupRules))
    add('setup', pack.module, '/setupRules/' + field, native, 'setup', book);
  for (const [kind, definitions] of [
    ['identity', pack.identities], ['character', pack.characters], ['plot', pack.plots],
  ] as const) for (const [owner, def] of Object.entries(definitions)) {
    add(kind, owner, '/declaration', def, 'declaration', def.source);
    for (const [field, native] of Object.entries(def)) {
      if (metadata.has(field) || native === undefined) continue;
      add(kind, owner, '/' + field, native, 'trait', def.source);
      if (field === 'construction' && native) for (const [key, value] of Object.entries(native))
        add(kind, owner, `/construction/${key}`, value, 'trait', def.source);
    }
    def.abilities.forEach((a: Ability, i: number) => ability(kind, owner, `/abilities/${i}`, a));
  }
  pack.moduleAbilities.forEach(({ owner, ability: a }, i) => ability('module', owner, `/moduleAbilities/${i}`, a));
  for (const [owner, def] of Object.entries(pack.incidents)) {
    add('incident', owner, '/declaration', def, 'declaration', def.source);
    for (const [field, native] of Object.entries(def)) if (!metadata.has(field) && native !== undefined)
      add('incident', owner, '/' + field, native, 'trait', def.source);
    ability('incident', owner, '/steps', { id: 'incident', source: def.source, timing: 'incident', steps: def.steps }, 'incident', def.steps);
    if (def.afterIncidentSteps) ability('incident', owner, '/afterIncidentSteps', {
      id: 'after-incident', source: def.source, timing: 'incident-completed', steps: def.afterIncidentSteps,
    }, 'incident', def.afterIncidentSteps);
  }
  for (const [key, native] of Object.entries(lifecycle)) {
    const kind = 'plot' in native ? 'plot' : 'identity' in native ? 'identity' : 'owner' in native ? 'character' : 'module';
    const owner = 'plot' in native ? native.plot : 'identity' in native ? native.identity : 'owner' in native ? native.owner : pack.module;
    if ((kind === 'plot' && !pack.plots[owner]) || (kind === 'identity' && !pack.identities[owner])) continue;
    add(kind, owner, '/lifecycle/' + key, native, 'lifecycle', engine + 'shared-lifecycle.ts');
  }
  // These lifecycle users read their identity/plot declaration directly in the
  // native engine. Reference that declaration; do not manufacture an Ability.
  for (const owner of ['因果残片', '叙述者']) if (pack.identities[owner])
    add('identity', owner, '/runtime/startLoop', pack.identities[owner], 'lifecycle',
      pack.identities[owner]!.source);
  for (const owner of ['因果之绊', '诸神之骰']) if (pack.plots[owner])
    add('plot', owner, '/runtime/startLoop', pack.plots[owner], 'lifecycle', pack.plots[owner]!.source);
  for (const owner of ['空想扩大病毒', '古墓活尸']) if (pack.plots[owner])
    add('plot', owner, '/runtime/recompute', pack.plots[owner], 'lifecycle', pack.plots[owner]!.source);
  for (const declaration of result.values()) if (declaration.form === 'declaration') {
    const children = [...result.values()].filter(r => r !== declaration &&
      r.reference.kind === declaration.reference.kind && r.reference.owner === declaration.reference.owner);
    for (const key of ['deity', 'transferStudent'] as const) {
      const impact = declaration.arrival[key];
      impact.reads = [...new Map(children.flatMap(r => r.arrival[key].reads)
        .map(r => [canonical(r), r])).values()];
      impact.affected = impact.reads.some(r => r.participation !== 'all-cards');
      impact.rosterSensitive = impact.reads.length > 0;
    }
  }
  return result;
}
