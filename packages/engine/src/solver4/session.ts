import {
  completeObservationGroups,
  type Observation,
  type Observer,
  type PlayerView,
} from '../../../contracts/src/game.js';
import type { CandidateClause, CandidateLiteral } from '../../../contracts/src/candidate-relations.js';
import type {
  Solver4Branch,
  Solver4Dependency,
  Solver4Support,
  Solver4View,
} from '../../../contracts/src/solver4.js';
import { canonical, type RulePack } from '../runtime/model.js';
import { incompleteContent } from '../runtime/knowledge-domain.js';
import { ConclusionStore } from './proof-store.js';
import {
  branchAccepts,
  compileSetup,
  dependencyPlans,
  executeDisclosure,
  executeHypotheses,
  executeProjection,
  nativeKey,
  publicValue,
  type Deduction,
} from './compiler.js';
import { DeductionRuntime } from './runtime.js';
import { sourceRuleId } from '../runtime/source-rules.js';
import { immutableData } from '../runtime/immutable-data.js';
import { StructuralKey } from '../runtime/structural-key.js';
import { JointSearch } from './joint-search.js';

type Universe = Record<string, string[]>;
type SolvedPrefix = Readonly<{
  through: number;
  conclusion: string;
  relation: string;
  runtime: DeductionRuntime;
}>;
type Inference = {
  id: string;
  ruleVersion: string;
  through: number;
  rule: Deduction;
  records: number[];
  bindings: [number, number][];
  certificates: unknown;
};
const normalize = (h: CandidateLiteral[]) =>
  [
    ...new Map(
      h.map((v) => [canonical({ ...v, negated: !!v.negated }), { ...v, negated: !!v.negated }]),
    ).values(),
  ].sort((a, b) => canonical(a).localeCompare(canonical(b)));

/** One player's append-only evidence. No EngineState or secret script accepted. */
export class Solver4 {
  private pack: RulePack;
  private readonly opening: PlayerView;
  private history: Observation[] = [];
  private committed = 0;
  private hypotheses: CandidateLiteral[] = [];
  private arrivals = new Map<string, string>();
  private graph = new ConclusionStore();
  private setup!: ReturnType<typeof compileSetup>;
  private effective!: PlayerView;
  private universe: Universe = {};
  private runtimes = new Map<string, DeductionRuntime>();
  private current!: DeductionRuntime;
  private solved?: SolvedPrefix;
  private stepOrdinal = 0;
  private revision = 0;
  private ruleVersion = '';
  private rosterVersion = '';
  private domainVersion = '';
  private ruleArchive = new Map<string, { pack: RulePack; plans?: ReturnType<typeof dependencyPlans> }>();
  private inferences = new Map<string, Inference>();
  private inferenceIds = new Map<string, string>();
  private inferenceKeys = new StructuralKey();
  private coverageIds = new Set<string>();
  private factorNodes = new WeakMap<
    DeductionRuntime,
    { offset: number; latest: Map<string, string> }
  >();
  private stats = { transactions: 0, rebuilds: 0, reusedConclusions: 0, reusedComponents: 0 };

  constructor(
    pack: RulePack,
    opening: PlayerView,
    readonly observer: Observer = 'protagonists',
    readonly options: { nativeWorkLimit?: number; jointWorkLimit?: number } = {},
  ) {
    if (
      !Number.isSafeInteger(options.nativeWorkLimit ?? 4096) ||
      (options.nativeWorkLimit ?? 4096) < 0
    )
      throw Error('Invalid solver4 work limit');
    if (!Number.isSafeInteger(options.jointWorkLimit ?? 64) || (options.jointWorkLimit ?? 64) < 0)
      throw Error('Invalid solver4 joint work limit');
    if (
      opening.module !== pack.module ||
      opening.anniversary !== pack.anniversary ||
      opening.loop !== 1 ||
      opening.day !== 1 ||
      opening.phase !== 'discussion'
    )
      throw Error('求解器4需要相同规则版本的首轮商议公开视图。');
    this.pack = structuredClone(pack);
    this.opening = immutableData({ ...opening, observations: [] });
    this.graph.set({ kind: 'record', id: 'opening', version: canonical(this.opening) });
    this.configure();
    this.reset(false);
  }
  private configure() {
    this.ruleVersion = `${this.pack.digest}:${++this.revision}`;
    this.graph.set({ kind: 'rules', id: 'native', version: this.ruleVersion });
    this.ruleArchive.set(this.ruleVersion, { pack: this.pack });
  }
  private visibleOpening() {
    const view = structuredClone(this.opening);
    const roster = new Map((view.roster ?? view.characters).map((c) => [c.id, c.character]));
    for (const [id, character] of this.arrivals) roster.set(id, character);
    view.roster = [...roster].map(([id, character]) => ({ id, character }));
    view.characters = view.characters.filter((c) => roster.has(c.id));
    return view;
  }
  private validate(pack: RulePack, view: PlayerView) {
    const missing = incompleteContent(pack, view).concat(
      Object.values(pack.plots)
        .filter((p) => !p.supported)
        .map((p) => p.name),
    );
    if (missing.length) throw Error(`求解器4规则资产不完整：${missing.join(' ')}`);
  }
  private base(): Solver4Dependency[] {
    return [
      { kind: 'rules', id: 'native', version: this.ruleVersion },
      { kind: 'record', id: 'opening', version: canonical(this.opening) },
      { kind: 'assumption', id: 'roster', version: this.rosterVersion },
      { kind: 'domain', id: 'base', version: this.domainVersion },
    ];
  }
  private assumptionDependencies(): Solver4Dependency[] {
    return [{ kind: 'assumption', id: 'hypotheses', version: canonical(this.hypotheses) }];
  }
  private reset(count = true) {
    this.solved = undefined;
    this.effective = this.visibleOpening();
    this.validate(this.pack, this.effective);
    this.rosterVersion = canonical(this.effective.roster);
    this.universe = {};
    for (const c of this.effective.roster!)
      this.universe[`identity:${c.id}`] = Object.keys(this.pack.identities);
    for (const type of ['X', 'Y'])
      this.universe[`rule:${type}`] = Object.values(this.pack.plots)
        .filter((p) => p.type === type)
        .map((p) => p.name);
    for (const e of this.opening.incidents) {
      this.universe[`culprit:${e.day}`] = [
        ...this.effective.roster!.map((c) => c.id),
        ...(Object.values(this.pack.incidents).some((i) => i.crowdThreshold !== undefined)
          ? ['hospital', 'shrine', 'city', 'school']
          : []),
      ];
      if (this.pack.module === 'MZ') this.universe[`forged:${e.day}`] = ['false', 'true'];
    }
    this.domainVersion = canonical(this.universe);
    this.graph.setMany([
      ...[...this.coverageIds].map((id) => ({ kind: 'coverage' as const, id })),
      { kind: 'assumption', id: 'roster', version: this.rosterVersion },
      { kind: 'domain', id: 'base', version: this.domainVersion },
      ...this.assumptionDependencies(),
    ]);
    this.coverageIds.clear();
    this.setup = immutableData(compileSetup(this.pack, this.effective));
    this.runtimes.clear();
    this.committed = 0;
    this.selectRuntime();
    this.initializeBaseline();
    this.consume();
    if (count) this.stats.rebuilds++;
  }
  private selectRuntime() {
    const roles = this.hypotheses.filter((h) => !h.key.startsWith('rule:'));
    const signature = canonical(roles);
    const cached = this.runtimes.get(signature);
    if (cached) {
      this.current = cached;
      cached.consumeKnown(
        completeObservationGroups(this.history.slice(cached.coverage.through, this.committed)),
      );
      this.stats.reusedComponents += cached.profiles.length;
      return;
    }
    const runtime = new DeductionRuntime(
      this.pack,
      this.effective,
      this.setup,
      roles,
      this.options.nativeWorkLimit,
      this.options.jointWorkLimit,
    );
    runtime.coverage.rosterBasis = this.opening.roster ? 'public-roster' : 'observed-characters';
    if (this.opening.roster) runtime.coverage.pendingArrivalCharacters = [];
    runtime.consumeKnown(completeObservationGroups(this.history.slice(0, this.committed)));
    this.runtimes.set(signature, runtime);
    this.current = runtime;
  }
  append(
    observations: readonly Observation[],
    visibleCharacters: readonly { id: string; character: string }[] = [],
  ) {
    const next = this.history.slice();
    for (const o of observations) {
      if (!Number.isSafeInteger(o.sequence) || o.sequence < 1) throw Error('观察序号无效。');
      const prior = next[o.sequence - 1];
      if (prior) {
        if (canonical(prior) !== canonical(o)) throw Error('原始记录不可改写。');
      } else {
        if (o.sequence !== next.length + 1) throw Error('观察序号不连续。');
        next.push(immutableData(o));
      }
    }
    const groups = completeObservationGroups(next, false);
    const arrivals = new Map(this.arrivals);
    for (const o of groups.flat()) {
      if (
        o.type !== 'character' ||
        o.data.status !== 'alive' ||
        typeof o.data.character !== 'string'
      )
        continue;
      const id = o.data.character;
      const character =
        (this.opening.roster ?? this.opening.characters).find((c) => c.id === id)?.character ??
        visibleCharacters.find((c) => c.id === id)?.character ??
        (typeof o.data.name === 'string' ? o.data.name : undefined);
      if (character && this.pack.characters[character]?.construction?.arrival)
        arrivals.set(id, character);
    }
    const added = next.slice(this.history.length);
    this.history = next;
    this.graph.setMany(
      added.map((o) => ({
        kind: 'record' as const,
        id: String(o.sequence),
        version: canonical(o),
      })),
    );
    if (canonical([...arrivals]) !== canonical([...this.arrivals])) {
      this.arrivals = arrivals;
      this.reset();
    } else this.consume();
  }
  update(view: PlayerView) {
    if (view.module !== this.pack.module || view.anniversary !== this.pack.anniversary)
      throw Error('观察所属游戏不匹配。');
    if (view.observations.length < this.history.length) throw Error('原始记录不可缩短。');
    this.append(view.observations, view.characters);
  }
  /** Continue unfinished native branches using the same occurred evidence. */
  refine(workLimit = 4096) {
    if (!Number.isSafeInteger(workLimit) || workLimit < 0)
      throw Error('Invalid solver4 work limit');
    if (this.current.refine(workLimit)) this.publish();
    return this.snapshot();
  }
  private consume() {
    const groups = completeObservationGroups(this.history.slice(this.committed), false);
    // Bound the call stack, retaining the recursive result across chunks/appends.
    for (let start = 0; start < groups.length; start += 64)
      this.solveSteps(this.solved!, groups, start, Math.min(start + 64, groups.length));
  }
  private solveSteps(
    previous: SolvedPrefix,
    groups: Observation[][],
    index: number,
    end: number,
  ): SolvedPrefix {
    if (index === end) return previous;
    if (
      previous !== this.solved ||
      previous.runtime !== this.current ||
      previous.through !== this.committed
    )
      throw Error('A recursive step must extend the current solved prefix');
    const group = groups[index]!;
    previous.runtime.consumeStep(group, index === groups.length - 1);
    this.committed = group.at(-1)!.sequence;
    this.stats.transactions++;
    const next = this.publish(previous);
    for (const o of group) this.disclose(o);
    return this.solveSteps(next, groups, index + 1, end);
  }
  private remember(rule: Deduction, through = this.committed) {
    const identity = String(this.inferenceKeys.key([this.ruleVersion, this.rosterVersion, rule]));
    const prior = this.inferenceIds.get(identity);
    if (prior) return prior;
    const id = `inference:${this.inferences.size + 1}`;
    this.inferenceIds.set(identity, id);
    this.inferences.set(id, {
      id,
      ruleVersion: this.ruleVersion,
      through,
      rule: immutableData(rule),
      records: this.history.slice(0, through).map((o) => o.sequence),
      bindings: [...this.current.recordBindings],
      certificates: structuredClone(this.current.coverage),
    });
    return id;
  }
  private binding(producer: Solver4Support['binding']['producer']): Solver4Support['binding'] {
    const o = this.history[this.committed - 1];
    return {
      observer: this.observer,
      through: this.committed,
      producer,
      subjects: Object.keys(this.universe),
      records: this.history.slice(0, this.committed).map((o) => o.sequence),
      ...(o && { window: { loop: o.loop, day: o.day, phase: o.phase } }),
    };
  }
  private initializeBaseline(): SolvedPrefix {
    if (this.committed !== 0) throw Error('A baseline cannot include game evidence');
    const plots = this.hypotheses.filter((h) => h.key.startsWith('rule:'));
    const branches = immutableData(this.current.branches().filter((b) => plots.every((h) => branchAccepts(b, h))));
    const baseline = this.graph.add(
      { kind: 'baseline', ordinal: ++this.stepOrdinal, through: 0 },
      {
        dependencies: [...this.base(), ...this.assumptionDependencies()],
        rules: [sourceRuleId('setup', this.pack.module, '/setupRules')],
        inferences: [this.remember(this.setup, 0), this.remember({ kind: 'hypothesis', literals: this.hypotheses }, 0),
          ...this.current.deductions().filter(d => d.kind === 'constraint' && d.name.startsWith('joint-refutation:')).map(d => this.remember(d, 0))],
        binding: this.binding('setup'),
      },
    );
    // No occurred events exist yet, so there are no causal clauses or history
    // branches to construct. Native setup factors remain inside each branch.
    return this.publishRelation(baseline, branches, []);
  }
  private publish(previous = this.solved): SolvedPrefix {
    if (this.committed === 0) return this.initializeBaseline();
    const dependencies: Solver4Dependency[] = [
      ...(previous
        ? [{ kind: 'conclusion' as const, id: previous.conclusion }]
        : [...this.base(), ...this.assumptionDependencies()]),
      ...this.history
        .slice(previous?.through ?? 0, this.committed)
        .map((o) => ({ kind: 'record' as const, id: String(o.sequence), version: canonical(o) })),
    ];
    // Refining the same prefix must not invalidate its own predecessor.
    const ordinal = ++this.stepOrdinal;
    const id = `coverage:step:${ordinal}`;
    const version = canonical([this.ruleVersion, this.rosterVersion, this.current.coverage]);
    this.coverageIds.add(id);
    this.graph.set({ kind: 'coverage', id, version });
    dependencies.push({ kind: 'coverage', id, version });
    const plotHypotheses = this.hypotheses.filter((h) => h.key.startsWith('rule:'));
    const selected = this.current.profiles.filter(
      (p) => p.active && plotHypotheses.every((h) => branchAccepts(p, h)),
    );
    const selectedIds = new Set(selected.map((p) => p.id));
    const branches = immutableData(this.current.branches().filter((b) => selectedIds.has(b.id)));
    const clauses = immutableData(this.current.causal.candidateClauses(selected));
    const setupInference = this.remember(this.setup, 0);
    const inferences: string[] = previous
      ? []
      : [
          setupInference,
          ...this.current.deductions().map((d) => this.remember(d)),
          this.remember({ kind: 'hypothesis', literals: this.hypotheses }),
        ];
    // Commit each executed constraint and its direct input dependencies, even
    // when only the relation changed or this execution removed no new value.
    // A factor proposition is explicitly scoped to its profile (an implication).
    const journal = this.factorNodes.get(this.current) ?? {
      offset: 0,
      latest: new Map<string, string>(),
    };
    const active = journal.latest;
    const factors: string[] = [];
    const base = immutableData(this.base());
    const prefixDependencies = new Map<number, Solver4Dependency[]>();
    const binding = immutableData(this.binding(this.committed ? 'settlement' : 'setup'));
    const roleVersion = canonical(this.current.hypotheses);
    const roleId = `component:${roleVersion}`;
    this.graph.set({ kind: 'assumption', id: roleId, version: 'valid' });
    const roleDependency = immutableData({ kind: 'assumption' as const, id: roleId, version: 'valid' });
    for (const [executionIndex, { profile, through, execution: e }] of this.current.executions
      .slice(journal.offset)
      .entries()) {
      const rule: Deduction = {
        kind: 'constraint',
        profile,
        name: e.name,
        program: e.program,
        origin: e.origin,
      };
      const inference = this.remember(rule, through);
      inferences.push(inference);
      let prefix = prefixDependencies.get(through);
      if (!prefix) {
        prefix = immutableData([...base, ...this.history.slice(0, through)
          .map(o => ({ kind: 'record' as const, id: String(o.sequence), version: canonical(o) }))]);
        prefixDependencies.set(through, prefix);
      }
      const direct = [...prefix];
      // Only non-plot assumptions participate in native constraint execution.
      direct.push(roleDependency);
      for (const key of Object.keys(e.inputs)) {
        const parent = active.get(`${profile}:${key}`);
        if (parent) direct.push({ kind: 'conclusion', id: parent });
      }
      const certificateId = `execution:${through}:${roleVersion}:${journal.offset + executionIndex}`;
      const certificateVersion = canonical({
        rules: this.ruleVersion,
        roster: this.rosterVersion,
        domain: this.domainVersion,
        through,
        closedWindows: this.current.coverage.closedWindows.filter((n) => n <= through),
        exhaustiveSources: this.current.coverage.exhaustiveSources,
      });
      this.coverageIds.add(certificateId);
      this.graph.set({ kind: 'coverage', id: certificateId, version: certificateVersion });
      direct.push({ kind: 'coverage', id: certificateId, version: certificateVersion });
      const factor = this.graph.add(
        {
          kind: 'factor',
          profile,
          hypotheses: this.current.hypotheses,
          name: e.name,
          program: e.program,
          inputs: e.inputs,
          outputs: e.outputs,
          consistent: e.consistent,
        },
        {
          dependencies: direct,
          rules: this.current.sourceReferences(profile, e),
          inferences: [setupInference, inference],
          binding: {
            ...binding,
            producer: through ? 'settlement' : 'setup',
            through,
            subjects: Object.keys(e.inputs),
          },
        },
      );
      factors.push(factor);
      for (const key of Object.keys(e.outputs)) active.set(`${profile}:${key}`, factor);
    }
    journal.offset = this.current.executions.length;
    journal.latest = active;
    this.factorNodes.set(this.current, journal);
    for (const factor of new Set(previous ? factors : [...factors, ...active.values()]))
      dependencies.push({ kind: 'conclusion', id: factor });
    const step = this.graph.add(
      {
        kind: 'step',
        ordinal,
        through: this.committed,
        ...(previous && { previous: previous.conclusion }),
      },
      {
        dependencies,
        rules: previous ? [] : [sourceRuleId('setup', this.pack.module, '/setupRules')],
        inferences: [...new Set(inferences)],
        binding: {
          ...this.binding(this.committed ? 'settlement' : 'setup'),
          records: this.history
            .slice(previous?.through ?? 0, this.committed)
            .map((o) => o.sequence),
        },
      },
    );
    return this.publishRelation(step, branches, clauses, previous);
  }
  private publishRelation(step: string, branches: Solver4Branch[], clauses: CandidateClause[], previous?: SolvedPrefix): SolvedPrefix {
    const relation = this.graph.add(
      { kind: 'relation', branches, clauses },
      {
        dependencies: [{ kind: 'conclusion', id: step }],
        rules: [],
        inferences: [],
        binding: this.binding(this.committed ? 'settlement' : 'setup'),
      },
    );
    if (relation !== previous?.relation) {
      const projection: Extract<Deduction, { kind: 'projection' }> = {
        kind: 'projection',
        branches,
        universe: this.universe,
      };
      const projectionId = this.remember(projection);
      for (const proposition of executeProjection(projection))
        this.graph.add(proposition, {
          dependencies: [
            { kind: 'conclusion', id: relation },
            { kind: 'domain', id: 'base', version: this.domainVersion },
          ],
          rules: [],
          inferences: [projectionId],
          binding: this.binding('projection'),
        });
    }
    return (this.solved = Object.freeze({
      through: this.committed,
      conclusion: step,
      relation,
      runtime: this.current,
    }));
  }
  private disclose(o: Observation) {
    let rule: Extract<Deduction, { kind: 'disclosure' }> | undefined;
    if (o.type === 'rule' && typeof o.data.rule === 'string' && this.pack.plots[o.data.rule]) {
      const type = this.pack.plots[o.data.rule]!.type;
      rule = {
        kind: 'disclosure',
        key: `rule:${type}`,
        value: o.data.rule,
        cardinality: type === 'X' ? 'many' : 'one',
      };
    } else if (o.type === 'culprit' && typeof o.data.culprit === 'string')
      rule = {
        kind: 'disclosure',
        key: `culprit:${o.data.day}`,
        value: o.data.culprit,
        cardinality: 'one',
      };
    if (!rule) return;
    for (const proposition of executeDisclosure(rule, this.universe))
      this.graph.add(proposition, {
        dependencies: [
          { kind: 'record', id: String(o.sequence), version: canonical(o) },
          { kind: 'rules', id: 'native', version: this.ruleVersion },
        ],
        rules: [],
        inferences: [this.remember(rule, o.sequence)],
        binding: {
          observer: this.observer,
          through: o.sequence,
          producer: 'disclosure',
          subjects: [rule.key],
          records: [o.sequence],
          window: { loop: o.loop, day: o.day, phase: o.phase },
        },
      });
  }
  setHypotheses(hypotheses: CandidateLiteral[]) {
    const normalized = normalize(hypotheses);
    for (const h of normalized)
      if (!this.universe[h.key]?.includes(h.value)) throw Error(`未知候选：${h.key}=${h.value}`);
    if (canonical(normalized) === canonical(this.hypotheses)) return;
    const before = new Set(
      this.graph
        .snapshot()
        .conclusions.filter((c) => c.active)
        .map((c) => c.id),
    );
    this.hypotheses = immutableData(normalized);
    // A different context cannot inherit conditional eliminations.
    this.solved = undefined;
    this.graph.setMany(this.assumptionDependencies());
    this.selectRuntime();
    this.publish();
    this.stats.reusedConclusions = this.graph
      .snapshot()
      .conclusions.filter((c) => c.active && before.has(c.id)).length;
  }
  replaceRules(pack: RulePack) {
    if (pack.module !== this.pack.module || pack.anniversary !== this.pack.anniversary)
      throw Error('不能改变游戏模组。');
    this.validate(pack, this.effective);
    this.pack = structuredClone(pack);
    this.configure();
    this.reset();
  }
  compatible(literals: CandidateLiteral[]): 'excluded' | 'not-ruled-out' {
    return this.checkJoint(literals).status;
  }
  /** Read-only, bounded check. Certificates retain the exact bound factors and
   * assumptions; bound witnesses are not certificates of complete histories. */
  checkJoint(literals: CandidateLiteral[], workLimit = 256) {
    return this.beginJointCheck(literals).advance(workLimit);
  }
  /** Owns this exact prefix and hypothesis context, even if the session later
   * receives more evidence. Call beginJointCheck again for a newer prefix. */
  beginJointCheck(literals: CandidateLiteral[]) {
    for (const h of literals)
      if (!this.universe[h.key]?.includes(h.value)) throw Error(`未知候选：${h.key}=${h.value}`);
    const plots = [...this.hypotheses, ...literals].filter((h) => h.key.startsWith('rule:'));
    const searches: { profile: string; search: JointSearch }[] = [];
    for (const p of this.current.profiles) {
      if (!p.active || !plots.every((h) => branchAccepts(p, h))) continue;
      const probe = p.store.clone({ checks: 0, removed: 0, branches: 0 });
      for (const h of literals.filter(h => !h.key.startsWith('rule:'))) {
        const key = nativeKey(h.key);
        if (!probe.domains.has(key)) probe.domains.set(key, new Set());
        probe.narrow(key, [...probe.values(key)].filter(v => (publicValue(h.key, v) === h.value) !== !!h.negated));
      }
      searches.push({ profile: p.id, search: new JointSearch(probe) });
    }
    const context = immutableData({ through: this.committed, assumptions: [...this.hypotheses, ...literals],
      rules: this.ruleVersion, roster: this.rosterVersion, coverage: this.current.coverage });
    let offset = 0;
    const certificates: { profile: string; basis: JointSearch['basis']; result: ReturnType<JointSearch['advance']> }[] = [];
    return { advance(workLimit = 256) {
      if (!Number.isSafeInteger(workLimit) || workLimit < 0) throw Error('Invalid joint work limit');
      let remaining = workLimit;
      const deadline = performance.now() + 50;
      while (offset < searches.length) {
        const { profile, search } = searches[offset]!;
        const result = search.advance(remaining, Math.max(0, deadline - performance.now()));
        remaining -= result.work;
        certificates[offset] = { profile, basis: search.basis, result };
        if (result.status !== 'excluded') return { status: 'not-ruled-out' as const,
          complete: result.complete, context, certificates: immutableData(certificates) };
        offset++;
      }
      return { status: 'excluded' as const, complete: true, context, certificates: immutableData(certificates) };
    } };
  }
  snapshot(): Solver4View {
    const { conclusions, supports } = this.graph.snapshot();
    const candidates: Solver4View['candidates'] = Object.fromEntries(
      Object.entries(this.universe).map(([k, v]) => [
        k,
        Object.fromEntries(v.map((v) => [v, 'possible' as const])),
      ]),
    );
    for (const c of conclusions) {
      const p = c.proposition;
      if (c.active && !c.when.length && p.kind === 'candidate' && candidates[p.key]?.[p.value])
        candidates[p.key]![p.value] = p.judgment;
    }
    return {
      observer: this.observer,
      through: this.committed,
      status: conclusions.some((c) => c.active && c.proposition.kind === 'contradiction')
        ? 'contradiction'
        : 'consistent',
      candidates,
      conclusions,
      supports,
      relations: conclusions.filter((c) => c.active && c.proposition.kind === 'relation'),
      coverage: { ...structuredClone(this.current.coverage), canRefine: this.current.canRefine() },
      assumptions: [
        { id: 'roster', version: this.rosterVersion },
        { id: 'hypotheses', version: canonical(this.hypotheses) },
      ],
      stats: { ...this.stats },
    };
  }
  evidence() {
    return structuredClone(this.history);
  }
  rules() {
    return structuredClone(
      [...this.ruleArchive.keys()].map((version) => ({ version, plans: [...this.plans(version)] })),
    );
  }
  private plans(version: string) {
    const archive = this.ruleArchive.get(version)!;
    return (archive.plans ??= dependencyPlans(archive.pack));
  }
  inferenceRules() {
    return structuredClone([...this.inferences.values()]);
  }
  /** All native abilities, construction fields, traits and lifecycle sources,
   * each with separate deity/transfer-student dependency provenance. */
  sourceRules() {
    return structuredClone([...this.plans(this.ruleVersion).values()]);
  }
  sourceTrace() {
    const selected = new Set(
      this.current.profiles
        .filter((p) =>
          this.hypotheses
            .filter((h) => h.key.startsWith('rule:'))
            .every((h) => branchAccepts(p, h)),
        )
        .map((p) => p.id),
    );
    const traced = (this.committed ? this.current.causal.sourceTrace() : [])
      .filter((t) => !t.profile || selected.has(t.profile))
      .map((t) => ({
        ...t,
        observation: this.current.recordBindings.get(t.observation) ?? t.observation,
      }));
    if (this.current.coverage.rosterBasis === 'observed-characters')
      for (const character of this.current.coverage.pendingArrivalCharacters ?? [])
        traced.push({
          observation: 0,
          field: 'roster',
          owner: `尚未公开的${character}（若有）`,
          sourceRules: [
            sourceRuleId('character', character, '/construction/arrival'),
            sourceRuleId('setup', this.pack.module, '/setupRules'),
          ],
          status: 'unresolved',
          requires: [],
          reason:
            '名单未完整公开：其身份配额、剧本卡牌读取及后续能力来源仍待确认。当前候选筛选以已公开名单为条件。',
        });
    return traced;
  }
  reconstruct() {
    const fresh = new Solver4(this.pack, this.opening, this.observer, this.options);
    fresh.append(
      this.history,
      [...this.arrivals].map(([id, character]) => ({ id, character })),
    );
    fresh.setHypotheses(this.hypotheses);
    return fresh;
  }
}
