import { isImmutableData } from './immutable-data.js';

/** Exact, process-local interning for canonical JSON equality. Child IDs are
 * collision-free table entries, not probabilistic hashes. Large shared proof
 * trees therefore need not be expanded into a large string on every use.
 * Mutable objects are traversed again; only owned immutable data are cached. */
export class StructuralKey {
  private values = new Map<string, number>();
  private immutable = new WeakMap<object, number>();
  private primitives = new Map<unknown, number>();
  key(value: unknown): number {
    if (value !== null && typeof value === 'object') {
      const cacheable = isImmutableData(value), cached = cacheable && this.immutable.get(value);
      if (cached !== false && cached !== undefined) return cached;
      const signature = Array.isArray(value)
        ? 'a:' + value.map(child => this.key(child)).join(',')
        : 'o:' + Object.entries(value).filter(([, child]) => child !== undefined)
          .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
          .map(([name, child]) => `${this.key(name)}:${this.key(child)}`).join(',');
      const id = this.intern(signature);
      if (cacheable) this.immutable.set(value, id);
      return id;
    }
    // Evidence versions can be large strings repeated by thousands of proofs.
    // Primitive values cannot mutate, so their exact encoding is reusable too.
    const cached = this.primitives.get(value);
    if (cached !== undefined) return cached;
    const id = this.intern('p:' + (JSON.stringify(value) ?? 'null'));
    this.primitives.set(value, id);
    return id;
  }
  private intern(signature: string): number {
    const known = this.values.get(signature);
    if (known !== undefined) return known;
    const id = this.values.size + 1;
    this.values.set(signature, id);
    return id;
  }
}
