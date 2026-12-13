import type { Ability, Condition, EngineState, RulePack, RuleProgram, Value } from './model.js';
import { currentIdentity, currentIdentityInput, identities, test } from './expressions.js';

/** A dependency check, not a second condition interpreter. Public status and
 * ordinary area/count conditions can reject a root before hidden ownership is
 * read. Virtual declaration areas keep the narrower self-status-only proof. */
export function publicStatusGuard(pack: RulePack, state: EngineState, ability: Ability, owner: string): boolean {
  const character = state.characters[owner], definition = character && pack.characters[character.character];
  const virtual = !!definition?.abilityArea || character?.character === 'UP主';
  const knownRef = (reference: string) => !reference.startsWith('$') || ['$self', '$it'].includes(reference);
  const knownValue = (value: Value): boolean => {
    if (value === null || typeof value !== 'object') return typeof value !== 'string' || !value.startsWith('$');
    if (virtual) return 'field' in value && value.field === 'status' && value.target === '$self';
    if ('field' in value) return ['status', 'area', 'character'].includes(value.field) && knownRef(value.target);
    if ('ref' in value) return knownRef(value.ref);
    if ('count' in value) return known(value.count.where);
    if ('game' in value) return true;
    if ('op' in value) return value.args.every(knownValue);
    return false;
  };
  const known = (condition: Condition | undefined): boolean => condition === undefined || typeof condition === 'boolean' ||
    ('all' in condition ? condition.all.every(known) : 'any' in condition ? condition.any.every(known) :
      'not' in condition ? known(condition.not) : 'cmp' in condition && knownValue(condition.left) && knownValue(condition.right));
  return !known(ability.condition) || test(pack, state, ability.condition, { self: owner });
}

/** Native ownership, shared by normal ability discovery and evidence queries. */
export function ownedIdentityAbilities(pack: RulePack, state: EngineState, owner: string, only?: Ability | readonly Ability[]): Ability[] {
  const requested = only && new Set<Ability>(Array.isArray(only) ? only : [only as Ability]);
  const wanted = requested && new Set(Object.entries(pack.identities).filter(([, definition]) =>
    definition.abilities.some(ability => requested.has(ability))).map(([name]) => name));
  if (wanted?.size === 0) return [];
  return identities(state, owner, wanted).flatMap(identity => pack.identities[identity]?.abilities ?? [])
    .filter(ability => !requested || requested.has(ability));
}

export function ownsPlotAbility(pack: RulePack, state: EngineState, name: string, ability: Ability): boolean {
  // The native declaration already determines the plot slot category. Checking
  // an X source must not select an unrelated hidden Y value first.
  if (pack.plots[name]?.type === 'X') return state.setup.x.includes(name);
  if (name === state.setup.y) return ability.id !== 'loss' || !state.flags['alternate-y'];
  return ability.id === 'loss' && state.flags['alternate-y'] === name;
}

/** Reads only the selected owner's current dependencies. No actions or history
 * are expanded. Availability, targets and choices remain native execution checks. */
export function ownsNativeProgram(pack: RulePack, state: EngineState, program: RuleProgram, owner: string): boolean {
  if (!publicStatusGuard(pack, state, program.ability, owner)) return false;
  if (program.kind === 'plot') return ownsPlotAbility(pack, state, program.owner, program.ability);
  if (program.kind === 'module') return pack.moduleAbilities.some(entry =>
    entry.owner === owner && entry.ability === program.ability);
  const character = state.characters[owner];
  if (!character) return false;
  if (program.kind === 'character') return pack.characters[character.character]?.abilities.includes(program.ability) ?? false;
  if (program.kind !== 'identity') return false;
  character.identity = currentIdentity(currentIdentityInput(state, owner), owner);
  return ownedIdentityAbilities(pack, state, owner, program.ability).includes(program.ability);
}
