import { ConstraintStore, programConstraint } from '../runtime/knowledge-constraints.js';
import type { ConstraintProgram } from '../runtime/knowledge-program.js';
import { immutableData } from '../runtime/immutable-data.js';

/** A bounded refutation over the existing compiled constraints. Omitted native
 * predicates are a relaxation: they may prevent a witness, never a refutation.
 * A witness here concerns bound constraints, not a complete game history. */
export class JointSearch {
  readonly basis: { domains: Record<string, string[]>; factors: { name: string; program: ConstraintProgram }[]; omitted: string[] };
  private pending: { choices: [string, string][] }[] = [{ choices: [] }];
  private visited = 0;
  private outcome: 'excluded' | 'bound-witness' | 'unknown' = 'unknown';
  private finished = false;
  private witness?: Record<string, string>;
  private reason?: 'work-limit' | 'search-limit' | 'unverified-factors';
  private leaf?: { store: ConstraintStore; factors: Extract<ConstraintProgram, { kind: 'alternatives' }>[];
    factor: number; branch: number; child?: JointSearch };
  constructor(source: ConstraintStore, private readonly depth = 0) {
    this.basis = immutableData({
      domains: Object.fromEntries([...source.domains].map(([k, v]) => [k, [...v]])),
      factors: source.constraints.flatMap(c => c.program && c.program.kind !== 'source-support-projection'
        ? [{ name: c.name, program: c.program }] : []),
      omitted: source.constraints.filter(c => !c.program || c.program.kind === 'source-support-projection').map(c => c.name),
    });
    // Re-evaluate the bound factors even if the source has an opaque invalid
    // flag. An unexplained flag is not a replayable refutation certificate.
  }
  advance(workLimit: number, timeLimitMs = 50) {
    if (!Number.isSafeInteger(workLimit) || workLimit < 0) throw Error('Invalid joint work limit');
    if (!Number.isFinite(timeLimitMs) || timeLimitMs < 0) throw Error('Invalid joint time limit');
    const deadline = performance.now() + timeLimitMs;
    let work = 0;
    // Cooperative time slice: a native propagation is atomic; checkpoints are
    // between nodes. Expiry retains the frontier and is never a refutation.
    while (!this.finished && (this.pending.length || this.leaf) && work < workLimit && performance.now() < deadline) {
      // Hard per-query storage/work limits remain unknown, never unsatisfiable.
      if (this.visited >= 4096 || this.pending.length > 4096) {
        this.reason = 'search-limit'; this.finished = true; this.pending = []; this.leaf = undefined; break;
      }
      if (this.leaf) {
        const leaf = this.leaf, factor = leaf.factors[leaf.factor];
        if (!factor) {
          this.outcome = this.basis.omitted.length ? 'unknown' : 'bound-witness';
          if (this.outcome === 'bound-witness') this.witness = Object.fromEntries([...leaf.store.domains].map(([k, v]) => [k, [...v][0]!]));
          else this.reason = 'unverified-factors';
          this.finished = true; this.pending = []; this.leaf = undefined; break;
        }
        const branch = factor.branches[leaf.branch];
        if (!branch) { this.leaf = undefined; continue; } // this outer assignment has no joint support
        if (this.depth >= 8) {
          this.reason = 'search-limit'; this.finished = true; this.pending = []; this.leaf = undefined; break;
        }
        if (!leaf.child) {
          const child = leaf.store.isolated();
          for (const [key, values] of Object.entries(branch.domains)) {
            if (child.domains.has(key)) child.narrow(key, values);
            else child.domains.set(key, new Set(values));
          }
          for (const [index, program] of branch.programs.entries()) child.add(programConstraint('alternative:' + index, program));
          leaf.child = new JointSearch(child, this.depth + 1);
        }
        const result = leaf.child.advance(Math.min(workLimit - work, 4096 - this.visited), Math.max(0, deadline - performance.now()));
        work += result.work; this.visited += result.work;
        if (!result.complete) break;
        if (result.status === 'excluded') { leaf.branch++; leaf.child = undefined; }
        else if (result.status === 'bound-witness') { leaf.factor++; leaf.branch = 0; leaf.child = undefined; }
        else {
          this.reason = result.reason === 'search-limit' ? 'search-limit' : 'unverified-factors';
          this.finished = true; this.pending = []; this.leaf = undefined;
        }
        continue;
      }
      const { choices } = this.pending.pop()!;
      const s = new ConstraintStore(new Map(Object.entries(this.basis.domains).map(([k, v]) => [k, new Set(v)])));
      for (const f of this.basis.factors) s.add(programConstraint(f.name, f.program));
      for (const [key, value] of choices) s.narrow(key, [value]);
      work++; this.visited++;
      if (!s.propagate()) continue;
      const next = [...s.domains].filter(([, v]) => v.size > 1).sort((a, b) => a[1].size - b[1].size)[0];
      if (!next) {
        // Private branch variables need their own bounded conjunction check.
        // Each alternative's private scope is exactly the existing program's.
        this.leaf = { store: s, factors: this.basis.factors.flatMap(f => f.program.kind === 'alternatives' ? [f.program] : []), factor: 0, branch: 0 };
        continue;
      }
      if (choices.length >= 64 || this.pending.length + next[1].size > 4096) {
        this.reason = 'search-limit'; this.finished = true; this.pending = []; break;
      }
      for (const value of [...next[1]].reverse()) this.pending.push({ choices: [...choices, [next[0], value]] });
    }
    if (!this.finished && !this.pending.length && !this.leaf) { this.finished = true; this.outcome = 'excluded'; }
    return { status: this.outcome, complete: this.finished, work, visited: this.visited,
      pending: this.pending.length + (this.leaf ? 1 : 0), reason: this.finished ? this.reason : performance.now() >= deadline ? 'time-limit' as const : 'work-limit' as const,
      witness: this.witness && { ...this.witness } };
  }
}

/** Replay uses only serialized bound constraints, never live closure state. */
export function replayJoint(basis: JointSearch['basis'], work = 4096) {
  const s = new ConstraintStore(new Map(Object.entries(basis.domains).map(([k, v]) => [k, new Set(v)])));
  for (const f of basis.factors) s.add(programConstraint(f.name, f.program));
  for (const name of basis.omitted) s.add({ name, reads: [], revise() {} });
  return new JointSearch(s).advance(work, 1000);
}

/** Root and failed-literal checks share one finite pass. Search snapshots are
 * detached; only completed refutations are committed to the live store. */
export class JointRefiner {
  private tasks: (undefined | [string, string])[];
  private offset = 0;
  private search?: JointSearch;
  private supported = new Set<string>();
  private unknown = 0;
  private work = 0;
  private exclusions = 0;
  constructor(private readonly store: ConstraintStore) {
    this.tasks = [undefined, ...[...store.domains].flatMap(([k, v]) => v.size > 1 ? [...v].map(value => [k, value] as [string, string]) : [])];
  }
  advance(limit: number, timeLimitMs = 50) {
    const deadline = performance.now() + timeLimitMs;
    let used = 0;
    while (this.offset < this.tasks.length && this.store.consistent && used < limit && performance.now() < deadline) {
      if (this.work >= 4096) {
        this.unknown += this.tasks.length - this.offset;
        this.offset = this.tasks.length; this.search = undefined; break;
      }
      const task = this.tasks[this.offset];
      if (task && (!this.store.values(task[0]).has(task[1]) || this.supported.has(JSON.stringify(task)))) {
        this.offset++; continue;
      }
      if (!this.search) {
        const probe = this.store.clone({ checks: 0, removed: 0, branches: 0 });
        if (task) probe.narrow(task[0], [task[1]]);
        this.search = new JointSearch(probe);
      }
      const result = this.search.advance(Math.min(limit - used, 4096 - this.work), Math.max(0, deadline - performance.now()));
      used += result.work; this.work += result.work;
      if (!result.complete) break;
      if (result.status === 'excluded') {
        const keys = [...this.store.domains.keys()];
        const program: ConstraintProgram = { kind: 'table', keys, rows: task
          ? [{ [task[0]]: [...this.store.values(task[0])].filter(v => v !== task[1]) }] : [] };
        this.store.apply(`joint-refutation:${this.store.constraints.length}`, program, {
          kind: 'joint-refutation', algorithm: 'bounded-dfs-v1',
          assumption: task, basis: this.search.basis, result,
        });
        this.store.propagate();
        this.exclusions++;
      } else if (result.witness) {
        for (const pair of Object.entries(result.witness)) this.supported.add(JSON.stringify(pair));
      } else this.unknown++;
      this.search = undefined;
      this.offset++;
    }
    if (!this.store.consistent) { this.offset = this.tasks.length; this.search = undefined; }
    return { used, ...this.snapshot() };
  }
  snapshot() {
    return { pending: this.tasks.length - this.offset, unknown: this.unknown,
      work: this.work, exclusions: this.exclusions };
  }
}
