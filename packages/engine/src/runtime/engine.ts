import { lifecycle } from './shared-lifecycle.js';
import { ownedIdentityAbilities, ownsPlotAbility, publicStatusGuard } from './program-ownership.js';
import { canElidePrivateAdvance } from './continuation.js';
import { assignDerivedValue, assignKnownOrDerivedValue, compareStateProperty, derivedStateValue, projectStateValue, projectRelatedState, someStateChecks, filterStateKeys, pickStateFields } from './state-copy.js';
import { affectedByBoardCards, cardTargetGroup, cardBypassRoles, cardCounterEffect, cardDestination, cardTotals, resolvedCardStatus, mastermindCardImmune, protagonistCardBlocked, multipleBlocksApply, goodwillMovePlot, transientCardFlags } from './card-settlement.js';
import type {
  Actor,
  Area,
  Board,
  Choice,
  Command,
  Decision,
  GameSetup,
  Phase,
  Protagonist,
} from '../../../contracts/src/game.js';
import {
  BOARDS,
  COUNTERS,
  canonical,
  clone,
  forkWorkingState,
  zeroCounters,
  type Ability,
  type CharacterState,
  type Diagnostic,
  type EngineState,
  type Environment,
  type Frame,
  type BatchWork,
  type IncidentAreaMode,
  type RulePack,
  type Step,
} from './model.js';
import {
  checkSpecialVictory,
  goodwillCounter,
  incidentExGain,
  incidentThresholdMet,
  incidentLimitCeiling,
  nativeIdentityRange,
  destination,
  effective,
  identities,
  ref,
  refusal,
  select,
  test,
  traitors,
} from './expressions.js';
import {
  announce,
  grantCard,
  permitsMove,
  publishChanges,
  settle,
  type Intent,
  type Settlement,
} from './settlement.js';
import { initialState, validateSetup } from './setup.js';
import { commandSchema } from '../../../contracts/src/validation.js';

const seats: Protagonist[] = ['p0', 'p1', 'p2'];
const nextPhase: Partial<Record<Phase, Phase>> = {
  'loop-start': 'day-start',
  'day-start': 'mastermind-cards',
  'mastermind-cards': 'protagonist-cards',
  'protagonist-cards': 'card-resolution',
  'card-resolution': 'mastermind-abilities',
  'mastermind-abilities': 'protagonist-abilities',
  'protagonist-abilities': 'incident',
  incident: 'captain-change',
  'captain-change': 'day-end',
};
export interface AdvanceResult {
  status: 'ok' | 'paused' | 'rejected';
  state: EngineState;
  reason?: string;
}
export function initialize(
  pack: RulePack,
  setup: GameSetup,
  budget = 10000,
) {
  return initializePhase(pack, setup, budget, 'briefing');
}
/** Reconstruct the first discussion for post-placement search roots and legacy replay logs. */
export function initializeDiscussion(pack: RulePack, setup: GameSetup, budget = 10000) {
  return initializePhase(pack, setup, budget, 'discussion');
}
function initializePhase(
  pack: RulePack,
  setup: GameSetup,
  budget: number,
  phase: 'discussion' | 'briefing',
): { state?: EngineState; diagnostics: Diagnostic[] } {
  const diagnostics = validateSetup(pack, setup);
  if (diagnostics.length) return { diagnostics };
  const state = initialState(pack, setup);
  // Both public start and the search-root shortcut complete the same briefing
  // window. Setting discussion first would fabricate a self-completion edge.
  state.phase = 'briefing';
  if (phase === 'discussion') beginDiscussion(state);
  drive(pack, state, budget);
  return { state, diagnostics };
}
function beginDiscussion(state: EngineState) {
  enter(state, 'discussion');
}
export function environment(state: EngineState, frame: Frame): Environment {
  const ownerId=frame.owner;
  const env: Environment = {
    ...frame.bound,
    ...frame.choices,
    self: frame.owner,
    actor: frame.actor,
    sourceId: frame.id,
    sourceKind: frame.kind,
    territory: state.characters[ownerId] ? derivedStateValue(state.setup, state,
      setup => setup.characters.find(c => c.id === ownerId)?.territory ?? '', 'frame-territory:' + ownerId) : '',
    x: state.characters[frame.owner] ? derivedStateValue(state.setup,state,
      setup=>String(setup.characters.find(c=>c.id===ownerId)?.x??0),'frame-parameter:'+ownerId) : '0',
    day: frame.choices.day ?? String(state.day),
    loop: String(state.loop),
  };
  if (frame.ability?.id === 'forensic-transfer') env.forensicTransfer = 'yes';
  for (const [key, id] of Object.entries(env)) {
    if(typeof id!=='string')continue;
    const c = state.characters[id];
    if (c) {
      env[`${key}.area`] = c.area;
      env[`${key}.initialArea`] = c.initialArea;
    }
  }
  const owner = state.characters[frame.owner];
  const mode = env.areaMode ?? '';
  const transforms = frame.incidentAreaModes?.[mode];
  const incidentArea = owner && transforms
    ? transforms.reduce(incidentAreaFrom, owner.area)
    : frame.incidentAreas?.[mode];
  if (incidentArea) env.effectiveArea = incidentArea;
  if (env.areaMode === 'territory')
    env.effectiveArea = projectRelatedState(state, pickStateFields(state.setup, ['characters']),
      'frame-territory-area:' + ownerId, setup => setup.characters.find(c => c.id === ownerId)?.territory) ?? owner?.area ?? '';
  if (env.areaMode === 'streamer')
    env.effectiveArea =
      state.characters[state.flags['streamer-target'] ?? '']?.area ?? owner?.area ?? '';
  if (env.effectiveArea) env['self.area'] = env.effectiveArea;
  return env;
}
export function options(
  pack: RulePack,
  state: EngineState,
  frame: Frame,
  spec: NonNullable<Step['choices']>[number],
): string[] {
  const env = environment(state, frame);
  if (
    spec.key === 'areaMode' &&
    Array.isArray(spec.options) &&
    frame.ability?.condition &&
    !frame.ability.mandatory
  )
    return spec.options.filter((areaMode) =>
      test(
        pack,
        state,
        frame.ability!.condition,
        environment(state, { ...frame, choices: { ...frame.choices, areaMode } }),
      ),
    );
  if (
    frame.incident === '亵渎杀人' &&
    spec.key === 'branch' &&
    !Object.values(state.characters).some(
      (c) => c.status === 'alive' && c.id !== frame.owner && c.area === env['self.area'],
    )
  )
    return ['intrigue'];
  if (frame.ability?.id === 'forensic-transfer' && spec.key === 'counter') {
    const from = state.characters[env.from ?? ''],
      to = state.characters[env.to ?? ''];
    const present = COUNTERS.filter(
      (k) => (from?.counters[k] ?? 0) > 0 || (to?.counters[k] ?? 0) > 0,
    );
    // Both targets may be empty; only that case permits a no-effect transfer.
    return present.length ? present : ['goodwill'];
  }
  if (!Array.isArray(spec.options)) return select(pack, state, spec.options, env);
  return [
    ...new Set(
      spec.options.flatMap((o) => {
        if (o === '$incident-days') return state.setup.incidents.map((i) => String(i.day));
        if (o === '$occurred-days')
          return state.incidents.filter((i) => i.loop === state.loop).map((i) => String(i.day));
        if (o === '$public-incidents')
          return state.setup.incidents.map((i) => i.publicName ?? i.name);
        if (o === '$all-x')
          return Object.values(pack.plots)
            .filter((p) => p.type === 'X')
            .map((p) => p.name);
        if (o === '$other-selected-x') return state.setup.x.filter((x) => x !== env.excluded);
        if (o === '$ignore-goodwill-areas')
          return [
            ...new Set(
              Object.values(state.characters)
                .filter((c) => c.status === 'alive' && refusal(pack, state, c.id) !== 'none')
                .map((c) => c.area),
            ),
          ].filter((a) => a !== 'far');
        if (o === '$zombie-corpses')
          return select(
            pack,
            state,
            {
              kind: 'dead',
              where: { cmp: 'eq', left: { field: 'identity', target: '$it' }, right: '丧尸' },
            },
            env,
          );
        if (o === '$target-goodwill') {
          const target = env.target ?? '',
            c = state.characters[target];
          return c
            ? (pack.characters[c.character]?.abilities ?? [])
                .filter(
                  (a) =>
                    a.threshold !== undefined &&
                    available(
                      pack,
                      state,
                      target,
                      { ...a, threshold: 0, cannotRefuse: true },
                      frame.actor,
                    ),
                )
                .map((a) => a.id)
            : [];
        }
        if (o === '$used-captain-cards')
          return state.cards
            .filter(
              (c) =>
                c.owner === (frame.actor === 'mastermind' ? 'mastermind' : state.captain) &&
                c.status === 'used' &&
                c.once,
            )
            .map((c) => c.id);
        if (o === '$corpses-after-self-move') {
          if (!env.area) return [];
          const area = permitsMove(state, frame.owner, env.area as Area)
            ? env.area
            : state.characters[frame.owner]?.area;
          return select(
            pack,
            state,
            {
              kind: 'dead',
              where: {
                cmp: 'eq',
                left: { field: 'area', target: '$it' },
                right: area ?? '',
              },
            },
            env,
          );
        }
        if (
          ['$adjacent-self', '$adjacent-target', '$adjacent-any-self', '$adjacent-corpse'].includes(
            o,
          )
        ) {
          const self = o.endsWith('self');
          const c = state.characters[self ? frame.owner : (env.target ?? '')];
          if (!c && env.target?.startsWith('victim:')) {
            const area = env.target.split(':')[1] as Board;
            return [destination(area, ['horizontal']), destination(area, ['vertical'])];
          }
          const origin = (self ? env.effectiveArea : undefined) as Area | undefined;
          const area = origin ?? c?.area;
          return c && area && area !== 'far'
            ? [destination(area, ['horizontal']), destination(area, ['vertical'])].filter(
                (a) =>
                  o === '$adjacent-any-self' ||
                  o === '$adjacent-corpse' ||
                  c.flags['free-movement'] ||
                  !c.forbidden.includes(a as Board),
              )
            : [];
        }
        return [ref(o, env)];
      }),
    ),
  ];
}
export function useKeys(state: Pick<EngineState, 'loop' | 'day' | 'phase'>, owner: string, ability: Ability, actor: Actor): string[] {
  const base = ability.sharedKey ?? `${owner}:${ability.id}`;
  return [
    `phase:${state.loop}:${state.day}:${state.phase}:${actor}:${base}`,
    `loop:${state.loop}:${base}`,
  ];
}
function available(
  pack: RulePack,
  state: EngineState,
  owner: string,
  ability: Ability,
  actor: Actor,
  allowEmpty = false,
): boolean {
  const [phaseKey, loopKey] = useKeys(state, owner, ability, actor);
  if (
    (!ability.mandatory && (state.uses[phaseKey!] ?? 0) >= 1) ||
    (ability.loopLimit !== undefined && (state.uses[loopKey!] ?? 0) >= ability.loopLimit)
  )
    return false;
  const counter = goodwillCounter(pack.module, state.ex, actor, ability.id);
  if (ability.threshold !== undefined && effective(state, owner, counter) < ability.threshold)
    return false;
  const frame = makeFrame(state, owner, ability, actor, false, false);
  const areaChoice = frame.steps[0]?.choices?.find((c) => c.key === 'areaMode');
  if (
    areaChoice
      ? !options(pack, state, frame, areaChoice).some((areaMode) =>
          test(
            pack,
            state,
            ability.condition,
            environment(state, { ...frame, choices: { areaMode } }),
          ),
        )
      : !test(pack, state, ability.condition, environment(state, frame))
  )
    return false;
  // Initial legal target is required to declare an optional ability. Later empty steps are skipped.
  return allowEmpty || canBind(pack, state, frame, 0);
}
function canBind(pack: RulePack, state: EngineState, frame: Frame, index: number): boolean {
  const spec = frame.steps[0]?.choices?.[index];
  if (!spec) return true;
  for (const option of options(pack, state, frame, spec)) {
    const candidate = clone(frame);
    candidate.choices[spec.key] = option;
    if (canBind(pack, state, candidate, index + 1)) return true;
  }
  return Boolean(spec.optional || spec.allowEmpty);
}
export function makeFrame(
  state: EngineState,
  owner: string,
  ability: Ability,
  actor: Actor,
  cleanup = false,
  allocate = true,
): Frame {
  const steps = clone(ability.steps);
  if (ability.id === 'scholar-clear' && !['MC', 'WM', 'AHR'].includes(state.setup.module))
    steps.splice(1);
  return {
    id: allocate ? `source-${++state.serial}` : 'preview',
    source: ability.source,
    owner,
    actor,
    kind: ability.mandatory ? 'mandatory' : 'ability',
    steps,
    step: 0,
    choices: {},
    bound: ability.declarationArea ? { areaMode: ability.declarationArea } : {},
    ability,
    cleanup,
  };
}
/** Static native ownership envelope; a false result rules out every hidden
 * identity and counter assignment before asking about a current activation. */
export function canOfferMastermindGoodwill(pack: RulePack, character: string, ability: Ability): boolean {
  const alternate = pack.characters[character]?.mastermindGoodwill;
  return !!(alternate && (!alternate.ability || alternate.ability === ability.id)) ||
    Object.values(pack.identities).some(identity => identity.puppet) ||
    pack.module === 'AHR' && !!pack.plots['傀儡之线'];
}

/** Native ability-area routing may change the scope before a declaration. */
export function hasVirtualAbilityArea(pack: RulePack, character: string): boolean {
  return !!pack.characters[character]?.abilityArea || character === 'UP主';
}

/** Static union of native area routes, before hidden ownership/eligibility.
 * Extra routes can retain a source; only the ordinary selector proves legality. */
export function sourceAbilityAreaModes(pack: RulePack, state: EngineState, owner: string,
  ability: Ability, actor: Actor): readonly string[] {
  if (ability.declarationArea) return [ability.declarationArea];
  const character = state.characters[owner];
  if (!character) return [''];
  const rule = pack.characters[character.character]?.abilityArea;
  if (rule && actor === rule.actor) return rule.modes;
  return character.character === 'UP主' ? ['actual', 'streamer'] : [''];
}

export function abilities(
  pack: RulePack,
  state: EngineState,
  timing: Ability['timing'],
  mandatory: boolean,
  actor: Actor,
  only?: string,
  abilityId?: string,
  nativeAbility?: Ability,
): { owner: string; ability: Ability }[] {
  const result: { owner: string; ability: Ability }[] = [];
  if (only && nativeAbility && !publicStatusGuard(pack, state, nativeAbility, only)) return result;
  // Inspect the native declarations before reading state-dependent ownership.
  // In particular an empty timing must not require unrelated hidden identities.
  const potentiallyTimed = (a: Ability) => (!nativeAbility || a === nativeAbility) && (!abilityId||a.id===abilityId) && Boolean(a.mandatory) === mandatory &&
    (a.timing === timing || (timing === 'mastermind-abilities' && a.timing === 'protagonist-abilities'));
  const relevantIdentityAbilities = Object.values(pack.identities).flatMap(d => d.abilities.filter(potentiallyTimed));
  const identityTiming = relevantIdentityAbilities.length > 0;
  const characterTiming = Object.values(pack.characters).some(d => d.abilities.some(potentiallyTimed));
  const plotTiming = Object.values(pack.plots).some(d => d.abilities.some(potentiallyTimed));
  if (!identityTiming && !characterTiming && !plotTiming &&
      !pack.moduleAbilities.some(({ ability }) => potentiallyTimed(ability))) return result;
  // Eligibility cannot inspect interpreter queues, observation output or ID
  // allocation. Exclude those fields from this read-only native projection so
  // adding an earlier simultaneous frame does not reconstruct the same domain.
  const eligibility = filterStateKeys(state as unknown as Record<string, unknown>, key =>
    !['serial', 'frames', 'batch', 'pending', 'observations', 'audit', 'receipts', 'choices', 'revision'].includes(key)) as unknown as EngineState;
  for (const id of Object.keys(state.characters)) {
    if (only && id !== only) continue;
    const owned = projectRelatedState(state, eligibility, `abilities:${timing}:${mandatory}:${actor}:${id}:${abilityId??'*'}:${nativeAbility ? canonical(nativeAbility) : '*'}`, state => {
      const result: { owner: string; ability: Ability }[] = [];
      for (const c of [state.characters[id]!]) {
    if (only && c.id !== only) continue;
    const cardScope = ['death', 'incident-completed', 'loop-end'].includes(timing);
    if (
      !cardScope &&
      c.status !== 'alive' &&
      !(c.status === 'dead' && timing === 'mastermind-abilities' && c.identity === '鬼魂')
    )
      continue;
    const idAbilities = identityTiming ? ownedIdentityAbilities(pack, state, c.id, relevantIdentityAbilities) : [];
    const characterAbilities = pack.characters[c.character]?.abilities ?? [];
    for (const ability of [...idAbilities, ...characterAbilities]) {
      if (!potentiallyTimed(ability)) continue;
      const alternate = pack.characters[c.character]?.mastermindGoodwill;
      const mastermindGoodwill =
        timing === 'mastermind-abilities' &&
        ability.timing === 'protagonist-abilities' &&
        canOfferMastermindGoodwill(pack, c.character, ability) &&
        refusal(pack, state, c.id) !== 'none' &&
        ((alternate && (!alternate.ability || alternate.ability === ability.id) &&
          effective(state, c.id, 'goodwill') >= alternate.minimum) ||
          pack.identities[c.identity]?.puppet ||
          (pack.module === 'AHR' && state.setup.x.includes('傀儡之线')));
      if (
        (ability.timing === timing || mastermindGoodwill) &&
        Boolean(ability.mandatory) === mandatory
      ) {
        let adjusted =
          mastermindGoodwill && alternate?.overrideThreshold !== undefined ? { ...ability, threshold: alternate.overrideThreshold } : ability;
        const rule = pack.characters[c.character]?.abilityArea;
        const usesMarker =
          rule && actor === rule.actor && (c.status === 'alive' || timing === 'death');
        const virtualArea = usesMarker
          ? state.setup.characters.find((t) => t.id === c.id)?.[rule.publicMarker]
          : c.character === 'UP主' && (c.status === 'alive' || timing === 'death')
            ? state.characters[state.flags['streamer-target'] ?? '']?.area
            : undefined;
        if (usesMarker && virtualArea && !mandatory && rule.selection === 'before-declaration') {
          const chosen = state.flags['ability-area:' + c.id];
          const modes = chosen ? [chosen] : rule.modes;
          for (const mode of modes) {
            const variant = { ...adjusted, declarationArea: mode };
            if (available(pack, state, c.id, variant, actor))
              result.push({ owner: c.id, ability: variant });
          }
          continue;
        }
        if (virtualArea && adjusted.steps[0])
          adjusted = {
            ...adjusted,
            steps: [
              {
                ...adjusted.steps[0],
                choices: [
                  {
                    key: 'areaMode',
                    options: usesMarker ? rule.modes : ['actual', 'streamer'],
                  },
                  ...(adjusted.steps[0].choices ?? []),
                ],
              },
              ...adjusted.steps.slice(1),
            ],
          };
        if (available(pack, state, c.id, adjusted, actor, mandatory))
          result.push({ owner: c.id, ability: adjusted });
      }
    }
      }
      return result;
    });
    result.push(...owned);
  }
  if ((!only||only.startsWith('plot:')) && plotTiming)
    for (const name of only?[only.slice(5)]:[state.setup.y, ...state.setup.x])
      for (const a of pack.plots[name]?.abilities ?? []) {
        if (nativeAbility && a !== nativeAbility) continue;
        if(only && !projectStateValue(state,'adopted:'+name+':'+a.id,s=>ownsPlotAbility(pack,s,name,a)))continue;
        if(abilityId&&a.id!==abilityId)continue;
        if (a.id === 'loss' && name === state.setup.y && state.flags['alternate-y']) continue;
        if (
          a.timing === timing &&
          Boolean(a.mandatory) === mandatory &&
          available(pack, state, `plot:${name}`, a, actor)
        )
          result.push({ owner: `plot:${name}`, ability: a });
      }
  if (!only && plotTiming && timing === 'loop-end' && mandatory && state.flags['alternate-y'])
    for (const a of pack.plots[state.flags['alternate-y']]?.abilities ?? [])
      if (a.id === 'loss' && available(pack, state, `plot:${state.flags['alternate-y']}`, a, actor))
        result.push({ owner: `plot:${state.flags['alternate-y']}`, ability: a });
  if (!only||pack.moduleAbilities.some(entry=>entry.owner===only))
    for (const { owner, ability } of pack.moduleAbilities)
      if (
        (!nativeAbility || ability === nativeAbility) &&
        (!only||owner===only) && (!abilityId||ability.id===abilityId) &&
        ability.timing === timing &&
        Boolean(ability.mandatory) === mandatory &&
        available(pack, state, owner, ability, actor)
      )
        result.push({ owner, ability });
  return result;
}

/** Derive possible declarations without reading hidden ownership or constructing a private menu. */
export function optionalSourceActions(pack:RulePack,state:EngineState,timing:Ability['timing']):Extract<Choice,{kind:'ability'}>[] {
  const timed=(a:Ability)=>!a.mandatory&&(a.timing===timing||timing==='mastermind-abilities'&&a.timing==='protagonist-abilities');
  const result:Extract<Choice,{kind:'ability'}>[]=[];
  const identityIds=[...new Set(Object.values(pack.identities).flatMap(d=>d.abilities.filter(timed).map(a=>a.id)))];
  for(const c of Object.values(state.characters))for(const id of new Set([
    ...identityIds,...(pack.characters[c.character]?.abilities.filter(timed).map(a=>a.id)??[]),
  ]))result.push({kind:'ability',owner:c.id,ability:id});
  for(const p of Object.values(pack.plots))for(const a of p.abilities.filter(timed))
    result.push({kind:'ability',owner:'plot:'+p.name,ability:a.id});
  for(const {owner,ability}of pack.moduleAbilities)if(timed(ability))result.push({kind:'ability',owner,ability:ability.id});
  return result;
}

/** Check one native declaration, or a protocol-distinguished voluntary/automatic advance. */
export function optionalWindowIsOpen(state: EngineState, actor: Actor): boolean {
  if (state.phase === 'card-resolution')
    return actor === 'mastermind' && state.flags['cards-part'] === '1' && !state.flags['cultist-done'];
  if (!['mastermind-abilities', 'protagonist-abilities', 'day-end', 'loop-start', 'loop-end'].includes(state.phase)) return false;
  return actor === (state.phase === 'protagonist-abilities' ? state.captain : 'mastermind') && !state.flags[`passed:${state.phase}`];
}

export function resolveOptionalIntent(pack:RulePack,state:EngineState,actor:Actor,
  choice:Choice|{kind:'automatic'}|{kind:'private-advance'}):boolean {
  if (!optionalWindowIsOpen(state, actor)) return false;
  if(choice.kind==='private-advance'){
    if(actor!=='mastermind'||!canElidePrivateAdvance(pack)||state.frames.length||state.batch||state.pending)return false;
    // A private pass is always available when a menu exists; otherwise the host
    // advances automatically. Neither alternative restricts a public candidate.
    clearAbilityAreas(state);
    if(state.phase==='card-resolution')state.flags['cultist-done']='yes';
    else state.flags[`passed:${state.phase}`]='yes';
    return true;
  }
  if(choice.kind==='ability'){
    const list=abilities(pack,state,state.phase,false,actor,choice.owner,choice.ability);
    if(!list.length)return false;
    if(requestAbilityArea(pack,state,list))return true;
    decision(state,actor,'ability',[choice]);
    if(!applyNativeChoice(pack,state,choice))return false;
    recordChoiceCompletion(state,actor,choice);return true;
  }
  if(choice.kind!=='automatic'&&choice.kind!=='pass')return false;
  const exists=someStateChecks(state,optionalSourceActions(pack,state,state.phase).map(action=>({
    key:`optional-exists:${state.phase}:${actor}:${action.owner}:${action.ability}`,
    evaluate:(candidate:EngineState)=>abilities(pack,candidate,candidate.phase,false,actor,action.owner,action.ability).length>0,
  })));
  if(choice.kind==='automatic'){
    if(exists)return false;
    if(state.phase==='card-resolution')state.flags['cultist-done']='yes';
    else state.flags[`passed:${state.phase}`]='yes';
    return true;
  }
  if(!exists)return false;
  decision(state,actor,'ability',[choice]);
  if(!applyNativeChoice(pack,state,choice))return false;
  recordChoiceCompletion(state,actor,choice);return true;
}
function enqueueMandatory(
  pack: RulePack,
  state: EngineState,
  timing: Ability['timing'],
  owner?: string,
  cleanup = false,
): void {
  const frames = abilities(pack, state, timing, true, 'mastermind', owner).map((a) =>
    makeFrame(state, a.owner, a.ability, 'mastermind', cleanup),
  );
  if (frames.length)
    state.frames.unshift(
      ...frames.map((f) => ({
        ...f,
        bound: { ...f.bound, batchGroup: `mandatory:${state.serial}` },
      })),
    );
}
function decision(
  state: EngineState,
  actor: Actor,
  kind: Decision['kind'],
  choices: Choice[],
  binding?: string,
): void {
  state.pending = { id: `decision-${++state.serial}`, actor, kind, options: choices };
  if (binding) state.flags['pending-binding'] = binding;
  else delete state.flags['pending-binding'];
}
function clearAbilityAreas(state: EngineState): void {
  state.flags=filterStateKeys(state.flags,key=>!key.startsWith('ability-area:'));
}

function requestAbilityArea(
  pack: RulePack,
  state: EngineState,
  list: ReturnType<typeof abilities>,
): boolean {
  const pending = list.find(
    (a) => a.ability.declarationArea && !state.flags['ability-area:' + a.owner],
  );
  if (!pending) return false;
  const rule = pack.characters[state.characters[pending.owner]!.character]!.abilityArea!;
  decision(
    state,
    rule.actor,
    'choice',
    rule.modes.map((value) => ({ kind: 'select', value })),
    'flag:ability-area:' + pending.owner,
  );
  return true;
}

function enter(state: EngineState, phase: Phase,
  completed = { loop: state.loop, day: state.day, phase: state.phase }): void {
  delete state.announcementHold;
  const interrupted = state.endRequested && !['loop-end', 'final-guess', 'discussion'].includes(state.phase) || Boolean(state.latchedWinner);
  clearAbilityAreas(state);
  state.phase = phase;
  state.phaseEntered = false;
  announce(state, 'boundary', { phase, captain: state.captain });
  for (const audience of ['public', 'protagonists', 'mastermind'] as const)
    state.observations[audience].at(-1)!.completion = { scope: 'window', ...completed, interrupted };
}

function nextDayBoundary(state: EngineState) {
  if (state.endRequested || state.day === state.setup.days)
    return { phase: 'loop-end' as const, loop: state.loop, day: state.day };
  return { phase: 'day-start' as const, loop: state.loop, day: state.day + 1 };
}

/** Silent host bookkeeping when a completed day advances to the next day. */
export function resetDailyWindows(state: EngineState): void {
  state.flags = filterStateKeys(state.flags, key => !key.startsWith('passed:') && !key.startsWith('follow:'));
}

/** Project the first boundary only when remaining bookkeeping is silent.
 * Passing an offered day-end ability proves one path, not all continuations. */
export function settledPhaseBoundary(pack: RulePack, state: EngineState) {
  if (state.batch || state.frames.length || state.winner || state.latchedWinner || state.diagnostic)
    return;
  if (
    state.phase === 'card-resolution' && state.phaseEntered && !state.pending &&
    !state.endRequested && state.flags['cards-part'] === '3'
  )
    return { boundary: { phase: nextPhase['card-resolution']!, loop: state.loop, day: state.day } };
  if (state.phase !== 'day-end') return;
  if (state.pending) {
    if (!state.phaseEntered || state.pending.kind !== 'ability' || state.pending.actor !== 'mastermind')
      return;
    const pass = state.pending.options.find((choice) => choice.kind === 'pass');
    if (pass) return { boundary: nextDayBoundary(state), pass };
    return;
  }
  if (!state.endRequested) {
    if (!state.phaseEntered) return;
    if (!state.flags['passed:day-end'] && abilities(pack, state, 'day-end', false, 'mastermind').length)
      return;
  }
  return { boundary: nextDayBoundary(state) };
}
function visibleBoard(state: EngineState): string {
  // Attachments are visible physical pieces too. Private protection/use flags
  // remain outside this comparison, just like private information disclosures.
  const keys = ['streamer-target', 'no-protagonist-cards', 'causal-ex', 'lockdown-area'];
  const attachments = [
    ...keys.flatMap(key => state.flags[key] ? [['', key, state.flags[key]]] : []),
    ...Object.values(state.characters).flatMap(c => keys.flatMap(key =>
      c.flags[key] ? [[c.id, key, c.flags[key]]] : [])),
  ];
  return canonical({
    characters: Object.values(state.characters).map((c) => [c.id, c.area, c.status, c.counters]),
    boards: state.boards,
    ex: state.ex,
    ...(attachments.length ? { attachments } : {}),
    ...(state.curses?.length ? { curses: state.curses } : {}),
  });
}
export function incidentAreaFrom(origin: Area, mode: IncidentAreaMode): Area {
  if (origin === 'far' || mode === 'actual') return origin;
  if (mode === 'diagonal') return destination(origin, ['diagonal']);
  return ({ hospital: 'shrine', shrine: 'school', school: 'city', city: 'hospital' } as const)[
    origin
  ];
}
export function enqueueIncident(
  pack: RulePack,
  state: EngineState,
  name: string,
  culprit: string,
  actor: Actor,
  occurrence = false,
  nested = false,
): string | null {
  const definition = pack.incidents[name];
  if (!definition) return null; // AI: a forged public name with no matching entry has no effect.
  // Lockdown attaches only when its incident occurs; invoking its effect cannot seal a board.
  if (name === '封锁' && !occurrence) return null;
  if (!definition.supported) {
    state.diagnostic = `Unsupported incident: ${name}`;
    return null;
  }
  if (definition.crowdThreshold !== undefined && state.characters[culprit]?.character === 'AI')
    culprit = 'city';
  const c = state.characters[culprit];
  const behavior = c && pack.characters[c.character]?.incident;
  const steps = behavior?.execution === 'cancel' ? [] : clone(definition.steps);
  if (behavior?.execution === 'repeat' && !nested) steps.push(...clone(steps));
  const id = `source-${++state.serial}`;
  const bound: Environment = {
    beforeVisible: visibleBoard(state),
    firstOccurrence:
      occurrence &&
      state.incidents.filter((i) => i.name === name && i.day === state.day).length === 1
        ? 'yes'
        : '',
  };
  if (definition.afterIncidentSteps) steps.push(...clone(definition.afterIncidentSteps));
  let incidentAreaModes: Frame['incidentAreaModes'];
  if (c && steps[0]) {
    const baseMode = pack.identities[c.identity]?.baseIncidentArea ?? 'actual';
    const offset = pack.characters[c.character]?.incidentAreaFromBase;
    const base = incidentAreaFrom(c.area, baseMode);
    const alternative = offset && incidentAreaFrom(base, offset);
    if (offset && alternative && alternative !== base) {
      const baseKey = baseMode === offset ? 'base' : baseMode;
      incidentAreaModes = { [baseKey]: [baseMode], [offset]: [baseMode, offset] };
      steps[0].choices = [
        { key: 'areaMode', options: Object.keys(incidentAreaModes), actor: 'mastermind' },
        ...(steps[0].choices ?? []),
      ];
    } else if (baseMode !== 'actual') {
      incidentAreaModes = { [baseMode]: [baseMode] };
      bound.areaMode = baseMode;
    }
  }
  state.frames.unshift({
    id,
    source: definition.source,
    owner: culprit,
    actor,
    kind: 'incident',
    steps,
    step: 0,
    choices: {},
    bound,
    incident: name,
    incidentAreaModes,
    occurrence,
    nestedIncident: nested,
    cleanup: false,
  });
  return id;
}
function complete(pack: RulePack, state: EngineState, frame: Frame): void {
  state.flags[`completed:${frame.id}`] = 'yes';
  if (frame.bound.goodwillCompleted) {
    announce(state, 'declaration', { goodwillCompleted: frame.bound.goodwillCompleted });
    return;
  }
  if (frame.bound.incidentCompleted) {
    announce(state, 'declaration', { incidentCompleted: true });
    return;
  }
  if (frame.ability)
    for (const key of useKeys(state, frame.owner, frame.ability, frame.actor))
      // Known counts remain concrete in the established local branch. An
      // unknown historical count keeps its increment until a rule needs it.
      assignKnownOrDerivedValue(pickStateFields(state.uses, [key]), state.uses, key,
        uses => (uses[key] ?? 0) + 1, 'ability-use:' + key);
  state.audit.push({
    kind: 'source-completed',
    data: {
      id: frame.id,
      source: frame.source,
      ability: frame.ability?.id,
      incident: frame.incident,
    },
  });
  if (frame.kind === 'incident') {
    if (frame.occurrence && frame.bound.beforeVisible === visibleBoard(state))
      announce(state, 'no-effect', { day: state.day });
    if (!frame.nestedIncident)
      enqueueMandatory(pack, state, 'incident-completed', frame.owner, true);
    // Repeated execution shares this outer frame, so completion is published
    // only after every step (and never for its nested incident effects).
    if (frame.occurrence && !frame.nestedIncident) {
      enqueueFlow(state, 'incident-completion-announcement', [{ effects: [] }]);
      const notice = state.frames.at(-1)!;
      notice.cleanup = true;
      notice.bound.incidentCompleted = frame.id;
    }
  }
  if (frame.ability?.threshold !== undefined) {
    const previousFrames = new Set(state.frames);
    enqueueMandatory(pack, state, 'goodwill-completed', frame.owner, true);
    const c = state.characters[frame.owner];
    if (c?.status === 'alive' && c.identity === '童谣') {
      const ids = JSON.parse(frame.bound.targets ?? '[]') as string[];
      enqueueFlow(
        state,
        'fairytale-target-deaths',
        [{ effects: ids.map((target) => ({ op: 'kill', target })) }],
        c.id,
      );
      state.frames.at(-1)!.cleanup = true;
    }
    if (pack.module === 'AHR' && frame.ability.loopLimit === 1) {
      enqueueFlow(state, 'ahr-goodwill-world-move', [{ effects: [{ op: 'world-move' }] }]);
      state.frames.at(-1)!.cleanup = true;
    }
    const group = `completion:${frame.id}`;
    for (const child of state.frames.filter(
      (f) => !previousFrames.has(f) && f.cleanup && !f.awaiting,
    ))
      child.bound.batchGroup = group;
    if (state.phase === 'protagonist-abilities' && frame.actor !== 'mastermind') {
      enqueueFlow(state, 'goodwill-completion-announcement', [{ effects: [] }], frame.owner);
      const notice = state.frames.at(-1)!;
      notice.cleanup = true;
      notice.bound.goodwillCompleted = frame.owner;
    }
  }
}
function stageBatch(state: EngineState): void {
  const first = state.frames.shift();
  if (!first) return;
  const frames = [first];
  while (
    !first.awaiting &&
    !state.frames[0]?.awaiting &&
    first.bound.batchGroup &&
    state.frames[0]?.bound.batchGroup === first.bound.batchGroup
  )
    frames.push(state.frames.shift()!);
  state.batch = {
    frames,
    snapshot: { characters: clone(state.characters), boards: clone(state.boards), ex: state.ex },
  };
}
function bindChoices(
  pack: RulePack,
  state: EngineState,
  frame: Frame,
  specs: NonNullable<Step['choices']>,
): boolean {
  for (const spec of specs) {
    if (frame.choices[spec.key] !== undefined) continue;
    const choices = options(pack, state, frame, spec);
    if (spec.optional && choices.length) choices.push('~skip');
    if (!choices.length) {
      frame.choices[spec.key] = '';
      continue;
    }
    const actor: Actor =
      spec.actor === 'captain'
        ? state.captain
        : spec.actor?.startsWith('$')
          ? (ref(spec.actor, environment(state, frame)) as Actor)
          : ((spec.actor as Actor) ?? frame.actor);
    if (choices.length === 1) frame.choices[spec.key] = choices[0]!;
    else {
      decision(
        state,
        actor,
        'choice',
        choices.map((value) => ({ kind: 'select', value })),
        `frame:${frame.id}:${spec.key}`,
      );
      if (spec.key === 'areaMode') {
        state.pending!.areas = Object.fromEntries(
          choices.map((mode) => [
            mode,
            environment(state, { ...frame, choices: { ...frame.choices, areaMode: mode } })[
              'self.area'
            ] as Area,
          ]),
        );
      }
      return false;
    }
  }
  return true;
}

function processBatch(pack: RulePack, state: EngineState, beforeEffects?:(state:EngineState)=>boolean): void {
  const batch = state.batch!;
  if (batch.settled) { completeBatch(pack, state, batch, batch.settled); return; }
  if (batch.frames[0]?.awaiting) {
    const frame = batch.frames[0];
    state.batch = null;
    if (frame.awaiting!.every((id) => state.flags[`completed:${id}`])) {
      delete frame.awaiting;
      if (frame.step >= frame.steps.length) complete(pack, state, frame);
      else if (!state.endRequested || frame.cleanup) state.frames.unshift(frame);
    } else if (state.frames.some((child) => frame.awaiting!.includes(child.id)))
      state.frames.push(frame);
    return;
  }
  for (const frame of batch.frames) {
    const step = frame.steps[frame.step];
    if (!step) continue;
    if (!test(pack, state, step.condition, environment(state, frame))) {
      frame.bound.skipStep = 'yes';
      continue;
    }
    const specs = step.choices ?? [];
    if (
      !bindChoices(
        pack,
        state,
        frame,
        specs.filter((s) => s.key === 'areaMode'),
      )
    )
      return;
    if (
      frame.step === 0 &&
      frame.ability?.mandatory &&
      frame.choices.areaMode &&
      !test(pack, state, frame.ability.condition, environment(state, frame))
    ) {
      frame.bound.inactive = 'yes';
      frame.bound.skipStep = 'yes';
      continue;
    }
    if (step.moveOthersFromEffectiveArea) {
      const origin = environment(state, frame)['self.area'];
      const targets = Object.values(state.characters).filter(
        (c) => c.status === 'alive' && c.id !== frame.owner && c.area === origin,
      );
      step.choices = [
        ...specs,
        ...targets.map((c) => ({
          key: 'area_' + c.id,
          options: BOARDS.filter((b) => b !== origin),
        })),
      ];
      step.effects = targets.map((c) => ({ op: 'move', target: c.id, area: '$area_' + c.id }));
      delete step.moveOthersFromEffectiveArea;
    }
    if (
      !bindChoices(
        pack,
        state,
        frame,
        (step.choices ?? []).filter((s) => s.key !== 'areaMode'),
      )
    )
      return;
    if (Object.values(frame.choices).includes('~skip')) frame.bound.skipStep = 'yes';
    frame.bound.targets = JSON.stringify([
      ...new Set([
        ...(JSON.parse(frame.bound.targets ?? '[]') as string[]),
        ...Object.values(frame.choices).filter((id) => state.characters[id]?.status === 'alive'),
      ]),
    ]);
    if (
      frame.step === 0 &&
      frame.ability?.threshold !== undefined &&
      frame.actor !== 'mastermind' &&
      !frame.bound.refusalChecked &&
      !frame.bound.skipStep
    ) {
      if (!frame.bound.declared) {
        announce(state, 'declaration', {
          character: frame.owner,
          ability: frame.ability.id,
          choices: frame.choices,
        });
        frame.bound.declared = 'yes';
      }
      const mode = frame.ability.cannotRefuse ? 'none' : refusal(pack, state, frame.owner);
      if (mode === 'mandatory') {
        rejectAbility(pack, state, frame);
        frame.bound.refused = 'yes';
      } else if (mode === 'optional') {
        state.refusal = frame;
        decision(state, 'mastermind', 'refusal', [
          { kind: 'refuse', refuse: false },
          { kind: 'refuse', refuse: true },
        ]);
        return;
      }
      frame.bound.refusalChecked = 'yes';
    }
    if (
      frame.step === 0 &&
      frame.ability?.threshold !== undefined &&
      !frame.bound.refused &&
      !frame.bound.skipStep &&
      !frame.bound.communicated
    ) {
      frame.bound.communicated = 'yes';
      if (state.ll && !state.ll.communicated.includes(frame.owner)) {
        state.ll.communicated.push(frame.owner);
        announce(state, 'board', { communicatedMarker: frame.owner });
        checkSpecialVictory(state);
      }
      if (state.latchedWinner) {
        frame.bound.refused = 'game-interrupted';
      }
    }
  }
  if(beforeEffects?.(state))return;
  const intents: Intent[] = batch.frames.flatMap((f) =>
    f.bound.skipStep || f.bound.refused
      ? []
      : (f.steps[f.step]?.effects ?? []).map((effect) => ({ effect, env: environment(state, f) })),
  );
  const result = settle(pack, state, intents, state.flags);
  if (result.followChoices?.length) {
    const follow = result.followChoices[0]!;
    decision(
      state,
      follow.key.startsWith('reveal:') ? 'mastermind' : state.captain,
      'choice',
      follow.options.map((value) => ({ kind: 'select', value })),
      `flag:${follow.key}`,
    );
    return;
  }
  // Publishing this batch is a native interpreter boundary. The retained
  // cursor resumes completion/cleanup once, after consumers inspect the result.
  // A later source must not be explored merely to decide the current batch.
  batch.settled = result;
}
function completeBatch(pack: RulePack, state: EngineState, batch: BatchWork, result: Settlement): void {
  state.batch = null;
  const continuations: Frame[] = [];
  const children = new Map<string, string[]>();
  const addChild = (parent: string, child: string) =>
    children.set(parent, [...(children.get(parent) ?? []), child]);
  for (const invocation of result.invoked.reverse()) {
    const child = enqueueIncident(
      pack,
      state,
      invocation.name,
      invocation.culprit,
      invocation.actor as Actor,
      false,
      invocation.nested,
    );
    if (child) addChild(invocation.parent, child);
  }
  for (const invocation of result.goodwill ?? []) {
    const c = state.characters[invocation.target];
    const ability =
      c && pack.characters[c.character]?.abilities.find((a) => a.id === invocation.ability);
    if (ability) {
      const frame = makeFrame(
        state,
        invocation.target,
        { ...ability, threshold: 0, cannotRefuse: true },
        invocation.actor as Actor,
      );
      state.frames.unshift(frame);
      addChild(invocation.parent, frame.id);
    }
  }
  for (const f of batch.frames) {
    if (f.bound.refused || f.bound.inactive) continue;
    f.step++;
    delete f.bound.skipStep;
    // Keep earlier named bindings, but require fresh choices for subsequent steps.
    for (const spec of f.steps[f.step]?.choices ?? []) delete f.choices[spec.key];
    if (children.has(f.id)) {
      f.awaiting = children.get(f.id)!;
      continuations.push(f);
    } else if (f.step < f.steps.length) continuations.push(f);
    else complete(pack, state, f);
  }
  // Subsequent source steps wait behind all due mandatory cleanup.
  state.frames.push(...continuations);
  const deathFrames: Frame[] = [];
  for (const id of result.died) {
    deathFrames.push(
      ...abilities(pack, state, 'death', true, 'mastermind', id).map((a) =>
        makeFrame(state, a.owner, a.ability, 'mastermind', true),
      ),
    );
    const dead = state.characters[id]!;
    const reaction = projectRelatedState(state, pickStateFields(dead, ['identity']),
      'death-partner-reaction:' + id, character => pack.identities[character.identity]?.partnerReaction);
    const counterpart = reaction?.survivor;
    if (reaction && counterpart)
      for (const c of Object.values(state.characters).filter(
        (c) => c.status === 'alive' && projectRelatedState(state, pickStateFields(c, ['identity']),
          'death-partner-survivor:' + c.id + ':' + counterpart, character => character.identity === counterpart),
      ))
        deathFrames.push({
          id: `source-${++state.serial}`,
          source: pack.identities[counterpart]!.source,
          owner: c.id,
          actor: 'mastermind',
          kind: 'mandatory',
          steps: [{ effects: [{ op: 'counter', target: c.id, counter: 'paranoia', amount: reaction.paranoia }] }],
          step: 0,
          choices: {},
          bound: {},
          cleanup: true,
        });
  }
  if (deathFrames.length) {
    const group = `death:${++state.serial}`;
    state.frames.unshift(
      ...deathFrames.map((f) => ({ ...f, bound: { ...f.bound, batchGroup: group } })),
    );
  }
  const due = (state.delayed ?? []).filter(
    (t) => t.loop === state.loop && t.day === state.day && t.timing === state.phase,
  );
  state.delayed = (state.delayed ?? []).filter((t) => !due.includes(t));
  for (const task of due) {
    const f: Frame = {
      id: `source-${++state.serial}`,
      source: 'immediate-due',
      owner: '',
      actor: 'mastermind',
      kind: 'mandatory',
      steps: [{ effects: task.effects }],
      step: 0,
      choices: {},
      bound: task.env,
      cleanup: true,
    };
    state.frames.unshift(f);
  }
}
function rejectAbility(pack: RulePack, state: EngineState, frame: Frame): void {
  announce(state, 'refused', { character: frame.owner, ability: frame.ability!.id });
  frame.bound.refused = 'yes';
  frame.bound.refusalChecked = 'yes';
  if (pack.module === 'WM') {
    state.ex++;
    state.flags['ex-increased'] = 'yes';
    announce(state, 'board', { ex: state.ex });
  }
}
export function resetLoop(pack: RulePack, state: EngineState): void {
  const before = forkWorkingState(state);
  for (const config of state.setup.characters) {
    const c = state.characters[config.id]!,
      def = pack.characters[c.character]!;
    const id=c.id;
    const arrival = def.construction?.arrival;
    assignDerivedValue({configuration:config,loop:state.loop},c,'status',snapshot=>{
      if (!arrival) return 'alive';
      if (arrival.timing === 'day-start') return 'absent';
      return compareStateProperty(snapshot.configuration, arrival.parameter, 'le', snapshot.loop) ? 'alive' : 'absent';
    },'reset-status:'+id);
    const area=(setup:GameSetup)=>setup.characters.find(c=>c.id===id)!.initialArea??def.initial[0]??'hospital';
    assignDerivedValue(state.setup,c,'area',area,'reset-area:'+id);
    assignDerivedValue(state.setup,c,'initialArea',area,'reset-area:'+id);
    c.counters = zeroCounters();
    c.flags = {};
    c.forbidden = [...def.forbidden];
    assignDerivedValue(c,c,'identity',snapshot=>snapshot.character==='临时工'?'平民':snapshot.initialIdentity,'reset-identity:'+id);
    if(pack.plots['虚幻世界'])assignDerivedValue({characters:state.characters,setup:state.setup},c,'flags',(snapshot):Record<string,string>=>{
      const c=snapshot.characters[id]!,config=snapshot.setup.characters.find(c=>c.id===id)!;
      return snapshot.setup.y==='虚幻世界'&&c.initialIdentity==='强迫症'&&!config.reverseIdentity&&
        !['局外人','模仿犯'].includes(c.character)?{'y-obsessive':'yes'}:{};
    },'reset-flags:'+id);
  }
  for (const c of Object.values(state.characters).filter((c) => c.character === '临时工？')) {
    c.status = 'absent';
    c.area = 'city';
    c.counters = zeroCounters();
    c.flags = {};
    const id=c.id;
    assignDerivedValue(c,c,'identity',snapshot=>snapshot.initialIdentity,'replacement-identity:'+id);
  }
  state.boards = { hospital: 0, shrine: 0, city: 0, school: 0 };
  state.cards = state.cards.map((c) => ({
    ...c,
    status: c.status === 'removed' ? 'removed' : 'hand',
  }));
  state.day = 1;
  state.failed = false;
  state.protagonistDead = false;
  state.endRequested = false;
  state.protected = false;
  state.flags = {};
  state.uses = {};
  state.placements = [];
  state.curses = [];
  state.delayed = (state.delayed ?? []).filter((t) => t.loop >= state.loop);
  if (pack.module !== 'WM') state.ex = 0;
  if (pack.module === 'AHR') {
    for (const actor of seats)
      if (!state.cards.some((c) => c.owner === actor && c.kind === 'paranoia+2'))
        state.cards.push({
          id: `${actor}-paranoia+2`,
          owner: actor,
          kind: 'paranoia+2',
          once: true,
          status: 'hand',
        });
    if (!state.cards.some((c) => c.owner === 'mastermind' && c.kind === 'goodwill+1'))
      state.cards.push({
        id: 'mastermind-goodwill+1',
        owner: 'mastermind',
        kind: 'goodwill+1',
        once: false,
        status: 'hand',
      });
    if (state.loop === 1) grantCard(state, 'mastermind', 'despair+1');
  }
  publishChanges(before, state);
}
export function startLoop(pack: RulePack, state: EngineState): void {
  const effects: Intent[] = [];
  const grant = (side: 'mastermind' | 'protagonists', card: 'hope+1' | 'despair+1') =>
    effects.push({ effect: { op: 'grant', side, card }, env: {} });
  for (const c of Object.values(state.characters)) {
    if (c.status !== 'alive') continue;
    if (!state.appeared.includes(c.id)) state.appeared.push(c.id);
    if (pack.characters[c.character]?.loopShrineIntrigue)
      effects.push({
        effect: { op: 'counter', target: 'shrine', counter: 'intrigue', amount: 1 },
        env: {},
      });
    if (c.revealed && c.identity === lifecycle.revealedFriend.identity)
      effects.push({
        effect: { op: 'counter', target: c.id, counter: 'goodwill', amount: lifecycle.revealedFriend.goodwill },
        env: {},
      });
    const previous = state.previousLoop?.characters[c.id];
    if (previous && c.identity === '因果残片') {
      if (previous.status === 'dead') grant('mastermind', 'despair+1');
      if (previous.status === 'alive' && previous.counters.goodwill + previous.counters.hope >= 2)
        grant('protagonists', 'hope+1');
    }
    if (state.previousLoop && state.previousLoop.ex >= 3 && c.identity === '叙述者')
      grant('protagonists', 'hope+1');
    if (
      previous &&
      previous.counters.goodwill + previous.counters.hope > 0 &&
      state.setup.x.includes(lifecycle.previousFriend.plot)
    )
      effects.push({
        effect: { op: 'counter', target: c.id, counter: 'paranoia', amount: lifecycle.previousFriend.paranoia },
        env: {},
      });
  }
  if (pack.plots['超越世界线'] && state.setup.x.includes('超越世界线')) {
    if (state.loop % 2 === 0) grant('mastermind', 'despair+1');
    if (state.loop === state.setup.loops)
      grant('protagonists', 'hope+1');
  }
  if (effects.length)
    enqueueFlow(state, 'loop-start-base', [{ effects: effects.map((i) => i.effect) }]);
  for (const c of Object.values(state.characters).filter(
    (c) => c.status === 'alive' && c.character === lifecycle.startCounter.owner,
  ))
    enqueueFlow(
      state,
      'scholar-start',
      [
        {
          choices: [{ key: 'counter', options: [...lifecycle.startCounter.counters] }],
          effects: [{ op: 'counter', target: c.id, counter: '$counter', amount: lifecycle.startCounter.amount }],
        },
      ],
      c.id,
    );
  if (state.previousLoop && (state.setup.y === '因果之绊' || state.setup.x.includes('诸神之骰'))) {
    const targets = Object.values(state.characters)
      .filter(
        (c) => c.status === 'alive' && state.previousLoop!.characters[c.id]?.status === 'dead',
      )
      .map((c) => c.id);
    if (targets.length)
      enqueueFlow(state, 'previous-death-ex', [
        {
          choices: [{ key: 'target', options: targets }],
          effects: [{ op: 'flag', target: '$target', key: 'causal-ex' }],
        },
      ]);
  }
  if (state.previousLoop && state.previousLoop.ex <= 2 && state.setup.x.includes('隔离病房惊魂记'))
    enqueueFlow(state, 'quarantine', [{ effects: [{ op: 'ex', amount: 1 }] }]);
  if (state.ex >= 2 && state.setup.x.includes('疯狂的真相'))
    state.flags['alternate-y'] = state.setup.alternateY ?? '';
}
/** Native host bookkeeping, independently callable for an already-observed day start. */
export function startDay(pack: RulePack, state: EngineState): void {
  const before = forkWorkingState(state);
  for (const c of Object.values(state.characters))
    assignDerivedValue(pickStateFields(c,['flags']),c,'flags',snapshot=>
      filterStateKeys(snapshot.flags,key=>key!=='immobile'),'day-start-flags:'+c.id);
  delete state.flags['mad-night-today'];
  for (const c of state.setup.characters) {
    const arrival = pack.characters[c.character]?.construction?.arrival;
    if (arrival?.timing === 'day-start' && compareStateProperty(c, arrival.parameter, 'eq', state.day) &&
        (c.enterLoop ?? 1) <= state.loop && state.characters[c.id]!.status === 'absent')
      state.characters[c.id]!.status = 'alive';
  }
  for (const c of Object.values(state.characters)) {
    const rule = pack.characters[c.character]?.construction?.replacement;
    const replacement = rule && state.characters[c.id + rule.idSuffix];
    if (rule && c.status === 'dead' && replacement?.status === 'absent') {
      replacement.status = 'alive'; replacement.area = rule.area;
    }
  }
  for (const c of Object.values(state.characters))
    if (c.status === 'alive' && !state.appeared.includes(c.id)) state.appeared.push(c.id);
  publishChanges(before, state);
  if (pack.module === 'WM' && state.day === 1 && state.ex >= 1)
    enqueueFlow(state, 'wm-invocation', [{
      choices: [{ key: 'target', options: { kind: 'alive' }, optional: true }],
      effects: [{ op: 'counter', target: '$target', counter: 'goodwill', amount: 2 }],
    }], '', state.captain);
}

/** Completes the three card stages; all native card instances participate. */
export function finishCards(state: EngineState): void {
  const hopeCount = state.cards.filter(c => c.status === 'set' && c.kind === 'hope+1').length;
  for (const c of state.cards) c.status = resolvedCardStatus(c, hopeCount);
  state.placements = [];
  delete state.flags['cultist-done'];
  for (const c of Object.values(state.characters)) {
    for (const key of transientCardFlags) delete c.flags[key];
  }
}

/** A native footprint proof for a public card window. The ordinary private menu
 * is unchanged. Only transient block-bypass writes with no later limited use can
 * be irrelevant, and only when the public cards cannot exercise that bypass. */
export function independentCardInterlude(pack: RulePack, state: EngineState): Ability[] | undefined {
  if (!canElidePrivateAdvance(pack)) return;
  const placements = state.placements.map(p => ({ target: p.target,
    kind: state.cards.find(c => c.id === p.card)!.kind }));
  const kinds = placements.map(p => p.kind);
  if (kinds.includes('block-intrigue') && kinds.some(kind => /^intrigue[+-]/.test(kind))) {
    // Legal setup IDs are disjoint from boards. Keep arbitrary invalid raw
    // states conservative rather than applying that construction guarantee.
    if (BOARDS.some(board => Object.hasOwn(state.characters, board))) return;
    for (const target of new Set(placements.map(p => p.target))) {
      // Overapproximate every character as a possible board-card receiver in
      // every legal area. No hidden character, status, identity or area is read.
      // A receiver with no direct card has only one board's group, already
      // represented by that board target (including a legal character ID far).
      const inheritedAreas: (Area | undefined)[] = BOARDS.includes(target as Board)
        ? [undefined] : [undefined, ...BOARDS, 'far'];
      for (const area of inheritedAreas) {
        const group = cardTargetGroup(placements, target, area);
        if (group.some(p => p.kind === 'block-intrigue') && group.some(p => /^intrigue[+-]/.test(p.kind))) return;
      }
    }
  }
  const abilities = [...Object.values(pack.characters), ...Object.values(pack.identities), ...Object.values(pack.plots)]
    .flatMap(definition => definition.abilities).concat(pack.moduleAbilities.map(entry => entry.ability));
  const interlude = abilities.filter(ability => ability.timing === 'card-resolution' && !ability.mandatory);
  const readsTransient = (node: unknown): boolean => !!node && typeof node === 'object' &&
    (Array.isArray(node) ? node.some(readsTransient) :
      ('flag' in node && (transientCardFlags as readonly unknown[]).includes(node.flag)) || Object.values(node).some(readsTransient));
  if (abilities.some(readsTransient) || Object.values(pack.incidents).some(readsTransient)) return;
  if (interlude.some(ability => ability.threshold !== undefined || ability.loopLimit !== undefined || ability.sharedKey ||
      ability.steps.some(step => step.effects.some(effect => effect.op !== 'flag' || effect.target !== '$self' ||
        !(transientCardFlags as readonly string[]).includes(effect.key))) ||
      abilities.some(other => other.id === ability.id && (other.timing !== 'card-resolution' || other.loopLimit !== undefined || other.sharedKey)))) return;
  return interlude;
}

/** Public flip binds the already-submitted native instances. */
export function revealCards(state: EngineState): void {
  announce(state, 'cards', {
    placements: state.placements.map(p => ({ owner: placementOwner(state, p), target: p.target,
      kind: state.cards.find(c => c.id === p.card)!.kind })),
  });
  state.flags['cards-part'] = '0';
  delete state.flags['cards-complete'];
}

/** One step of the already-established card resolution, with native ordering and
 * its own optional interlude. It never enters another phase or submits a card. */
export function settleCardSource(pack: RulePack, state: EngineState): 'active' | 'complete' {
  if (state.flags['cards-complete']) return 'complete';
  const part = Number(state.flags['cards-part']);
  if (!Number.isInteger(part) || part < 0 || part > 3)
    throw Error('Card resolution requires an established public flip');
  if (part === 1 && !state.flags['cultist-done']) {
    const available = abilities(pack, state, 'card-resolution', false, 'mastermind');
    if (requestAbilityArea(pack, state, available)) return 'active';
    if (available.length) {
      decision(state, 'mastermind', 'ability', [{ kind: 'pass' },
        ...available.map(a => ({ kind: 'ability' as const, owner: a.owner, ability: a.ability.id }))]);
      return 'active';
    }
    state.flags['cultist-done'] = 'yes';
  }
  if (part < 3) { resolveCards(pack, state, part); return 'active'; }
  finishCards(state);
  state.flags['cards-complete'] = 'yes';
  return 'complete';
}

/** Character lifecycle deaths share the normal mandatory settlement group. */
export function dayEndSpecials(state: EngineState): void {
  const specials: Intent[] = Object.values(state.characters)
    .filter(c => c.status === 'alive' && c.character === lifecycle.dayEndDeath.owner &&
      COUNTERS.reduce((n, k) => n + c.counters[k], 0) >= lifecycle.dayEndDeath.minimumTotal)
    .map(c => ({ effect: { op: 'kill', target: c.id }, env: {} }));
  if (specials.length) state.frames.push({ id: `source-${++state.serial}`, source: 'character.parttimer',
    owner: '', actor: 'mastermind', kind: 'mandatory', steps: [{ effects: specials.map(i => i.effect) }],
    step: 0, bound: { batchGroup: state.frames[0]?.bound.batchGroup ?? `mandatory:${state.serial}` },
    choices: {}, cleanup: false });
}

/** Host preconditions applied before the native loop-end abilities are selected. */
export function prepareLoopEnd(state: EngineState): void {
  if (state.revealedIdentities.some(r => r.loop === state.loop &&
      ['主谋', lifecycle.borrowed.identity, '魔术师'].includes(r.identity)))
    state.flags['classified-revealed'] = 'yes';
}

/** The first incident's marker is one established day-end choice, not an optional action search. */
export function establishStreamerMarker(state: EngineState): void {
  const firstIncident = state.incidents.find(i => i.loop === state.loop);
  const streamer = Object.values(state.characters).find(c => c.character === 'UP主' && c.status === 'alive');
  if (streamer && firstIncident?.day === state.day)
    enqueueFlow(state, 'streamer-first-incident', [{
      choices: [{ key: 'target', options: { kind: 'alive', where: { any: [
        { attribute: '少年', target: '$it' }, { attribute: '少女', target: '$it' },
      ] } } }], effects: [{ op: 'flag', key: 'streamer-target', value: '$target' }],
    }], streamer.id);
}

/** Consequences of the established occurrence, after its complete body and reactions. */
export function settleIncidentConsequences(state: EngineState): boolean {
  if (state.phase !== 'incident') return false;
  if (state.flags['hound-due']) {
    delete state.flags['hound-due'];
    enqueueFlow(state, 'hound-death', [{ effects: [{ op: 'protagonist-death' }] }]);
    return true;
  }
  if (state.flags['end-after-incident']) { state.endRequested = true; return true; }
  return false;
}

/** One public discussion decision or its unanimous final-answer transition. */
export function establishDiscussionDecision(pack: RulePack, state: EngineState): void {
  if (state.phase !== 'discussion') return;
  if (state.flags['final-guess-votes']) {
    const votes = JSON.parse(state.flags['final-guess-votes']) as string[];
    const actor = seats.find(p => !votes.includes(p));
    if (!actor) { delete state.flags['final-guess-votes']; prepareFinalGuess(state); return; }
    decision(state, actor, 'choice', [{ kind: 'vote-final-guess', agree: true }, { kind: 'vote-final-guess', agree: false }]);
    return;
  }
  decision(state, state.captain, 'continue', [
    { kind: 'continue' }, ...(pack.module === 'FS' ? [] : [{ kind: 'request-final-guess' as const }]),
  ]);
}

/** Only retained tasks due in the currently observed window are established. */
export function establishScheduled(state: EngineState): void {
  const due = (state.delayed ?? []).filter(t => t.loop === state.loop && t.day === state.day && t.timing === state.phase);
  state.delayed = (state.delayed ?? []).filter(t => !due.includes(t));
  for (const task of due) {
    enqueueFlow(state, 'delayed', [{ effects: task.effects }], task.env.self ?? '');
    Object.assign(state.frames.at(-1)!.bound, task.env);
  }
}

export function establishWorldMemory(pack: RulePack, state: EngineState): void {
  if (state.phase === 'loop-end' && pack.module === 'WM' && state.ex >= 2)
    enqueueFlow(state, 'wm-ancestral-memory', [{ effects: [{ op: 'reveal-rule', rule: state.setup.x[0]! }] }]);
  if (state.phase === 'day-end' && pack.module === 'WM' && state.ex >= 4)
    enqueueFlow(state, 'wm-madness', [{ effects: [{ op: 'protagonist-death' }] }]);
}

export function establishMandatoryGoodwill(pack: RulePack, state: EngineState): void {
  for (const c of Object.values(state.characters).filter(c => c.status === 'alive' &&
    pack.characters[c.character]?.mandatoryFirstMastermindAbility && refusal(pack, state, c.id) !== 'none')) {
    const a = pack.characters[c.character]!.abilities[0]!;
    state.frames.push(makeFrame(state, c.id, { ...a, mandatory: true }, 'mastermind'));
  }
}

/** The HSA day-end entry has an ordered curse prelude before mandatory sources.
 * Both the ordinary driver and local source verifier resume this same native entry. */
export function establishHorrorDayEnd(pack: RulePack, state: EngineState): void {
  if (pack.module !== 'HSA' || state.phaseEntered) return;
  if (!state.flags[`curses:${state.day}`]) {
        state.flags[`curses:${state.day}`] = 'yes';
        delete state.flags['curse-no-target'];
        const group = `curses:${++state.serial}`;
        for (const curse of state.curses ?? []) {
          if (BOARDS.includes(curse.target as Board)) {
            const targets = Object.values(state.characters)
              .filter((c) => c.status === 'alive' && c.area === curse.target)
              .map((c) => c.id);
            if (targets.length)
              enqueueFlow(state, 'curse-attach', [
                {
                  choices: [{ key: 'target', options: targets }],
                  effects: [{ op: 'curse', id: curse.id, target: '$target' }],
                },
              ]);
            else state.flags['curse-no-target'] = 'yes';
          } else {
            const c = state.characters[curse.target];
            if (!c || ['removed', 'absent'].includes(c.status)) continue;
            enqueueFlow(
              state,
              'curse-death',
              [
                { effects: [{ op: 'kill', target: c.id }] },
                { effects: [{ op: 'curse', id: curse.id, target: c.area }] },
              ],
              c.id,
            );
          }
        }
        for (const f of state.frames) f.bound.batchGroup = group;
        if (state.frames.length) return;

  }
  state.phaseEntered = true;
  checkSpecialVictory(state);
  if (state.latchedWinner) return;
  enqueueMandatory(pack, state, 'day-end');
  establishScheduled(state);
          const boards = BOARDS.filter((board) => {
            const zombies = select(
              pack,
              state,
              {
                kind: 'dead',
                where: {
                  all: [
                    { cmp: 'eq', left: { field: 'area', target: '$it' }, right: board },
                    { cmp: 'eq', left: { field: 'identity', target: '$it' }, right: '丧尸' },
                  ],
                },
              },
              {},
            ).length;
            const alive = Object.values(state.characters).filter(
              (c) => c.status === 'alive' && c.area === board,
            );
            return (
              alive.length > 0 &&
              zombies + alive.filter((c) => c.identity === '丧尸').length >
                alive.filter((c) => c.identity !== '丧尸').length
            );
          });
          if (boards.length)
            enqueueFlow(state, 'zombie-kill', [
              {
                choices: [
                  { key: 'area', options: boards },
                  {
                    key: 'target',
                    options: {
                      kind: 'alive',
                      where: {
                        cmp: 'eq',
                        left: { field: 'area', target: '$it' },
                        right: { ref: '$area' },
                      },
                    },
                  },
                ],
                effects: [{ op: 'kill', target: '$target' }],
              },
            ]);

  establishStreamerMarker(state);
  dayEndSpecials(state);
  if (state.frames.length > 1) {
    const group = `phase:${++state.serial}`;
    for (const frame of state.frames) frame.bound.batchGroup = group;
  }
}
export function resumeHorrorDayEnd(pack: RulePack, state: EngineState): boolean {
  if (pack.module !== 'HSA' || state.phase !== 'day-end' || state.phaseEntered || !state.flags[`curses:${state.day}`]) return false;
  establishHorrorDayEnd(pack, state);
  return true;
}

export function settleWorldMoveAtDayEnd(pack: RulePack, state: EngineState): void {
  if (pack.module === 'AHR' && state.flags['world-moved']) {
    delete state.flags['world-moved'];
    settle(pack, state, [{ effect: { op: 'ex', amount: 1 }, env: {} }]);
  }
}

export function establishLoopPlacements(state: EngineState): void {
  if (state.flags['placements-done']) return;
  state.flags['placements-done'] = 'yes';
  for (const c of Object.values(state.characters).filter(c => c.character === lifecycle.startPlacement.owner))
    enqueueFlow(state, 'henchman-placement', [{ choices: [{ key: 'area', options: { kind: 'boards' } }],
      effects: [{ op: 'place', target: c.id, area: '$area' }] }], c.id);
}

/** Native occurrence-area choices belong to the same incident source. */
export function prepareIncidentAreas(pack: RulePack, state: EngineState): boolean {
  const identities = nativeIdentityRange(pack);
  // With no legal area-dependent trigger/prevention, no hidden role or proxy
  // choice can affect this preparation step.
  if (!Object.values(pack.identities).some(identity => identity.sameAreaIncidentSuppression !== undefined) && !identities.has('监视者') &&
      !Object.values(pack.identities).some(identity => identity.sameAreaIncidentTrigger !== undefined)) return true;
  const scheduled = state.setup.incidents.find(i => i.day === state.day);
  const culprit = scheduled && state.characters[scheduled.culprit];
  if (!culprit) return true;
  const culprits = incidentCulprits(pack, state, culprit);
  for (const owner of Object.values(state.characters)) {
    if (owner.status !== 'alive') continue;
    const proxy = incidentProxy(pack, state, owner);
    if (!proxy?.area || proxy.area === owner.area) continue;
    const key = triggerAreaKey(state, owner);
    const affects = culprits.some(c => c.status === 'alive' &&
      (owner.area === c.area || proxy.area === c.area) &&
      (hasSameAreaTrigger(pack, state, owner) ||
        suppressesIncident(pack, state, owner, c.id) ||
        (owner.identity === '监视者' && c.counters.despair > 0)));
    if (!state.flags[key] && affects) {
      decision(state, 'mastermind', 'choice', ['actual', proxy.mode].map(value => ({ kind: 'select', value })), 'flag:' + key);
      return false;
    }
  }
  return true;
}

function enqueueFlow(
  state: EngineState,
  source: string,
  steps: Step[],
  owner = '',
  actor: Actor = 'mastermind',
): void {
  state.frames.push({
    id: `source-${++state.serial}`,
    source,
    owner,
    actor,
    kind: 'mandatory',
    steps,
    step: 0,
    choices: {},
    bound: {},
    cleanup: false,
  });
}
export function placementOwner(state: EngineState, placement: EngineState['placements'][number]): Actor {
  return placement.owner ?? state.cards.find(c => c.id === placement.card)!.owner;
}
export function legalCardTarget(state: EngineState, actor: Actor, target: string): boolean {
  return projectStateValue(state,'card-legality:'+actor+':'+target,state=>{
  const ownSide = (owner: Actor) =>
    actor === 'mastermind' ? owner === 'mastermind' : owner !== 'mastermind';
  const placed = state.placements
    .filter((p) => ownSide(placementOwner(state, p)))
    .map((p) => p.target);
  if (placed.includes(target)) return false;
  if (BOARDS.includes(target as Board)) return true;
  const c = state.characters[target];
  return !!c && c.status === 'alive' && c.character !== '幻想' &&
    (actor !== 'mastermind' || !mastermindCardImmune(c.identity)) &&
    (actor === 'mastermind' || !protagonistCardBlocked(
      !!c.flags['no-protagonist-cards'], !!state.flags['ex-cards-restricted'],
      !!c.flags['causal-ex'], state.flags['streamer-target'] === c.id,
    ));
  });
}
export function legalCardTargets(state: EngineState, actor: Actor): string[] {
  return [
    ...BOARDS,
    ...Object.keys(state.characters),
  ].filter(target => legalCardTarget(state, actor, target));
}
export function cardCount(state: EngineState, actor: Actor): number {
  return actor === 'mastermind' ? Number(state.flags[`mastermind-cards:${state.day}`] ?? 3) : 1;
}
/** Bookkeeping after placement legality has been established. Faces may remain unresolved
 * in an adapted state; the concrete host executes the same code eagerly. */
export function recordCardSubmission(state: EngineState, actor: Actor,
  placements: { card: string; target: string }[], retainOwner = false): void {
  const start = state.placements.length;
  const ordered = clone(placements).sort((a, b) => a.target.localeCompare(b.target));
  state.placements.push(...ordered.map(p => retainOwner ? { ...p, owner: actor } : p));
  for (const card of state.cards) {
    if (card.owner !== actor) continue;
    const id = card.id;
    assignDerivedValue({placements:state.placements.slice(start),card}, card, 'status', snapshot =>
      snapshot.placements.some(p => p.card === id) ? 'set' : snapshot.card.status,'submitted-card:'+id+':'+start);
  }
  announce(state, 'cards', { placements: ordered.map(p => ({ owner: actor, target: p.target })) });
  announce(state, 'cards', derivedStateValue({ cards:state.cards, placements }, state.observations, snapshot => ({
    placements: snapshot.placements.map(p => ({ ...p,
      kind: snapshot.cards.find(c => c.id === p.card)!.kind })),
  })), actor === 'mastermind' ? 'mastermind' : 'protagonists');
}
export function resolveCards(pack: RulePack, state: EngineState, part: number): void {
  const intents: Intent[] = [];
  const placements = state.placements.map((p) => ({
    ...p,
    card: state.cards.find((c) => c.id === p.card)!,
  }));
  const totals = cardTotals(placements.map((p) => p.card));
  for (const target of [
    ...BOARDS,
    ...Object.values(state.characters)
      .filter((c) => c.status === 'alive')
      .map((c) => c.id),
  ]) {
    const c = state.characters[target];
    const group = cardTargetGroup(placements, target, () => affectedByBoardCards(c?.character) ? c?.area : undefined);
    const kinds = group.map((p) => p.card.kind);
    if (part === 0 && c) {
      const ordinary = cardDestination(c.area, kinds, false);
      const converted = cardDestination(c.area, kinds, true);
      const area = ordinary === converted ? ordinary :
        projectStateValue(state, 'card-movement:' + target, s =>
          cardDestination(s.characters[target]!.area, kinds, s.setup.x.includes(goodwillMovePlot)));
      if (area !== c.area) intents.push({ effect: { op: 'move', target, area }, env: {} });
    }
    if (part > 0)
      for (const original of kinds) {
        const effect = cardCounterEffect(
          original,
          kinds,
          totals,
          multipleBlocksApply(pack.module, state.ex),
        );
        if (!effect) continue;
        const { counter, amount: n, block } = effect;
        if ((part === 1 && n < 0) || (part === 2 && n > 0)) continue;
        if (
          block === 'goodwill' &&
          (!identities(state, target).some((i) => cardBypassRoles.goodwill.includes(i)) ||
            group.some((p) => p.card.kind === 'block-goodwill' && p.target !== target))
        )
          continue;
        if (block === 'paranoia') continue;
        if (
          block === 'intrigue' &&
          !Object.values(state.characters).some(
            (t) =>
              t.status === 'alive' &&
              t.flags.cultist &&
              (t.flags['cultist-area'] ?? t.area) === (c?.area ?? target),
          )
        )
          continue;
        intents.push({
          effect: {
            op: 'counter',
            target,
            counter,
            amount: n,
          },
          env: {},
        });
      }
  }
  const result = settle(pack, state, intents, state.flags);
  if (result.followChoices?.length) {
    const follow = result.followChoices[0]!;
    decision(
      state,
      state.captain,
      'choice',
      follow.options.map((value) => ({ kind: 'select', value })),
      `flag:${follow.key}`,
    );
    return;
  }
  state.flags['cards-part'] = String(part + 1);
}
function hasSameAreaTrigger(pack: RulePack, state: EngineState, owner: CharacterState): boolean {
  if (!Object.values(pack.identities).some(identity => identity.sameAreaIncidentTrigger !== undefined)) return false;
  if (owner.status !== 'alive') return false;
  const condition = pack.identities[owner.identity]?.sameAreaIncidentTrigger;
  return (
    condition !== undefined &&
    test(pack, state, condition, { self: owner.id })
  );
}
function suppressesIncident(pack: RulePack, state: EngineState, owner: CharacterState, target: string): boolean {
  const condition = pack.identities[owner.identity]?.sameAreaIncidentSuppression;
  return condition !== undefined && owner.status === 'alive' && test(pack, state, condition, { self: owner.id, target });
}

function incidentProxy(pack: RulePack, state: EngineState, owner: CharacterState) {
  const rule = pack.characters[owner.character]?.abilityArea;
  if (rule)
    return {
      mode: 'territory',
      area: state.setup.characters.find((c) => c.id === owner.id)?.[rule.publicMarker],
    };
  if (owner.character === 'UP主')
    return {
      mode: 'streamer',
      area: state.characters[state.flags['streamer-target'] ?? '']?.area,
    };
}

function triggerAreaKey(state: EngineState, owner: CharacterState): string {
  return `incident-trigger-area:${state.loop}:${state.day}:${owner.id}`;
}

function incidentCulprits(pack: RulePack, state: EngineState, original: EngineState['characters'][string]) {
  return pack.characters[original.character]?.incident?.execution === 'proxy'
    ? [original, ...Object.values(state.characters).filter((c) => c.character === '临时工？')]
    : [original];
}
export function occur(pack: RulePack, state: EngineState): void {
  const i = state.setup.incidents.find((i) => i.day === state.day);
  if (!i) return;
  const original = state.characters[i.culprit]!;
  if (pack.incidents[i.name]?.crowdThreshold !== undefined) {
    const corpses = select(
      pack,
      state,
      {
        kind: 'dead',
        where: { cmp: 'eq', left: { field: 'area', target: '$it' }, right: i.culprit },
      },
      {},
    ).length;
    const occurred = corpses >= pack.incidents[i.name]!.crowdThreshold!;
    announce(state, 'incident', { day: i.day, name: i.publicName ?? i.name, occurred });
    if (occurred) {
      state.incidents.push({
        loop: state.loop,
        day: i.day,
        name: i.name,
        publicName: i.publicName ?? i.name,
        culprit: i.culprit,
      });
      enqueueIncident(pack, state, i.name, i.culprit, 'mastermind', true);
    }
    return;
  }
  const culprits = incidentCulprits(pack, state, original);
  const identities = nativeIdentityRange(pack);
  const prophetPossible = identities.has('预言家'), watcherPossible = identities.has('监视者');
  const suppressionPossible = Object.values(pack.identities).some(identity => identity.sameAreaIncidentSuppression !== undefined);
  const sameAreaPossible = Object.values(pack.identities).some(identity => identity.sameAreaIncidentTrigger !== undefined);
  const triggerArea = (state:EngineState,owner: CharacterState) =>
    ['territory', 'streamer'].includes(state.flags[triggerAreaKey(state, owner)] ?? '')
      ? incidentProxy(pack, state, owner)?.area
      : owner.area;
  const triggered: string[] = [];
  for (const c of culprits) {
    // Qualification has no state effects. Keep its single result and joint
    // premises, rather than materializing a world for each intermediate read.
    const occurred = projectRelatedState(state, { state, name: i.name, culprit: c.id },
      'incident-qualification', ({ state, name, culprit }) => {
        const c = state.characters[culprit]!;
        // Publicly absent/dead or forbidden culprits cannot trigger. Their unused
        // historical identities and the other characters' triggers are irrelevant.
        if (c.status !== 'alive' || c.flags['no-incidents']) return false;
        // These are existential qualifications. Retain their disjunction without
        // selecting the identities of every unrelated character as a side effect.
        const ids=Object.keys(state.characters);
        const prophetAlive = prophetPossible && someStateChecks(state,ids.map(id=>({key:'incident:living-prophet:'+id,evaluate:(s:EngineState)=>{
          const t=s.characters[id]!;return t.status==='alive'&&t.identity==='预言家';
        }})));
        const prophet = suppressionPossible && someStateChecks(state,ids.map(id=>({key:'incident:prevent:'+culprit+':'+id,evaluate:(s:EngineState)=>{
          const t=s.characters[id]!;return suppressesIncident(pack,s,t,culprit)&&
            triggerArea(s,t)===s.characters[culprit]!.area;
        }})));
        const sameAreaTrigger = sameAreaPossible && someStateChecks(state,ids.map(id=>({key:'incident:same-area:'+culprit+':'+id,evaluate:(s:EngineState)=>{
          const owner=s.characters[id]!;return hasSameAreaTrigger(pack,s,owner)&&triggerArea(s,owner)===s.characters[culprit]!.area;
        }})));
        const watcher =
          watcherPossible && c.counters.despair > 0 &&
          someStateChecks(state,ids.map(id=>({key:'incident:watcher:'+culprit+':'+id,evaluate:(s:EngineState)=>{
            const t=s.characters[id]!;return t.status==='alive'&&t.identity==='监视者'&&triggerArea(s,t)===s.characters[culprit]!.area;
          }})));
        return !prophet &&
          (c.identity === '强迫症' ||
            name === '次元转换' ||
            sameAreaTrigger ||
            watcher ||
            compareStateProperty(c,'paranoiaLimit','le',incidentLimitCeiling(pack,name,c.character,c.identity,c.counters,state.ex,state.setup.y,state.setup.x,prophetAlive)));
      });
    if (occurred) triggered.push(c.id);
  }
  announce(state, 'incident', {
    day: i.day,
    name: i.publicName ?? i.name,
    occurred: triggered.length > 0,
  });
  if (!triggered.length) return;
  const first = !state.incidents.some((t) => t.name === i.name && t.day === i.day);
  state.flags['first-occurrence'] = first ? 'yes' : '';
  state.incidents.push({
    loop: state.loop,
    day: i.day,
    name: i.name,
    publicName: i.publicName ?? i.name,
    culprit: i.culprit,
  });
  if (state.flags.hound) state.flags['hound-due'] = 'yes';
  if (pack.module === 'MC') {
    state.ex += incidentExGain(pack,i.name,original.character);
    announce(state, 'board', { ex: state.ex });
  }
  const group = `incident:${++state.serial}`;
  for (const culprit of triggered) {
    enqueueIncident(pack, state, i.name, culprit, 'mastermind', true);
    if (state.frames[0]) state.frames[0].bound.batchGroup = group;
  }
}
export function finalizeLoop(pack: RulePack, state: EngineState): void {
  state.previousLoop = {
    characters: clone(state.characters),
    boards: clone(state.boards),
    ex: state.ex,
  };
  if (!state.failed && !state.protagonistDead) {
    win(state, 'protagonists');
    return;
  }
  if (state.loop < state.setup.loops && !(pack.module === 'WM' && state.ex >= 4)) {
    const completed = { loop: state.loop, day: state.day, phase: state.phase };
    state.loop++;
    enter(state, 'discussion', completed);
    return;
  }
  if (pack.module === 'FS') {
    win(state, 'mastermind');
    return;
  }
  prepareFinalGuess(state);
}
function prepareFinalGuess(state: EngineState): void {
  if (state.ll) {
    if (
      state.setup.y === '最终计划' &&
      state.loop === state.setup.loops &&
      Object.values(state.characters).some((c) => c.identity === '关键人物' && c.counters.hope > 0)
    )
      state.ll.finalTraitorsDisabled = true;
    state.ll.finalEligible = seats.filter((p) => !traitors(state).includes(p));
  }
  for (const c of Object.values(state.characters)) {
    c.counters = zeroCounters();
    if (state.appeared.includes(c.id)) c.status = 'alive';
    c.identity = c.initialIdentity;
    c.area = c.initialArea;
  }
  state.boards = { hospital: 0, shrine: 0, city: 0, school: 0 };
  state.ex = 0;
  state.flags['guessed'] = '[]';
  enter(state, 'final-guess');
}
function win(state: EngineState, winner: NonNullable<EngineState['winner']>): void {
  state.winner = winner;
  state.winners =
    winner === 'protagonists'
      ? (state.ll?.finalEligible ?? seats.filter((p) => !traitors(state).includes(p)))
      : [winner];
  enter(state, 'finished');
  announce(state, 'victory', { winner, winners: state.winners });
}
/** Resume performs bounded work. Budget exhaustion is paused, never a game result. */
/** Run already-established native sources and their nested/mandatory completion work.
 * Does not enter a phase, offer an optional ability, trigger an incident, or advance the host.
 * Callers must establish activation legality separately. This is a shared interpreter
 * boundary, not a solver search entry point. */
export function settleEstablishedSources(
  pack: RulePack,
  state: EngineState,
  budget: number,
): 'complete' | 'decision' | 'paused' {
  if (!Number.isSafeInteger(budget) || budget < 0) throw Error('Invalid local execution budget.');
  if (pack.digest !== state.ruleDigest) throw Error('Rule pack mismatch.');
  for (let n = 0; n < budget; n++) {
    if (state.diagnostic) return 'paused';
    if (state.pending) return 'decision';
    if (state.winner) return 'complete';
    if (state.batch) { processBatch(pack, state); continue; }
    if (state.latchedWinner) state.frames = state.frames.filter(f => f.cleanup);
    if (state.endRequested && state.phase !== 'loop-end' && state.phase !== 'final-guess')
      state.frames = state.frames.filter(f => f.cleanup || f.awaiting);
    if (!state.frames.length) return 'complete';
    stageBatch(state);
  }
  return state.pending ? 'decision' : !state.frames.length && !state.batch ? 'complete' : 'paused';
}

export function drive(pack: RulePack, state: EngineState, budget: number,
  local?:{optionalStep:(state:EngineState,actor:Actor)=>void;beforeBatchEffects?:(state:EngineState)=>boolean}): 'ok' | 'paused' {
  if (!Number.isSafeInteger(budget) || budget < 0)
    throw new Error('Budget must be a nonnegative integer.');
  if (pack.digest !== state.ruleDigest) throw new Error('Rule pack mismatch.');
  for (let n = 0; n < budget; n++) {
    if (state.diagnostic) return 'paused';
    if (state.pending || state.winner) return 'ok';
    if (state.phase === 'briefing') {
      decision(state, state.captain, 'continue', [{ kind: 'start' }]);
      return 'ok';
    }
    if (state.latchedWinner && !state.batch) {
      state.frames = state.frames.filter((f) => f.cleanup);
      if (!state.frames.length) {
        win(state, state.latchedWinner);
        continue;
      }
    }
    if (state.batch) {
      processBatch(pack, state,local?.beforeBatchEffects);
      continue;
    }
    if (state.endRequested && state.phase !== 'loop-end' && state.phase !== 'final-guess')
      state.frames = state.frames.filter((f) => f.cleanup || f.awaiting);
    if (state.frames.length) {
      stageBatch(state);
      continue;
    }
    if (
      state.endRequested &&
      state.phase !== 'loop-end' &&
      state.phase !== 'final-guess' &&
      state.phase !== 'discussion'
    ) {
      enter(state, 'loop-end');
      continue;
    }
    if (!state.phaseEntered) {
      if (!state.announcementHold && ['mastermind-abilities', 'day-end', 'loop-start', 'loop-end'].includes(state.phase)) {
        state.announcementHold = {
          snapshot: clone({ characters: state.characters, boards: state.boards, ex: state.ex,
            curses: state.curses, ll: state.ll, appeared: state.appeared,
            publicTerritory: state.publicTerritory, cards: state.cards, placements: state.placements }),
          publicLength: state.observations.public.length,
          protagonistLength: state.observations.protagonists.length,
        };
      }
      if (pack.module === 'HSA' && state.phase === 'day-end') {
        establishHorrorDayEnd(pack, state);
        continue;
      }
      if (state.phase === 'day-end') settleWorldMoveAtDayEnd(pack, state);
      if (state.phase === 'loop-start' && !state.flags['placements-done']) {
        establishLoopPlacements(state);
        if (state.frames.length) continue;
      }
      if (state.phase === 'incident' && !prepareIncidentAreas(pack, state)) return 'ok';
      state.phaseEntered = true;
      checkSpecialVictory(state);
      if (state.latchedWinner) continue;
      if (state.phase === 'loop-start') startLoop(pack, state);
      if (state.phase === 'day-start') startDay(pack, state);
      if (state.phase === 'incident') occur(pack, state);
      if (state.phase === 'captain-change')
        state.captain = seats[(seats.indexOf(state.captain) + 1) % 3]!;
      if (state.phase === 'card-resolution') revealCards(state);
      if (state.phase === 'loop-end') prepareLoopEnd(state);
      enqueueMandatory(pack, state, state.phase);
      establishScheduled(state);
      establishWorldMemory(pack, state);
      if (state.phase === 'mastermind-abilities') establishMandatoryGoodwill(pack, state);
      if (state.phase === 'day-end') {

        establishStreamerMarker(state);
        dayEndSpecials(state);
      }
      if (
        state.frames.length > 1 &&
        ['loop-start', 'mastermind-abilities', 'day-end'].includes(state.phase)
      ) {
        const group = `phase:${++state.serial}`;
        for (const f of state.frames) f.bound.batchGroup = group;
      }
      continue;
    }
    if (state.phase === 'discussion') {
      establishDiscussionDecision(pack, state);
      if (state.pending) return 'ok';
      continue;
    }
    if (state.phase === 'mastermind-cards' || state.phase === 'protagonist-cards') {
      const protagonistCount = state.placements.filter(
        (p) => placementOwner(state, p) !== 'mastermind',
      ).length;
      if (
        (state.phase === 'mastermind-cards' &&
          state.placements.some(
            (p) => placementOwner(state, p) === 'mastermind',
          )) ||
        protagonistCount === 3
      ) {
        enter(state, nextPhase[state.phase]!);
        continue;
      }
      const actor =
        state.phase === 'mastermind-cards'
          ? 'mastermind'
          : seats[(seats.indexOf(state.captain) + protagonistCount) % 3]!;
      decision(state, actor, 'cards', []);
      return 'ok';
    }
    if (state.phase === 'card-resolution') {
      const part = Number(state.flags['cards-part']);
      if (local && part === 1 && !state.flags['cultist-done']) { local.optionalStep(state, 'mastermind'); continue; }
      if (settleCardSource(pack, state) !== 'complete') {
        if (state.pending) return 'ok';
        continue;
      }
      enter(state, nextPhase['card-resolution']!);
      continue;
    }
    if (
      [
        'mastermind-abilities',
        'protagonist-abilities',
        'day-end',
        'loop-start',
        'loop-end',
      ].includes(state.phase)
    ) {
      const actor = state.phase === 'protagonist-abilities' ? state.captain : 'mastermind';
      const open = optionalWindowIsOpen(state, actor);
      if(open&&local){local.optionalStep(state,actor);continue;}
      const list = open ? abilities(pack, state, state.phase, false, actor) : [];
      if (open && requestAbilityArea(pack, state, list))
        return 'ok';
      if (list.length && open) {
        decision(state, actor, 'ability', [
          { kind: 'pass' },
          ...list.map((a) => ({ kind: 'ability' as const, owner: a.owner, ability: a.ability.id })),
        ]);
        return 'ok';
      }
    }
    if (state.phase === 'loop-end') {
      finalizeLoop(pack, state);
      continue;
    }
    if (state.phase === 'final-guess') {
      if (state.ll && !state.ll.cAnswered) {
        const c = traitors(state).find((p) => state.ll!.roles[p] === 'C');
        if (c) {
          decision(state, c, 'guess', []);
          state.flags['c-guess'] = 'yes';
          return 'ok';
        }
        state.ll.cAnswered = true;
      }
      const actor = state.ll?.finalEligible?.includes(state.captain)
        ? state.captain
        : (state.ll?.finalEligible?.[0] ?? state.captain);
      decision(state, actor, 'guess', []);
      return 'ok';
    }
    if (state.phase === 'day-end') {
      const completed = { loop: state.loop, day: state.day, phase: state.phase };
      const boundary = nextDayBoundary(state);
      if (boundary.phase === 'day-start') {
        state.day = boundary.day;
        resetDailyWindows(state);
      }
      enter(state, boundary.phase, completed);
      continue;
    }
    if (settleIncidentConsequences(state)) continue;
    const next = nextPhase[state.phase];
    if (!next) {
      state.diagnostic = `No transition from ${state.phase}`;
      return 'paused';
    }
    enter(state, next);
  }
  return state.pending || state.winner ? 'ok' : 'paused';
}
export function applyNativeChoice(pack: RulePack, state: EngineState, choice: Choice): boolean {
  const pending = state.pending!;
  if (pending.kind === 'cards') {
    if (choice.kind !== 'cards' || choice.placements.length !== cardCount(state, pending.actor))
      return false;
    if (
      new Set(choice.placements.map((p) => p.target)).size !== choice.placements.length ||
      new Set(choice.placements.map((p) => p.card)).size !== choice.placements.length
    )
      return false;
    if (
      choice.placements.some(
        (p) =>
          !legalCardTarget(state, pending.actor, p.target) ||
          !state.cards.some(
            (c) => c.id === p.card && c.owner === pending.actor && c.status === 'hand',
          ),
      )
    )
      return false;
    recordCardSubmission(state, pending.actor, choice.placements);
    return true;
  }
  if (pending.kind === 'guess') {
    if (state.flags['c-guess']) {
      if (
        choice.kind !== 'guess-culprits' ||
        Object.keys(choice.answers).length !== state.setup.incidents.length ||
        state.setup.incidents.some((i) => !state.characters[choice.answers[String(i.day)] ?? ''])
      )
        return false;
      const correct = state.setup.incidents.every(
        (i) => choice.answers[String(i.day)] === i.culprit,
      );
      announce(state, 'culprit', { guesses: choice.answers, correct });
      delete state.flags['c-guess'];
      state.ll!.cAnswered = true;
      if (correct) win(state, pending.actor as Protagonist);
      return true;
    }
    if (
      choice.kind !== 'guess' ||
      !pack.identities[choice.identity] ||
      !state.characters[choice.character]
    )
      return false;
    const guessed = JSON.parse(state.flags.guessed ?? '[]') as string[];
    if (
      guessed.includes(choice.character) ||
      state.characters[choice.character]!.status === 'absent'
    )
      return false;
    const config = state.setup.characters.find((c) => c.id === choice.character);
    const correct =
      (state.characters[choice.character]!.initialIdentity === choice.identity ||
        (pack.anniversary &&
          state.characters[choice.character]!.initialIdentity === '因果残片' &&
          choice.identity === '平民')) &&
      config?.reverseIdentity === choice.reverseIdentity;
    announce(state, 'identity', { character: choice.character, guess: choice.identity,
      ...(choice.reverseIdentity === undefined ? {} : { reverseGuess: choice.reverseIdentity }), correct });
    if (!correct) win(state, 'mastermind');
    else {
      guessed.push(choice.character);
      state.flags.guessed = JSON.stringify(guessed);
      if (
        Object.values(state.characters)
          .filter((c) => c.status !== 'absent')
          .every((c) => guessed.includes(c.id))
      )
        win(state, 'protagonists');
    }
    return true;
  }
  if (pending.kind === 'ability') {
    if (choice.kind === 'pass') {
      if (state.phase === 'card-resolution') state.flags['cultist-done'] = 'yes';
      else state.flags[`passed:${state.phase}`] = 'yes';
      return true;
    }
    if (choice.kind !== 'ability') return false;
    const candidate = abilities(pack, state, state.phase, false, pending.actor,choice.owner,choice.ability).find(
      (a) => a.owner === choice.owner && a.ability.id === choice.ability,
    );
    if (
      !candidate ||
      (candidate.ability.declarationArea &&
        candidate.ability.declarationArea !== state.flags['ability-area:' + candidate.owner])
    )
      return false;
    const frame = makeFrame(state, candidate.owner, candidate.ability, pending.actor);
    const supplied = { ...choice.choices };
    if (
      candidate.ability.declarationArea &&
      supplied.areaMode === candidate.ability.declarationArea
    )
      delete supplied.areaMode;
    for (const spec of frame.steps[0]?.choices ?? []) {
      const chosen = supplied[spec.key];
      if (chosen === undefined) continue;
      if (!options(pack, state, frame, spec).includes(chosen)) return false;
      frame.choices[spec.key] = chosen;
      delete supplied[spec.key];
    }
    if (Object.keys(supplied).length) return false;
    clearAbilityAreas(state);
    state.frames.push(frame);
    return true;
  }
  if (!pending.options.some((o) => canonical(o) === canonical(choice))) return false;
  if (choice.kind === 'start') {
    beginDiscussion(state);
    return true;
  }
  if (choice.kind === 'request-final-guess') {
    state.flags['final-guess-votes'] = '[]';
    return true;
  }
  if (choice.kind === 'vote-final-guess') {
    if (!choice.agree) delete state.flags['final-guess-votes'];
    else
      state.flags['final-guess-votes'] = JSON.stringify([
        ...(JSON.parse(state.flags['final-guess-votes'] ?? '[]') as string[]),
        pending.actor,
      ]);
    return true;
  }
  if (choice.kind === 'continue') {
    resetLoop(pack, state);
    enter(state, 'loop-start');
    if (state.loop === 1 && state.publicTerritory) announce(state, 'board', { territory: state.publicTerritory });
    return true;
  }
  if (choice.kind === 'refuse' && state.refusal) {
    // A JSON snapshot stores refusal and the queued frame as separate objects.
    const frame = state.batch?.frames.find((f) => f.id === state.refusal!.id);
    if (!frame) return false;
    if (choice.refuse) rejectAbility(pack, state, frame);
    frame.bound.refusalChecked = 'yes';
    state.refusal = null;
    return true;
  }
  if (choice.kind === 'select') {
    const binding = state.flags['pending-binding'] ?? '';
    if (binding.startsWith('flag:')) state.flags[binding.slice(5)] = choice.value;
    else {
      const [, id, key] = binding.split(':');
      const frame = state.batch?.frames.find((f) => f.id === id);
      if (!frame || !key) return false;
      frame.choices[key] = choice.value;
    }
    return true;
  }
  return false;
}
export function advance(
  pack: RulePack,
  input: EngineState,
  actor: Actor,
  command: Command,
  budget = 10000,
): AdvanceResult {
  return advanceWithCopy(pack, input, actor, command, budget, clone);
}

// Search owns every branch and never exposes writable history to callers.
// Previously published entries are immutable; only entries appended by the
// current action may acquire simultaneous-group metadata.
export function advanceSearchBranch(pack: RulePack, input: EngineState, actor: Actor, command: Command) {
  return advanceWithCopy(pack, input, actor, command, 10000, forkWorkingState);
}

function advanceWithCopy(
  pack: RulePack, input: EngineState, actor: Actor, command: Command,
  budget: number, copy: (state: EngineState) => EngineState,
): AdvanceResult {
  if (!commandSchema.safeParse(command).success)
    return { status: 'rejected', state: input, reason: 'invalid-command' };
  if (input.ruleDigest !== pack.digest)
    return { status: 'rejected', state: input, reason: 'invalid-command' };
  const encoded = canonical({ actor, command });
  const receipt = input.receipts[command.id];
  if (receipt)
    return receipt.command === encoded
      ? { status: 'ok', state: input }
      : { status: 'rejected', state: input, reason: 'invalid-command' };
  if (command.expectedRevision !== input.revision)
    return { status: 'rejected', state: input, reason: 'stale-revision' };
  if (!input.pending || input.pending.actor !== actor)
    return { status: 'rejected', state: input, reason: 'not-your-decision' };
  if (
    command.decisionId !== input.pending.id ||
    !command.id ||
    ['__proto__', 'constructor', 'prototype'].includes(command.id)
  )
    return { status: 'rejected', state: input, reason: 'invalid-command' };
  const state = copy(input);
  if (!applyNativeChoice(pack, state, command.choice)) {
    const choice = command.choice;
    if (input.phase === 'protagonist-abilities' && input.pending.kind === 'ability' &&
        choice.kind === 'ability' && choice.owner) {
      const c = input.characters[choice.owner];
      const ability = c?.status === 'alive' && pack.characters[c.character]?.abilities.find(
        a => a.id === choice.ability && a.timing === 'protagonist-abilities' && a.loopLimit !== undefined,
      );
      if (ability && ability.loopLimit !== undefined) {
        const [, loopKey] = useKeys(input, choice.owner, ability, actor);
        if ((input.uses[loopKey!] ?? 0) >= ability.loopLimit)
          return { status: 'rejected', state: input, reason: 'ability-already-used' };
      }
    }
    return { status: 'rejected', state: input, reason: 'invalid-command' };
  }
  recordChoiceCompletion(state, actor, command.choice);
  state.receipts[command.id] = { command: encoded, revision: state.revision };
  return { status: drive(pack, state, budget), state };
}

/** Bookkeeping shared by command transport and already-validated local operations. */
export function recordChoiceCompletion(state: EngineState, actor: Actor, choice: Choice): void {
  // The briefing ends before the gameplay observation log used for replay begins.
  if (actor !== 'mastermind' && choice.kind !== 'start')
    announce(state, 'own-choice', { actor, choice }, 'protagonists');
  state.choices.push({ actor, decisionId: state.pending!.id, choice: clone(choice) });
  state.pending = null;
  state.revision++;
}
export function resume(pack: RulePack, input: EngineState, budget: number): AdvanceResult {
  if (input.ruleDigest !== pack.digest || !Number.isSafeInteger(budget) || budget < 0)
    return { status: 'rejected', state: input, reason: 'invalid-command' };
  const state = clone(input);
  return { status: drive(pack, state, budget), state };
}
export const snapshot = (state: EngineState): EngineState => clone(state);
export const fork = snapshot;
