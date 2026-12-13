/** Owned immutable JSON rule/proof data. Mutable caller inputs are copied;
 * already-owned subtrees can be shared across executions and snapshots. */
const owned = new WeakSet<object>();
export function isImmutableData(value: object) { return owned.has(value); }
export function immutableData<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (owned.has(value)) return value;
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    throw Error('Rule/proof data must use plain serializable records');
  const copy = Array.isArray(value) ? value.map(immutableData) :
    Object.fromEntries(Object.entries(value).map(([key, child]) => [key, immutableData(child)]));
  Object.freeze(copy); owned.add(copy);
  return copy as T;
}
