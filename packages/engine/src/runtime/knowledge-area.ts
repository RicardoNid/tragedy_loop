import type { PlayerView } from '../../../contracts/src/game.js';
import { BOARDS, type Condition, type IncidentAreaMode } from './model.js';
import { incidentAreaFrom } from './engine.js';
import type { PublicContext } from './knowledge-conditions.js';
import type { EffectSource } from './knowledge-effects.js';
import type { Cause } from './knowledge-causes.js';

export interface AreaRoute {
  context: PublicContext;
  requires: Cause['requires'];
  choices: NonNullable<Cause['choices']>;
  conditions?: Condition[];
  /** Private marker/history remains an over-approximation until native replay. */
  unresolved?: boolean;
}

const ordinaryFirst = <T extends string>(modes: readonly T[]): T[] =>
  [...modes.filter(mode => mode === 'actual'), ...modes.filter(mode => mode !== 'actual')];

/** Event base area is mandatory (e.g. twins); the character's offset is applied
 * to that base, never to an ability territory or directly to the actual board. */
export function incidentAreaRoutes(source: EffectSource, context: PublicContext): AreaRoute[] {
  const plain = [{ context, requires: [], choices: [] }];
  const owner = context.owner && context.characters.get(context.owner);
  if (!owner || source.detached || source.ability || source.timing !== 'incident') return plain;
  const offset = context.pack.characters[owner.character]?.incidentAreaFromBase;
  const definitions = Object.values(context.pack.identities).filter(d => d.baseIncidentArea && d.baseIncidentArea !== 'actual');
  if (!offset && !definitions.length) return [{ ...plain[0]!, context: { ...context, virtualArea: false } }];
  if (context.staticOnly && (!context.moved || context.moved.has(owner.id)))
    return [{ ...plain[0]!, context: { ...context, virtualArea: true }, unresolved: true }];
  const bases = ordinaryFirst<IncidentAreaMode>([...new Set<IncidentAreaMode>(['actual', ...definitions.map(d => d.baseIncidentArea!)])]);
  const key = JSON.stringify(['incident-area', context.clock.loop, context.clock.day, context.owner]);
  return bases.flatMap(base => {
    const matches: Condition[] = definitions.map(d => ({ cmp: 'eq', left: { field: 'identity', target: '$self' }, right: d.name }));
    const condition: Condition = base === 'actual' ? { not: { any: matches } } : { any:
      definitions.filter(d => d.baseIncidentArea === base).map(d => ({ cmp: 'eq', left: { field: 'identity', target: '$self' }, right: d.name })) };
    const area = incidentAreaFrom(owner.area, base);
    const areas = [area, ...(offset ? [incidentAreaFrom(area, offset)] : [])];
    return [...new Set(areas)].map((effectiveArea, i) => ({
      context: { ...context, virtualArea: false, effectiveArea }, requires: [],
      // All effects of this event must use the same offset. Different base modes
      // are already mutually exclusive through the effective-identity condition.
      choices: offset ? [{ key, value: i === 0 ? 'base' : 'offset' }] : [], conditions: [condition],
    }));
  });
}

/** Bind the native ability-area declaration. This never moves the owner and
 * does not apply an ability trait to an incident or to another actor's ability.
 * A detached effect needs its historical activation position, so stays unknown. */
export function abilityAreaRoutes(
  source: EffectSource,
  context: PublicContext,
  opening: PlayerView,
): AreaRoute[] {
  const plain = (ctx = context): AreaRoute[] => [{ context: ctx, requires: [], choices: [] }];
  if (source.detached || !context.owner) return plain();
  const owner = context.characters.get(context.owner);
  const def = owner && context.pack.characters[owner.character];
  if (!source.ability) return incidentAreaRoutes(source, context);
  if (!owner) return plain();
  // An incident-only trait cannot relocate a character/identity ability.
  if (!def?.abilityArea && owner.character !== 'UP主')
    return plain({ ...context, virtualArea: source.choices.has('areaMode') });
  const actor = context.clock.phase === 'protagonist-abilities' ? 'protagonist' : 'mastermind';
  const modes = source.ability.declarationArea
    ? [source.ability.declarationArea]
    : def?.abilityArea?.actor === actor && (owner.status === 'alive' || source.timing === 'death')
      ? def.abilityArea.modes : owner.character === 'UP主' && (owner.status === 'alive' || source.timing === 'death')
        ? ['actual', 'streamer'] : ['actual'];
  const key = JSON.stringify(['ability-area', context.clock.loop, context.clock.day,
    context.clock.phase, context.owner, source.ability.source, source.ability.id]);
  return ordinaryFirst(modes).flatMap((mode): AreaRoute[] => {
    if (mode === 'actual') return [{
      context: { ...context,
        virtualArea: context.staticOnly && (!context.moved || context.moved.has(context.owner!)),
        effectiveArea: !context.staticOnly || context.moved && !context.moved.has(context.owner!)
          ? owner?.area : undefined },
      requires: [], choices: [{ key, value: mode }],
    }];
    if (mode === 'streamer') {
      // Marker transfers are not exposed by PlayerView. Enumerate possible
      // current positions only with a stable snapshot; never invent its owner.
      if (context.staticOnly || (opening.roster ?? []).some(c => !context.characters.has(c.id)))
        return [{ context: { ...context, virtualArea: true, effectiveArea: undefined },
          requires: [], choices: [{ key, value: mode }], unresolved: true }];
      return [...new Set([...context.characters.values()].map(c => c.area))].map(area => ({
        context: { ...context, virtualArea: false, effectiveArea: area }, requires: [],
        choices: [{ key, value: `${mode}:${area}` }], unresolved: true,
      }));
    }
    if (mode !== 'territory') return plain();
    return (opening.territory ? [opening.territory] : BOARDS).map(area => ({
      context: { ...context, virtualArea: false, effectiveArea: area },
      requires: [{ key: 'territory:' + context.owner, value: area }],
      choices: [{ key, value: mode }],
    }));
  });
}
