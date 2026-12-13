import type { Observation, PlayerView } from '../../../contracts/src/game.js';
import type { Ability, Selector, Step } from './model.js';
import type { Profile } from './knowledge-domain.js';
import type { PublicContext } from './knowledge-conditions.js';
import { publicCondition } from './knowledge-conditions.js';
import { abilityAreaRoutes } from './knowledge-area.js';
import { compileEffects } from './knowledge-effects.js';
import { NativeConditionCompiler, configuredIdentityKey, type Term } from './knowledge-native-condition.js';
import { roleImmortal } from './expressions.js';
import { sourceRuleId } from './source-rules.js';

/** A quiet closed window must admit one complete native area route. Never
 * intersect the actual-area targets with the special-area targets, or require
 * all optional routes to be silent. The choice is shared by the whole ability. */
export function regionalKillAbsence(p: Profile, opening: PlayerView, ctx: PublicContext,
  identity: string, ability: Ability, step: Step, selector: Selector, closure: Observation) {
  const targets = new Set<string>();
  const source = compileEffects(ability.steps, ability.timing, ability).find(s => s.kind === 'kill');
  if (!source) return { compiled: false, unresolved: true, targets };
  const routes = abilityAreaRoutes(source, ctx, opening);
  const origin = { kind: 'native-mandatory-area-absence', identity, ability, step, selector,
    sourceRules: source.sourceRules ?? [sourceRuleId('identity', identity,
      `/abilities/${ctx.pack.identities[identity]!.abilities.indexOf(ability)}`)],
    areaRule: ctx.pack.characters[ctx.characters.get(ctx.owner!)!.character]?.abilityArea,
    routes: routes.map(r => ({ area: r.context.effectiveArea, requires: r.requires,
      choices: r.choices, unresolved: r.unresolved })),
    binding: { owner: ctx.owner, clock: ctx.clock, characters: [...ctx.characters.values()],
      boards: ctx.boards, snapshot: 'activation-entry' }, closure,
    identityRead: 'effective-at-entry', projection: 'configuration-identity' };
  const c = new NativeConditionCompiler(p, ctx, opening,
    `missing-area-kill:${closure.sequence}:${ctx.owner}:${ability.id}`, origin);
  const uses = c.condition({ hasAbility: identity, target: ctx.owner! });
  if ('constant' in uses && !uses.constant) return { compiled: false, unresolved: false, targets };
  // A public non-triggering ordinary route already supplies a silent witness.
  // Keep profile-dependent territory requirements when examining special routes.
  const alternatives: Term[] = [];
  let unresolved = routes.some(r => r.unresolved);
  for (const route of routes) {
    const rc = route.context;
    if (!route.requires.length && (publicCondition(ability.condition, rc) === false ||
        publicCondition(step.condition, rc) === false)) {
      alternatives.push({ constant: true });
      break;
    }
    const requirements = route.requires.map(g => p.store.domains.has(g.key)
      ? c.apply([c.domain(g.key)], value => value === g.value) : { constant: true } as Term);
    const enabled = c.all([c.condition(ability.condition, rc), c.condition(step.condition, rc)]);
    const selected = rc.regionIndex?.select(selector.where, rc);
    const safe: Term[] = [];
    for (const target of selected ?? [...rc.characters.values()].filter(a => a.status === 'alive')) {
      const yes = selected ? { constant: true } as Term : c.condition(selector.where,
        { ...rc, bindings: { ...rc.bindings, it: target.id } });
      if ('constant' in yes && !yes.constant) continue;
      targets.add(target.id);
      // Guards/redirectors are rejected by the enclosing shortcut. Immortality
      // still depends jointly on the target's effective identity and counters.
      if (!p.store.domains.has(configuredIdentityKey(ctx.pack, opening, target.id))) {
        unresolved = true;
        continue;
      }
      const immune = c.apply([c.read({ field: 'identity', target: target.id }, rc)], role =>
        roleImmortal(ctx.pack, String(role), target.counters));
      safe.push(c.any([c.not(yes), immune]));
    }
    alternatives.push(c.all([...requirements, c.any([c.not(enabled), c.all(safe)])]));
  }
  c.require(c.any([c.not(uses), c.any(alternatives)]));
  p.active = p.store.propagate();
  return { compiled: true, unresolved: unresolved || c.unknown.size > 0, targets };
}
