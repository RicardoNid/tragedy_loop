import type { Observation, PlayerView } from '../../../contracts/src/game.js';
import { NativeConditionCompiler, type Term } from './knowledge-native-condition.js';
import { publicCondition, type PublicContext } from './knowledge-conditions.js';
import type { Profile } from './knowledge-domain.js';
import type { Ability, Effect } from './model.js';
import { sourceRuleId } from './source-rules.js';

/** Necessary conditions for a completed native mandatory program to produce
 * no failure. The persisted circuit retains each quantified character and
 * its configured/effective-identity mapping. Optional abilities have no such
 * obligation. A prior failure masks announcements and must be checked by the
 * caller before using this rule. */
export function mandatoryFailureAbsence(
  p: Profile,
  opening: PlayerView,
  context: PublicContext,
  closure: Observation,
  options: { timing?: Ability['timing']; owners?: ReadonlySet<string> } = {},
) {
  const pack = context.pack;
  let compiled = 0;
  const add = (owner: string, ability: Ability, identity?: string) => {
    if (!ability.mandatory || ability.timing !== (options.timing ?? context.clock.phase)) return;
    // FS/BTX mandatory failure programs have no optional choices or uses.
    // Fail closed as coverage, never reinterpret an unsupported obligation.
    if (ability.steps.some((s) => s.choices?.length) || ability.loopLimit !== undefined) return;
    const ctx = { ...context, owner };
    if (publicCondition(ability.condition, ctx) === false) return;
    const origin = {
      kind: 'native-mandatory-failure-absence',
      owner,
      identity,
      ability,
      sourceRules: identity
        ? [sourceRuleId('identity', identity, `/abilities/${pack.identities[identity]!.abilities.indexOf(ability)}`)]
        : owner.startsWith('plot:')
          ? [sourceRuleId('plot', owner.slice(5), `/abilities/${pack.plots[owner.slice(5)]!.abilities.indexOf(ability)}`)]
          : context.characters.has(owner)
            ? [sourceRuleId('character', context.characters.get(owner)!.character,
              `/abilities/${pack.characters[context.characters.get(owner)!.character]!.abilities.indexOf(ability)}`)]
            : [sourceRuleId('module', owner, `/moduleAbilities/${pack.moduleAbilities.findIndex(m => m.owner === owner && m.ability === ability)}`)],
      binding: {
        clock: context.clock,
        characters: [...context.characters.values()],
        boards: context.boards,
        snapshot: 'activation-entry',
      },
      closure,
    };
    const c = new NativeConditionCompiler(
      p,
      ctx,
      opening,
      `obligation:${closure.sequence}:${owner}:${identity ?? 'native'}:${ability.id}`,
      origin,
    );
    const failure = (effects: Effect[], ctx: PublicContext): Term =>
      c.any(
        effects.map((e) => {
          if (e.op === 'fail') return { constant: true };
          if (e.op === 'when')
            return c.all([c.condition(e.condition, ctx), failure(e.effects, ctx)]);
          if (e.op === 'each')
            return c.any(
              c
                .select(e.selector, ctx)
                .map(([id, selected]) =>
                  c.all([
                    selected,
                    failure(e.effects, { ...ctx, bindings: { ...ctx.bindings, it: id } }),
                  ]),
                ),
            );
          return { constant: false };
        }),
      );
    const enabled = c.all([
      c.condition(ability.condition),
      ...(identity ? [c.condition({ hasAbility: identity, target: owner })] : []),
    ]);
    const fired = c.all([
      enabled,
      c.any(
        ability.steps.map((step) =>
          c.all([c.condition(step.condition), failure(step.effects, ctx)]),
        ),
      ),
    ]);
    if ('constant' in fired && !fired.constant) return;
    c.require(fired, false);
    compiled++;
  };
  for (const actor of context.characters.values()) {
    if (options.owners && !options.owners.has(actor.id)) continue;
    for (const ability of pack.characters[actor.character]?.abilities ?? []) add(actor.id, ability);
    for (const [identity, definition] of Object.entries(pack.identities))
      for (const ability of definition.abilities) add(actor.id, ability, identity);
  }
  for (const rule of options.owners ? [] : [p.y, ...p.x])
    for (const ability of pack.plots[rule]?.abilities ?? []) add('plot:' + rule, ability);
  if (!options.owners) for (const { owner, ability } of pack.moduleAbilities) add(owner, ability);
  p.active &&= p.store.propagate();
  return compiled;
}
