import type { CandidateLiteral } from '../../../contracts/src/candidate-relations.js';
import type {
  Solver4Branch,
  Solver4Proposition,
} from '../../../contracts/src/solver4.js';
import { buildProfiles, shownIdentity, type Profile } from '../runtime/knowledge-domain.js';
import {
  ConstraintStore,
  programConstraint,
  type ConstraintExecution,
  type Constraint,
} from '../runtime/knowledge-constraints.js';
import type { ConstraintProgram } from '../runtime/knowledge-program.js';
import { compileEffects } from '../runtime/knowledge-effects.js';
import { compileEffectInference } from '../runtime/knowledge-inference.js';
import type { SourceSupportInferenceRule } from '../runtime/knowledge-causes.js';
import { canonical, type RulePack } from '../runtime/model.js';
import { immutableData } from '../runtime/immutable-data.js';
import { compileSourceRules } from '../runtime/source-rules.js';
import { lifecycle } from '../runtime/shared-lifecycle.js';
import type { PlayerView } from '../../../contracts/src/game.js';
import { loadModuleSetup } from './setup-assets.js';

export type BoundProgram = ConstraintProgram | SourceSupportInferenceRule;
export interface SetupBranch {
  id: string;
  y: string;
  x: string[];
  identityCounts: Profile['identityCounts'];
  secretAddition?: Profile['secretAddition'];
  domains: Record<string, string[]>;
  constraints: { name: string; program: ConstraintProgram }[];
}
export type Deduction =
  | {
      kind: 'setup';
      declarations: Pick<
        RulePack,
        'setupRules' | 'identities' | 'characters' | 'plots' | 'incidents'
      >;
      branches: SetupBranch[];
    }
  | { kind: 'constraint'; profile: string; name: string; program: BoundProgram; origin?: unknown }
  | { kind: 'projection'; branches: Solver4Branch[]; universe: Record<string, string[]> }
  | { kind: 'disclosure'; key: string; value: string; cardinality: 'one' | 'many' }
  | { kind: 'hypothesis'; literals: CandidateLiteral[] };

export function compileSetup(
  pack: RulePack,
  opening: PlayerView,
): Extract<Deduction, { kind: 'setup' }> {
  const profiles = buildProfiles(
    pack,
    opening,
    { checks: 0, removed: 0, branches: 0 },
    { compileOnly: true, moduleSetup: loadModuleSetup(pack).template },
  );
  return {
    kind: 'setup',
    declarations: structuredClone({
      setupRules: pack.setupRules,
      identities: pack.identities,
      characters: pack.characters,
      plots: pack.plots,
      incidents: pack.incidents,
    }),
    branches: profiles.map((p) => ({
      id: p.id,
      y: p.y,
      x: p.x,
      identityCounts: p.identityCounts,
      secretAddition: p.secretAddition,
      domains: Object.fromEntries([...p.store.domains].map(([k, v]) => [k, [...v]])),
      constraints: p.store.constraints.map((c) => {
        if (!c.program || c.program.kind === 'source-support-projection')
          throw Error(`未结构化的制作约束：${c.name}`);
        return { name: c.name, program: structuredClone(c.program) };
      }),
    })),
  };
}
/** This executes the compiled data; it does not call buildProfiles again. */
export function executeSetup(
  rule: Extract<Deduction, { kind: 'setup' }>,
  sink?: (profile: string, e: ConstraintExecution) => void,
): Profile[] {
  return rule.branches.map((b) => {
    const store = new ConstraintStore(
      new Map(Object.entries(b.domains).map(([k, v]) => [k, new Set(v)])),
    );
    if (sink) store.onInference = (e) => sink(b.id, e);
    for (const c of b.constraints) store.add(programConstraint(c.name, immutableData(c.program)));
    store.finishSetup();
    return { ...b, store, active: store.propagate() };
  });
}
export function nativeKey(key: string) {
  return key.startsWith('forged:') ? key.replace('forged:', 'event:') : key;
}
export function publicValue(key: string, value: string) {
  return key.startsWith('identity:')
    ? shownIdentity(value)
    : key.startsWith('forged:')
      ? String(value === lifecycle.incident.disguised)
      : value;
}
export function branchAccepts(p: Pick<Profile, 'x' | 'y'>, h: CandidateLiteral) {
  return (h.key === 'rule:X' ? p.x.includes(h.value) : p.y === h.value) !== !!h.negated;
}
export function executeHypotheses(
  profiles: Profile[],
  rule: Extract<Deduction, { kind: 'hypothesis' }>,
) {
  for (const p of profiles)
    for (const h of rule.literals) {
      if (h.key.startsWith('rule:')) {
        p.active &&= branchAccepts(p, h);
        continue;
      }
      const key = nativeKey(h.key),
        values = p.store.domains.get(key);
      if (!values) {
        p.active = false;
        continue;
      }
      const program: ConstraintProgram = {
        kind: 'table',
        keys: [key],
        rows: [
          { [key]: [...values].filter((v) => (publicValue(h.key, v) === h.value) !== !!h.negated) },
        ],
      };
      p.store.add(programConstraint(`hypothesis:${canonical(h)}`, program));
      p.active &&= p.store.propagate();
    }
}
const factorSnapshots = new WeakMap<Constraint, {
  name: string; inputs: string; program: unknown; origin: unknown;
  factor: Solver4Branch['factors'][number];
}>();
function serializeFactor(c: Constraint): Solver4Branch['factors'][number] {
  const inputs = [...(c.inputs ?? c.reads)], key = canonical(inputs);
  const program = c.program && immutableData(c.program), origin = immutableData(c.origin);
  const cached = factorSnapshots.get(c);
  if (cached && cached.name === c.name && cached.inputs === key &&
      cached.program === program && cached.origin === origin) return cached.factor;
  const factor = immutableData({ name: c.name, inputs,
    ...(program && { program }), ...(origin !== undefined && { origin }) });
  factorSnapshots.set(c, { name: c.name, inputs: key, program, origin, factor });
  return factor;
}
export function serializeBranch(p: Profile): Solver4Branch {
  return {
    id: p.id,
    y: p.y,
    x: [...p.x],
    domains: Object.fromEntries([...p.store.domains].map(([k, v]) => [k, [...v].sort()])),
    factors: p.store.constraints.map(serializeFactor),
  };
}
/** Universal/existential candidate projection; only native configuration slots
 * are exposed. No product of character assignments is ever generated. */
export function executeProjection(
  rule: Extract<Deduction, { kind: 'projection' }>,
): Solver4Proposition[] {
  if (!rule.branches.length) return [{ kind: 'contradiction' }];
  const result: Solver4Proposition[] = [];
  for (const [key, universe] of Object.entries(rule.universe)) {
    const domains = rule.branches.map(
      (b) =>
        new Set(
          key === 'rule:X'
            ? b.x
            : key === 'rule:Y'
              ? [b.y]
              : (b.domains[nativeKey(key)] ?? []).map((v) => publicValue(key, v)),
        ),
    );
    for (const value of universe) {
      const possible = domains.some((d) => d.has(value));
      const certain = domains.every((d) => d.has(value) && (key === 'rule:X' || d.size === 1));
      if (!possible || certain)
        result.push({ kind: 'candidate', key, value, judgment: certain ? 'certain' : 'excluded' });
    }
  }
  return result;
}
export function executeDisclosure(
  rule: Extract<Deduction, { kind: 'disclosure' }>,
  universe: Record<string, string[]>,
): Solver4Proposition[] {
  if (!universe[rule.key]?.includes(rule.value)) return [];
  return [
    { kind: 'candidate', key: rule.key, value: rule.value, judgment: 'certain' },
    ...(rule.cardinality === 'one'
      ? universe[rule.key]!.filter((v) => v !== rule.value).map((value) => ({
          kind: 'candidate' as const,
          key: rule.key,
          value,
          judgment: 'excluded' as const,
        }))
      : []),
  ];
}

export function dependencyPlans(pack: RulePack) {
  return new Map([...compileSourceRules(pack)].map(([id, rule]) => {
    const program = rule.program;
    return [id, { ...rule,
      inferenceRules: program ? compileEffects(program.ability.steps, program.timing, program.ability)
        .map(source => compileEffectInference({ ...source, sourceRules: [id] })) : [],
      needs: program ? ['rules', 'record', 'domain', 'roster', 'window', 'choices', 'resources'] : ['rules', 'domain', 'roster'],
    }];
  }));
}
