import { executeConstraint, type ConstraintProgram } from './knowledge-program.js';
import { immutableData } from './immutable-data.js';
import type { SourceSupportInferenceRule } from './knowledge-causes.js';
/** Finite domains with declared dependencies. No Cartesian product is built at initialization. */
export type Domains = Map<string, Set<string>>;
export interface Constraint {
  program?: ConstraintProgram | SourceSupportInferenceRule;
  /** Bind native predicates before any propagation, preserving the base domain. */
  compile?: (store: ConstraintStore) => ConstraintProgram;
  origin?: unknown;
  /** Expose the same binary predicate to the read-only candidate projection. */
  pairAllows?: (a: string, b: string) => boolean;
  cause?: boolean;
  /** Actual hidden inputs. reads may also contain variables that merely wake propagation. */
  inputs?: string[];
  neighbors?: (store: ConstraintStore, key: string) => string[];
  name: string;
  reads: string[];
  revise: (store: ConstraintStore) => void;
}
export interface PropagationStats {
  checks: number;
  removed: number;
  branches: number;
}
export interface ConstraintExecution {
  name: string;
  program: ConstraintProgram | SourceSupportInferenceRule;
  origin?: unknown;
  inputs: Record<string, string[]>;
  outputs: Record<string, string[]>;
  consistent: boolean;
}
export class ConstraintStore {
  readonly domains: Domains;
  readonly constraints: Constraint[] = [];
  private dependencies = new Map<string, Set<number>>();
  private queue = new Set<number>();
  private invalid = false;
  private setupCount = 0;
  private settlementInputs?: Set<string>;
  private propagating = false;
  /** Opt-in proof journal. Branch probes never inherit a live producer sink. */
  onInference?: (execution: ConstraintExecution) => void;

  finishSetup() {
    this.setupCount = this.constraints.length;
  }
  beginSettlement() {
    this.settlementInputs = new Set();
  }
  /** Enumerate evidence inputs only. Allocation, copying and legal event pairs propagate on each branch. */
  finishSettlement(compound: boolean, budget: number) {
    const inputs = this.settlementInputs;
    this.settlementInputs = undefined;
    const keys = new Set<string>();
    let branches = 0,
      complete = true;
    if (!compound || !inputs?.size || !this.consistent) return { keys, branches, complete };
    const evidence = new Set(inputs);
    for (const factor of this.constraints.slice(this.setupCount))
      for (const key of factor.inputs ?? factor.reads) evidence.add(key);
    for (const seed of inputs) {
      if (!this.consistent || keys.has(seed) || this.values(seed).size <= 1) continue;
      const connected = this.related([seed], true);
      // Setup-only slots transmit quotas or copy constraints but stay symbolic.
      const component = [...connected].filter((k) => evidence.has(k) && this.values(k).size > 1);
      for (const k of component) keys.add(k);
      if (component.length < 2) continue;
      const result = this.projectComponent(component, budget - branches);
      branches += result.branches;
      complete &&= result.complete;
    }
    return { keys, branches, complete };
  }
  private projectComponent(component: string[], budget: number) {
    let branches = 0,
      complete = true;
    const ordered = component.sort((a, b) => this.values(a).size - this.values(b).size);
    const support: Domains = new Map(ordered.map((k) => [k, new Set<string>()]));
    const covered = () => ordered.every((k) => support.get(k)!.size === this.values(k).size);
    const visit = (s: ConstraintStore, index: number) => {
      while (index < ordered.length && s.values(ordered[index]!).size === 1) index++;
      if (index === ordered.length) {
        for (const key of ordered) support.get(key)!.add(s.values(key).values().next().value!);
        return;
      }
      const key = ordered[index]!;
      for (const value of s.values(key)) {
        if (branches >= budget) {
          complete = false;
          return;
        }
        branches++;
        const next = s.clone({ checks: 0, removed: 0, branches: 0 });
        next.narrow(key, [value]);
        if (next.propagate()) visit(next, index + 1);
        if (!complete || covered()) return;
      }
    };
    visit(this, 0);
    if (complete) {
      for (const [key, values] of support) this.narrow(key, values);
      this.propagate();
    }
    return { branches, complete };
  }
  constructor(
    domains: Domains,
    readonly stats: PropagationStats = { checks: 0, removed: 0, branches: 0 },
  ) {
    this.domains = new Map([...domains].map(([key, values]) => [key, new Set(values)]));
  }
  add(constraint: Constraint) {
    if (constraint.compile) constraint.program = constraint.compile(this);
    if (this.onInference) { constraint.program = immutableData(constraint.program); constraint.origin = immutableData(constraint.origin); }
    for (const k of constraint.inputs ?? constraint.reads) this.settlementInputs?.add(k);
    const index = this.constraints.push(constraint) - 1;
    for (const key of constraint.reads) {
      const readers = this.dependencies.get(key) ?? new Set<number>();
      readers.add(index);
      this.dependencies.set(key, readers);
    }
    this.queue.add(index);
  }
  upsert(constraint: Constraint) {
    if (constraint.compile) constraint.program = constraint.compile(this);
    if (this.onInference) { constraint.program = immutableData(constraint.program); constraint.origin = immutableData(constraint.origin); }
    const index = this.constraints.findIndex((c) => c.name === constraint.name);
    if (index < 0) {
      this.add(constraint);
      return;
    }
    for (const key of this.constraints[index]!.reads) this.dependencies.get(key)?.delete(index);
    for (const k of constraint.inputs ?? constraint.reads) this.settlementInputs?.add(k);
    this.constraints[index] = constraint;
    for (const key of constraint.reads) {
      const readers = this.dependencies.get(key) ?? new Set<number>();
      readers.add(index);
      this.dependencies.set(key, readers);
    }
    this.queue.add(index);
  }
  invalidate() {
    this.invalid = true;
  }
  values(key: string) {
    return this.domains.get(key)!;
  }
  narrow(key: string, allowed: Iterable<string>) {
    const keep = new Set(allowed),
      values = this.values(key);
    let changed = false;
    for (const value of values)
      if (!keep.has(value)) {
        values.delete(value);
        this.stats.removed++;
        changed = true;
      }
    if (changed && !this.propagating) this.settlementInputs?.add(key);
    if (changed) for (const reader of this.dependencies.get(key) ?? []) this.queue.add(reader);
    return changed;
  }
  get consistent() {
    return !this.invalid && [...this.domains.values()].every((values) => values.size > 0);
  }
  related(keys: Iterable<string>, includeCauses = false) {
    const result = new Set(keys),
      visited = new Set<number>();
    for (const key of result) {
      if (this.values(key).size <= 1) continue;
      for (const index of this.dependencies.get(key) ?? []) {
        const constraint = this.constraints[index]!;
        if ((!includeCauses && constraint.cause) || visited.has(index)) continue;
        const inputs = constraint.inputs ?? constraint.reads;
        if (!inputs.includes(key)) continue;
        if (!constraint.neighbors) visited.add(index);
        for (const other of constraint.neighbors?.(this, key) ?? inputs)
          if (this.values(other).size > 1) result.add(other);
      }
    }
    return result;
  }
  propagate(all = false, skipCauses = false) {
    if (all) this.constraints.forEach((_, index) => this.queue.add(index));
    this.propagating = true;
    while (this.queue.size && this.consistent) {
      const index = this.queue.values().next().value!;
      this.queue.delete(index);
      if (skipCauses && this.constraints[index]!.cause) continue;
      this.stats.checks++;
      this.execute(index);
    }
    this.propagating = false;
    return this.consistent;
  }
  /** Compile a native, bound restriction before executing it. This is also
   * used for positive disclosures and public lifecycle bindings. */
  apply(name: string, program: ConstraintProgram, origin?: unknown) {
    this.add(programConstraint(name, program, origin));
    const index = this.constraints.length - 1;
    this.queue.delete(index);
    this.execute(index);
  }
  private execute(index: number) {
    const constraint = this.constraints[index]!;
    // A native source join may also constrain quota recipients. reads/inputs
    // are wake-up indexes, not complete proof inputs. Conservatively bind the
    // component's full domain here, including recipients not in those lists.
    const keys = this.onInference && constraint.program?.kind === 'source-support-projection'
      ? [...this.domains.keys()]
      : constraint.reads;
    const input =
      this.onInference && constraint.program
        ? Object.fromEntries(keys.map((k) => [k, [...this.values(k)]]))
        : undefined;
    if (constraint.program && constraint.program.kind !== 'source-support-projection')
      executeConstraint(constraint.program, this);
    else constraint.revise(this);
    if (input && constraint.program)
      this.onInference!({
        name: constraint.name,
        program: immutableData(constraint.program),
        origin: immutableData(constraint.origin),
        inputs: input,
        outputs: Object.fromEntries(keys.map((k) => [k, [...this.values(k)]])),
        consistent: this.consistent,
      });
  }
  // Test a local conjunction against quotas, event/culprit pairs and other
  // ordinary constraints without feeding a speculative cause back into itself.
  probe(selected: ReadonlyMap<string, string>) {
    if ([...selected].some(([k, v]) => !this.values(k).has(v))) return;
    if ([...selected.keys()].every((k) => this.values(k).size === 1)) return this;
    const copy = this.clone({ checks: 0, removed: 0, branches: 0 });
    copy.queue = new Set(this.queue);
    for (const [key, value] of selected) copy.narrow(key, [value]);
    return copy.propagate(false, true) ? copy : undefined;
  }
  clone(stats = this.stats) {
    const copy = new ConstraintStore(this.domains, stats);
    copy.invalid = this.invalid;
    // Source is at a fixed point. A branch wakes only dependencies of its assignment.
    copy.constraints.push(...this.constraints);
    // New observations can add constraints to the source while a search branch is suspended.
    copy.dependencies = new Map(
      [...this.dependencies].map(([key, readers]) => [key, new Set(readers)]),
    );
    return copy;
  }
  /** Independent alternative component. Its stored programs supply its own
   * relations; importing the outer disjunction would recurse into itself. */
  isolated() { return new ConstraintStore(this.domains); }
  addProgram(name: string, program: ConstraintProgram) { this.add(programConstraint(name, program)); }
}

/** Materialize a local native predicate as a bound table. Filtering executes
 * that table, so exported relations have exactly the same semantics as queries. */
export function relation(
  name: string,
  a: string,
  b: string,
  allows: (a: string, b: string) => boolean,
  origin?: unknown,
): Constraint {
  return {
    name,
    reads: [a, b],
    pairAllows: allows,
    origin,
    compile(s) {
      const rows: Record<string, string[]>[] = [];
      const groups = new Map<string, string[]>();
      for (const x of s.values(a)) {
        const values = [...s.values(b)].filter((y) => allows(x, y));
        if (!values.length) continue;
        // Identical right-hand supports can share one rectangular table row.
        // Preserve the existing single-column behavior when both keys alias.
        const signature = JSON.stringify(values);
        const group = a !== b ? groups.get(signature) : undefined;
        if (group) group.push(x);
        else {
          const left = [x];
          rows.push({ [a]: left, [b]: values });
          if (a !== b) groups.set(signature, left);
        }
      }
      return {
        kind: 'table',
        keys: [a, b],
        rows,
      };
    },
    revise() {
      throw Error('Uncompiled relation');
    },
  };
}

export function programConstraint(
  name: string,
  program: ConstraintProgram,
  origin?: unknown,
): Constraint {
  const reads =
    program.kind === 'copy'
      ? [program.key, program.target, ...Object.values(program.choices)]
      : program.kind === 'conditional-cardinality'
        ? [program.key, ...program.keys]
        : program.keys;
  return {
    name,
    reads,
    program,
    origin,
    revise(s) {
      executeConstraint(program, s);
    },
  };
}

/** Matching works on symbolic slots; it never constructs complete scripts. */
export function allocation(
  keys: string[],
  slots: string[],
  identity = (v: string) => v,
  exact = true,
): Constraint {
  const repeated = new Set(slots.filter((v, i) => slots.indexOf(v) !== i));
  return {
    name: 'identity-allocation',
    reads: keys,
    pairAllows: (a, b) => identity(a) !== identity(b) || repeated.has(identity(a)),
    neighbors(store, key) {
      const roles = new Set([...store.values(key)].map(identity));
      return keys.filter((k) => [...store.values(k)].some((v) => roles.has(identity(v))));
    },
    compile(s) {
      return {
        kind: 'allocation',
        keys,
        slots,
        exact,
        faces: Object.fromEntries(
          keys.flatMap((k) => [...s.values(k)].map((v) => [v, identity(v)])),
        ),
      };
    },
    revise() {
      throw Error('Uncompiled allocation');
    },
  };
}
export function atLeastOne(keys: string[], value: string): Constraint {
  return programConstraint('at-least-one-' + value, { kind: 'cardinality', keys, value, min: 1 });
}
export function exactlyOne(keys: string[], value: string): Constraint {
  return programConstraint('exactly-one', { kind: 'cardinality', keys, value, min: 1, max: 1 });
}

/** Suspend at every branch; callers control CPU time and do not need a complete assignment list. */
export function* assignments(
  store: ConstraintStore,
  current?: () => Domains | undefined,
): Generator<Domains | null> {
  if (current) {
    const latest = current();
    if (!latest) return;
    // An iterator may predate newly bound observation expressions. Narrow its
    // existing inputs only; the caller rechecks each yielded setup against the
    // current constraints/history. Adding free auxiliary inputs here would not
    // import their defining relations and would duplicate configuration leaves.
    for (const [key, values] of latest) if (store.domains.has(key)) store.narrow(key, values);
  }
  if (!store.propagate()) return;
  const unsettled = [...store.domains]
    .filter(([, values]) => values.size > 1)
    .sort((a, b) => a[1].size - b[1].size);
  if (!unsettled.length) {
    yield store.domains;
    return;
  }
  const [key, values] = unsettled[0]!;
  for (const value of values) {
    store.stats.branches++;
    yield null;
    const next = store.clone();
    next.narrow(key, [value]);
    yield* assignments(next, current);
  }
}
