import type { Condition, Ability } from './model.js';
import type { EffectSource, Options } from './knowledge-effects.js';
import { directDeathEffect } from './knowledge-effects.js';

/** Inference control, not a second game-rule language. Conditions, selectors,
 * choices and effects are the native nodes held by `source`. The interpreter
 * must read this program; the list is not documentation of a hidden branch. */
export type NativeInferencePremise =
  | { kind: 'reach' }
  | { kind: 'death' }
  | { kind: 'amount'; amount: number }
  | { kind: 'entry'; timing: Ability['timing'] }
  | { kind: 'condition'; conditions: Condition[] }
  | { kind: 'alive' }
  | { kind: 'goodwill'; threshold: number }
  | { kind: 'selector'; condition: Condition }
  | { kind: 'participation'; selector: import('./model.js').Selector['kind'] }
  | { kind: 'calendar' };

export interface NativeEffectInferenceRule {
  kind: 'native-effect-support';
  source: Omit<EffectSource, 'choices' | 'reports'> & {
    choices: [string, Options][];
    reports: number | 'unbounded';
  };
  premises: NativeInferencePremise[];
  infer: {
    falsePremise: 'exclude-source';
    unknownPremise: 'retain-source';
    accepted: 'source-conjunction';
    aggregation: 'disjunction-of-all-sources';
    exhaustivenessRequiredToExcludeCandidate: true;
  };
}

/** Compile all native preconditions to a serializable, executable inference
 * program. This does not turn unknown history into a false condition. */
export function compileEffectInference(source: EffectSource): NativeEffectInferenceRule {
  const premises: NativeInferencePremise[] = [];
  // Activation-entry binding must precede every spatial/condition predicate.
  if (source.entryStep && !source.detached && source.ability?.mandatory &&
      ['day-end', 'loop-end'].includes(source.timing))
    premises.push({ kind: 'entry', timing: source.ability.timing });
  if (source.target && !source.detached) premises.push({ kind: 'reach' });
  if (directDeathEffect(source)) premises.push({ kind: 'death' });
  if (source.amount !== undefined && source.safeSnapshot && !source.detached && source.ability)
    premises.push({ kind: 'amount', amount: source.amount });
  if (source.conditions.length) premises.push({ kind: 'condition', conditions: source.conditions });
  if (!source.detached) {
    if (source.ability && !['loop-end', 'incident-completed', 'death'].includes(source.ability.timing))
      premises.push({ kind: 'alive' });
    if (source.ability?.threshold !== undefined)
      premises.push({ kind: 'goodwill', threshold: source.ability.threshold });
    const selector = source.choices.get((source.target ?? '').slice(1));
    if (selector && !Array.isArray(selector) && selector.kind !== 'cards' && selector.kind !== 'boards')
      premises.push({ kind: 'participation', selector: selector.kind });
    if (selector && !Array.isArray(selector) && selector.where !== undefined)
      premises.push({ kind: 'selector', condition: selector.where });
  }
  if (source.delay?.day !== undefined) premises.push({ kind: 'calendar' });
  return {
    kind: 'native-effect-support', source: { ...source, choices: [...source.choices],
      reports: Number.isFinite(source.reports) ? source.reports : 'unbounded' }, premises,
    infer: { falsePremise: 'exclude-source', unknownPremise: 'retain-source',
      accepted: 'source-conjunction', aggregation: 'disjunction-of-all-sources',
      exhaustivenessRequiredToExcludeCandidate: true },
  };
}

export function inferenceSource(rule: NativeEffectInferenceRule): EffectSource {
  return { ...rule.source, choices: new Map(rule.source.choices),
    reports: rule.source.reports === 'unbounded' ? Infinity : rule.source.reports };
}

const compiled = new WeakMap<EffectSource, NativeEffectInferenceRule>();
export function effectInference(source: EffectSource) {
  let rule = compiled.get(source);
  if (!rule) { rule = compileEffectInference(source); compiled.set(source, rule); }
  return rule;
}
