import type { Observation, PlayerView } from '../../../contracts/src/game.js';
import type { CandidateLiteral } from '../../../contracts/src/candidate-relations.js';
import type { Solver4Coverage } from '../../../contracts/src/solver4.js';
import { applyDisclosure } from '../runtime/knowledge-domain.js';
import { CausalScope } from '../runtime/knowledge-scope.js';
import { routesObservation } from '../runtime/knowledge-routes.js';
import { orderedSettlement } from '../runtime/observation-history.js';
import type { RulePack } from '../runtime/model.js';
import type { ConstraintExecution } from '../runtime/knowledge-constraints.js';
import { executeSetup, executeHypotheses, serializeBranch, type Deduction } from './compiler.js';
import { NativeContinuation, nativeParameterPartition } from './native-continuation.js';
import { canonical } from '../runtime/model.js';
import { programConstraint } from '../runtime/knowledge-constraints.js';
import { sourceRuleId } from '../runtime/source-rules.js';
import { immutableData } from '../runtime/immutable-data.js';
import { JointRefiner } from './joint-search.js';
import { StructuralKey } from '../runtime/structural-key.js';

/** A reusable connected component under a set of non-plot assumptions. Plot
 * selection is a projection over these components and never mutates them. */
export class DeductionRuntime {
  readonly profiles;
  private causalScope?: CausalScope;
  get causal(): CausalScope {
    return (this.causalScope ??= new CausalScope(this.pack, this.opening, {
      explicitClosure: true,
      nativeConditions: ['FS', 'BTX'].includes(this.pack.module),
      traceSources: true,
    }));
  }
  readonly recordBindings = new Map<number, number>();
  readonly executions: { profile: string; through: number; execution: ConstraintExecution }[] = [];
  private executingThrough = 0;
  private nativeEnabled?: boolean;
  private nativeEvidence: Observation[] = [];
  private pendingNative: Observation[] = [];
  private nativeHistories = new Map<string, { search: NativeContinuation; parameters: string }>();
  private joint = new Map<string, { signature: number; refiner: JointRefiner }>();
  private jointKeys = new StructuralKey();
  private jointCursor = 0;
  readonly coverage: Solver4Coverage = {
    through: 0,
    status: 'local',
    reasons: [],
    closedWindows: [],
    completeRosterUnderAssumptions: true,
    exhaustiveSources: false,
    unstructuredFactors: [],
  };
  constructor(
    readonly pack: RulePack,
    readonly opening: PlayerView,
    readonly setup: Extract<Deduction, { kind: 'setup' }>,
    readonly hypotheses: CandidateLiteral[],
    readonly nativeWorkLimit = 4096,
    readonly jointWorkLimit = 64,
  ) {
    this.coverage.rosterBasis = opening.roster ? 'public-roster' : 'observed-characters';
    this.coverage.pendingArrivalCharacters = Object.values(pack.characters)
      .filter(
        (c) =>
          c.construction?.arrival &&
          !(opening.roster ?? opening.characters).some((r) => r.character === c.name),
      )
      .map((c) => c.name);
    // Keep the resulting domains and native constraints, not a proof of every
    // setup propagation. Actual evidence starts the execution journal below.
    this.profiles = executeSetup(setup);
    executeHypotheses(this.profiles, { kind: 'hypothesis', literals: hypotheses });
    for (const p of this.profiles)
      p.store.onInference = (execution) =>
        this.executions.push({ profile: p.id, through: this.executingThrough, execution });
    this.refineJoint(jointWorkLimit);
  }
  acceptsNativePrefix(first: Observation | undefined) {
    return (
      this.nativeEnabled ??
      (['FS', 'BTX'].includes(this.pack.module) &&
        first?.type === 'boundary' &&
        first.phase === 'discussion' &&
        first.loop === 1 &&
        first.day === 1)
    );
  }
  /** A delivery can contain many already-occurred announcements. Native hidden
   * inputs may use any of those records, with the entire delivery in the proof,
   * instead of expanding card faces which this delivery has already revealed. */
  consumeKnown(groups: Observation[][]) {
    for (const [index, group] of groups.entries())
      this.consumeStep(group, index === groups.length - 1);
  }
  consume(delivered: Observation[]) {
    this.consumeStep(delivered);
  }
  /** Extend the retained joint state by one complete group. A delivery shares
   * one native budget; intermediate steps retain pending history and branches. */
  consumeStep(delivered: Observation[], flushNative = true) {
    this.consumeLocal(delivered);
    if (this.nativeEnabled) {
      const start = delivered[0]!.sequence;
      this.pendingNative.push(
        ...orderedSettlement(delivered).map((o, i) => ({ ...o, sequence: start + i })),
      );
      if (flushNative) this.consumeNative(this.pendingNative.splice(0));
      else {
        this.coverage.status = 'partial';
        this.coverage.exhaustiveSources = false;
        const reason = '本次交付的原生历史待续算；保留前一步的联合约束和未完成分支。';
        if (!this.coverage.reasons.includes(reason)) this.coverage.reasons.push(reason);
      }
    }
    if (flushNative) this.refineJoint(this.jointWorkLimit);
  }
  private consumeLocal(delivered: Observation[]) {
    this.executingThrough = delivered.at(-1)!.sequence;
    const start = delivered[0]!.sequence;
    const group = orderedSettlement(delivered).map((o, i) => {
      this.recordBindings.set(start + i, o.sequence);
      return { ...o, sequence: start + i };
    });
    if (this.nativeEnabled === undefined)
      this.nativeEnabled =
        ['FS', 'BTX'].includes(this.pack.module) &&
        group[0]?.type === 'boundary' &&
        group[0].phase === 'discussion' &&
        group[0].loop === 1 &&
        group[0].day === 1;
    const profiles = this.profiles.filter((p) => p.active);
    // A complete settlement of size one also has an entry state. Its report
    // must not overwrite that state before death/incident projection reads it.
    const writes: (() => void)[] | undefined =
      group[0]?.simultaneousSize !== undefined ? [] : undefined;
    const simultaneous = group[0]?.simultaneousGroup !== undefined;
    if (simultaneous) this.causal.beginSimultaneous();
    for (const p of profiles) p.store.beginSettlement();
    let compound = simultaneous,
      publicOnly = true;
    for (const o of group) {
      const publicUpdate = this.causal.publicUpdate(o);
      const result = this.causal.consume(o, profiles, writes);
      compound ||= (result?.fields?.length ?? 0) > 1;
      publicOnly &&= !!result?.publicSettlement && !result.needsHistory;
      if (result?.needsHistory || (!result && !publicUpdate))
        this.incomplete(`记录 ${o.sequence} 的历史条件未穷尽。`);
      if (routesObservation('disclosure', o))
        for (const p of profiles)
          if (p.active)
            p.active = applyDisclosure(p, this.opening, o, this.causal.ex) && p.store.propagate();
      if (o.completion && !o.completion.interrupted) this.coverage.closedWindows.push(o.sequence);
      this.coverage.through = Math.max(this.coverage.through, o.sequence);
    }
    this.causal.finishSimultaneous();
    const budget = { branches: 4096 };
    const result = this.causal.finishSettlement(group, profiles, budget, compound, publicOnly);
    for (const p of profiles) {
      const joined = p.store.finishSettlement(false, 0);
      p.active &&= p.store.consistent;
      // Profiles only lose support within this runtime. Their published factors
      // and inference journal remain, but an excluded search cannot resume.
      if (!p.active) this.nativeHistories.delete(p.id);
      if (!joined.complete) this.incomplete('局部组合预算未完成。');
      for (const c of p.store.constraints)
        if (!c.program && c.reads.length) {
          const gap = `${p.id}: ${c.name}`;
          if (!this.coverage.unstructuredFactors!.includes(gap))
            this.coverage.unstructuredFactors!.push(gap);
          this.incomplete('仍有原生约束未编译为可序列化推导结构。');
        }
    }
    if (result?.open || this.causal.causeBudgetLimited || budget.branches < 0)
      this.incomplete('来源或合法选择未穷尽。');
    for (const write of writes ?? []) write();
  }
  refine(workLimit: number) {
    if (!workLimit) return false;
    this.executingThrough = this.coverage.through;
    const native = !!this.nativeEnabled && this.coverage.status === 'partial';
    const jointLimit = Math.min(Math.floor(workLimit / 4), this.jointWorkLimit);
    if (native) this.consumeNative([], workLimit - jointLimit);
    const used = this.refineJoint(native ? jointLimit : workLimit);
    return native || used > 0;
  }
  canRefine() {
    return (!!this.nativeEnabled && this.coverage.status === 'partial') || this.coverage.joint?.status === 'pending';
  }
  private jointSignature(p: (typeof this.profiles)[number]) {
    return this.jointKeys.key([
      [...p.store.domains].map(([k, v]) => [k, [...v]]),
      p.store.constraints.map(c => [c.name, immutableData(c.program)]),
    ]);
  }
  private refineJoint(limit: number) {
    const deadline = performance.now() + 50;
    const profiles = this.profiles.filter(p => p.active);
    const live = new Set(profiles.map(p => p.id));
    for (const id of this.joint.keys()) if (!live.has(id)) this.joint.delete(id);
    for (const p of profiles) {
      const signature = this.jointSignature(p);
      if (this.joint.get(p.id)?.signature !== signature)
        this.joint.set(p.id, { signature, refiner: new JointRefiner(p.store) });
    }
    let used = 0, idle = 0;
    while (profiles.length && used < limit && idle < profiles.length && performance.now() < deadline) {
      const p = profiles[this.jointCursor++ % profiles.length]!;
      const state = this.joint.get(p.id)!;
      const result = state.refiner.advance(Math.min(8, limit - used), Math.max(0, deadline - performance.now()));
      used += result.used;
      idle = result.used ? 0 : idle + 1;
      p.active &&= p.store.consistent;
      if (!p.active) this.nativeHistories.delete(p.id);
      // Learned restrictions are logically redundant. Keep the current pass
      // and its detached continuation; new evidence invalidates the signature.
      state.signature = this.jointSignature(p);
    }
    const results = [...this.joint.values()].map(s => s.refiner.snapshot());
    const sum = (key: keyof (typeof results)[number]) => results.reduce((n, s) => n + s[key], 0);
    const pending = sum('pending'), unknown = sum('unknown');
    this.coverage.joint = { status: pending ? 'pending' : unknown ? 'limited' : 'finished',
      pending, unknown, work: sum('work'), exclusions: sum('exclusions') };
    return used;
  }
  private consumeNative(group: Observation[], workLimit = this.nativeWorkLimit) {
    // Every profile reads the same owned evidence; normalization can reuse
    // its keys while mutable caller records remain detached from the search.
    group = immutableData(group);
    this.nativeEvidence.push(...group);
    if (group.length) this.coverage.through = group.at(-1)!.sequence;
    let complete = true;
    const active = this.profiles.filter((p) => p.active);
    // One request has one total work limit. A dormant plot branch still gets a
    // retained continuation; it must not multiply the caller's budget.
    const perProfile = Math.floor(workLimit / Math.max(1, active.length));
    let remainder = workLimit - perProfile * active.length;
    for (const p of this.profiles) {
      if (!p.active) continue;
      const hasParameter = (this.opening.roster ?? this.opening.characters).some(
        (c) => this.pack.characters[c.character]?.construction?.parameter,
      );
      const parameters = hasParameter
        ? canonical(nativeParameterPartition(this.pack, this.opening, p, this.nativeEvidence))
        : '';
      let component = this.nativeHistories.get(p.id);
      let replay = false;
      if (!component || component.parameters !== parameters) {
        // A refined unbounded parameter partition invalidates only this native
        // continuation. Raw records remain the replay source.
        const base = executeSetup({
          ...this.setup,
          branches: this.setup.branches.filter((b) => b.id === p.id),
        })[0]!;
        executeHypotheses([base], { kind: 'hypothesis', literals: this.hypotheses });
        component = {
          search: NativeContinuation.opening(this.pack, this.opening, base, this.nativeEvidence),
          parameters,
        };
        this.nativeHistories.set(p.id, component);
        replay = true;
      }
      const result = component.search.append(
        replay ? this.nativeEvidence : group,
        perProfile + (remainder-- > 0 ? 1 : 0),
      );
      complete &&= result.status === 'complete';
      p.store.upsert(
        programConstraint('native-history', result.relation, {
          kind: 'native-recorded-prefix',
          ruleDigest: this.pack.digest,
          records: this.nativeEvidence.map((o) => o.sequence),
          snapshot: 'persistent-native-continuation',
          noCompleteScriptEnumeration: true,
          completeness: {
            matchedPrefix: result.status === 'complete',
            branches: result.branches,
            work: result.work,
          },
          parameters: hasParameter ? JSON.parse(parameters) : [],
        }),
      );
      p.active &&= p.store.propagate();
      if (!p.active) this.nativeHistories.delete(p.id);
    }
    this.coverage.status = complete ? 'complete' : 'partial';
    this.coverage.exhaustiveSources = complete;
    this.coverage.reasons = complete
      ? []
      : ['原生历史延续仍有预算内未完成的分支，保留其候选与关联。'];
  }
  private incomplete(reason: string) {
    this.coverage.status = 'partial';
    if (!this.coverage.reasons.includes(reason)) this.coverage.reasons.push(reason);
  }
  branches() {
    return this.profiles.filter((p) => p.active).map(serializeBranch);
  }
  deductions(): Deduction[] {
    return this.profiles.flatMap((p) =>
      p.store.constraints.flatMap((c) =>
        c.program
          ? [
              {
                kind: 'constraint' as const,
                profile: p.id,
                name: c.name,
                program: c.program,
                origin: c.origin,
              },
            ]
          : [],
      ),
    );
  }
  /** Direct source references plus native declarations needed to interpret
   * effective identity, construction and traits in this joint branch. */
  sourceReferences(profile: string, execution: ConstraintExecution) {
    const refs = new Set<string>([sourceRuleId('setup', this.pack.module, '/setupRules')]);
    const p = this.profiles.find((p) => p.id === profile);
    for (const plot of p ? [p.y, ...p.x] : []) refs.add(sourceRuleId('plot', plot, '/declaration'));
    for (const c of this.opening.roster ?? this.opening.characters) {
      refs.add(sourceRuleId('character', c.character, '/declaration'));
      const definition = this.pack.characters[c.character];
      if (definition?.fixedIdentity)
        refs.add(sourceRuleId('character', c.character, '/fixedIdentity'));
      if (definition?.construction?.replacement)
        refs.add(sourceRuleId('character', c.character, '/construction/replacement'));
    }
    const collect = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(collect);
        return;
      }
      const obj = node as Record<string, unknown>;
      if (Array.isArray(obj.sourceRules))
        for (const id of obj.sourceRules) if (typeof id === 'string') refs.add(id);
      for (const key of ['records', 'alternatives', 'inference', 'source']) collect(obj[key]);
    };
    collect(execution.program);
    collect(execution.origin);
    for (const [key, values] of Object.entries(execution.inputs))
      if (key.startsWith('identity:'))
        for (const value of values)
          for (const name of value.split('/'))
            if (this.pack.identities[name])
              refs.add(sourceRuleId('identity', name, '/declaration'));
    return [...refs];
  }
}
