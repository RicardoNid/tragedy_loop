import type { CandidateLiteral } from '../../../contracts/src/candidate-relations.js';
import type {
  Solver4Conclusion,
  Solver4Dependency,
  Solver4Proposition,
  Solver4Support,
} from '../../../contracts/src/solver4.js';
import { canonical } from '../runtime/model.js';
import { immutableData } from '../runtime/immutable-data.js';
import { StructuralKey } from '../runtime/structural-key.js';

type Proof = Omit<Solver4Support, 'id' | 'conclusion' | 'valid'>;

/** A grounded AND/OR graph. Evidence changes only revisit their reverse closure.
 * Supports are kept even when they add no new unary exclusion. */
export class ConclusionStore {
  private nodes = new Map<string, Solver4Conclusion>();
  private proofs = new Map<string, Solver4Support>();
  private nodeIds = new Map<string, string>();
  private proofIds = new Map<string, string>();
  private values = new Map<string, string>();
  private readers = new Map<string, Set<string>>();
  private nodeSnapshots = new WeakMap<Solver4Conclusion, Solver4Conclusion>();
  private proofSnapshots = new WeakMap<Solver4Support, Solver4Support>();
  private identities = new StructuralKey();
  // Dependency versions affect validity, but the reverse index is addressed
  // only by kind/id. Cache that exact encoding within this graph's lifetime.
  private dependencyKeys = new Map<Solver4Dependency['kind'], Map<string, string>>();
  private key(d: Solver4Dependency): string {
    let ids = this.dependencyKeys.get(d.kind);
    if (!ids) this.dependencyKeys.set(d.kind, ids = new Map());
    let encoded = ids.get(d.id);
    if (encoded === undefined) {
      encoded = JSON.stringify([d.kind, d.id]);
      ids.set(d.id, encoded);
    }
    return encoded;
  }

  define(proposition: Solver4Proposition, when: CandidateLiteral[] = []) {
    proposition = immutableData(proposition);
    when = immutableData(when);
    const identity = JSON.stringify([this.identities.key(proposition), when.map(l => this.identities.key(l)).sort((a, b) => a - b)]);
    let id = this.nodeIds.get(identity);
    if (id) return id;
    id = `conclusion:${this.nodes.size + 1}`;
    this.nodeIds.set(identity, id);
    this.nodes.set(id, {
      id,
      proposition: immutableData(proposition),
      when: immutableData(when),
      supports: [],
      active: false,
    });
    return id;
  }
  add(proposition: Solver4Proposition, proof: Proof, when: CandidateLiteral[] = []) {
    const id = this.define(proposition, when);
    this.support(id, proof);
    return id;
  }
  support(conclusion: string, input: Proof) {
    const node = this.nodes.get(conclusion);
    if (!node) throw Error('Unknown conclusion');
    if (!input.dependencies.length) throw Error('A proof requires evidence');
    const dependencies = [
      ...new Map(input.dependencies.map((d) => [canonical(d), d])),
    ].sort(([a], [b]) => a.localeCompare(b)).map(([, dependency]) => dependency);
    for (const d of dependencies) {
      if (d.kind !== 'conclusion') {
        if (d.version === undefined) throw Error('Unversioned evidence');
      } else {
        const parent = this.nodes.get(d.id);
        if (!parent) throw Error('Unknown upstream conclusion');
        if (parent.when.some((g) => !node.when.some((h) => canonical(g) === canonical(h))))
          throw Error('Conditional proof cannot escape its branch');
      }
    }
    const proof = immutableData({ ...input, dependencies });
    const identity = `${conclusion}:${this.identities.key(proof)}`;
    const prior = this.proofIds.get(identity);
    if (prior) return prior;
    const id = `support:${this.proofs.size + 1}`;
    this.proofIds.set(identity, id);
    const stored = { ...immutableData(proof), id, conclusion, valid: dependencies.every(d => this.holds(d)) };
    this.proofs.set(id, stored);
    node.supports.push(id);
    for (const d of dependencies) {
      const ids = this.readers.get(this.key(d)) ?? new Set<string>();
      ids.add(id);
      this.readers.set(this.key(d), ids);
    }
    // Adding an OR support cannot invalidate an already grounded conclusion.
    // Only a newly satisfied inactive node can change downstream activity.
    if (!node.active && stored.valid) this.activate([conclusion]);
    return id;
  }
  set(d: Solver4Dependency, version = d.version) {
    this.setMany([{ ...d, version }]);
  }
  /** Invalidate coverage, roster and assumptions atomically before recomputing. */
  setMany(dependencies: Solver4Dependency[]) {
    const readers = new Set<string>();
    for (const d of dependencies) {
      if (d.kind === 'conclusion') throw Error('Conclusions require supports');
      const k = this.key(d);
      if (this.values.get(k) === d.version) continue;
      if (d.version === undefined) this.values.delete(k);
      else this.values.set(k, d.version);
      for (const id of this.readers.get(k) ?? []) readers.add(id);
    }
    if (!readers.size) return;
    // Read validity only after the whole external update. If no grounded
    // support was lost, this change cannot retract any conclusion or cycle.
    const updates = [...readers].map(id => {
      const proof = this.proofs.get(id)!;
      return { proof, valid: proof.dependencies.every(d => this.holds(d)) };
    });
    if (updates.some(({ proof, valid }) => proof.valid && !valid)) {
      this.ground(new Set(updates.map(({ proof }) => proof.conclusion)));
      return;
    }
    const roots = new Set<string>();
    for (const { proof, valid } of updates) {
      proof.valid = valid;
      if (valid && !this.nodes.get(proof.conclusion)!.active) roots.add(proof.conclusion);
    }
    this.activate(roots);
  }
  private holds(d: Solver4Dependency) {
    return d.kind === 'conclusion'
      ? this.nodes.get(d.id)?.active === true
      : d.version !== undefined && this.values.get(this.key(d)) === d.version;
  }
  /** Every root has an already valid support. Only false-to-true transitions
   * propagate here; evidence loss still uses the grounded recomputation below.
   * Update support validity even when its conclusion has another active proof. */
  private activate(roots: Iterable<string>) {
    const queue = new Set(roots);
    for (const id of queue) {
      const node = this.nodes.get(id)!;
      if (node.active) continue;
      node.active = true;
      for (const support of this.readers.get(this.key({ kind: 'conclusion', id })) ?? []) {
        const proof = this.proofs.get(support)!;
        proof.valid = proof.dependencies.every(d => this.holds(d));
        if (proof.valid && !this.nodes.get(proof.conclusion)!.active) queue.add(proof.conclusion);
      }
    }
  }
  private ground(affected: Set<string>) {
    for (const id of affected)
      for (const child of this.readers.get(this.key({ kind: 'conclusion', id })) ?? [])
        affected.add(this.proofs.get(child)!.conclusion);
    // Start from no roots in the affected component: cycles cannot self-support.
    for (const id of affected) this.nodes.get(id)!.active = false;
    let grew = true;
    while (grew) {
      grew = false;
      for (const id of affected) {
        const node = this.nodes.get(id)!;
        if (
          !node.active &&
          node.supports.some((s) => this.proofs.get(s)!.dependencies.every((d) => this.holds(d)))
        ) {
          node.active = true;
          grew = true;
        }
      }
    }
    for (const id of affected)
      for (const s of this.nodes.get(id)!.supports) {
        const proof = this.proofs.get(s)!;
        proof.valid = proof.dependencies.every((d) => this.holds(d));
      }
  }
  active(id: string) {
    return this.nodes.get(id)?.active === true;
  }
  snapshot() {
    // Proof payloads are immutable; copy only changing node/validity metadata.
    // This retains every historical support without recloning every rule tree.
    return immutableData({
      conclusions: [...this.nodes.values()].map(node => {
        let snapshot = this.nodeSnapshots.get(node);
        if (!snapshot || snapshot.active !== node.active || snapshot.supports.length !== node.supports.length) {
          snapshot = immutableData(node);
          this.nodeSnapshots.set(node, snapshot);
        }
        return snapshot;
      }),
      supports: [...this.proofs.values()].map(proof => {
        let snapshot = this.proofSnapshots.get(proof);
        if (!snapshot || snapshot.valid !== proof.valid) {
          snapshot = immutableData(proof);
          this.proofSnapshots.set(proof, snapshot);
        }
        return snapshot;
      }),
    });
  }
}
