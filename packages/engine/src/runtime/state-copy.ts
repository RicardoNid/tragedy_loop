/** Optional value adapters let an interpreter retain unresolved values while copying.
 * Ordinary runtime objects still use structuredClone without an adapter walk. */
/** A native calculation may certify F_D(F_D(value)) = F_D(value). Parameters
 * must contain every dependency except the one feedback value. These readers
 * inspect retained structure only; they never evaluate unknown values. */
export interface IdempotentValue<S, T> {
  feedback(state: S): T;
  parameters(state: S): unknown;
}
export interface StateValueAdapter {
  copy(): unknown;
  sameStorage?(other: unknown): boolean;
  derive?(state: unknown, property: PropertyKey, evaluate: (state: unknown) => unknown, key:string, stableDefinition?:boolean,
    idempotent?: IdempotentValue<unknown, unknown>, deferUnknownOnly?: boolean): void;
  deferred?(state: unknown, evaluate: (state: unknown) => unknown, key?: string): unknown;
  project?(state: unknown, label: string, evaluate: (state: unknown) => unknown): unknown;
  resolve?(): unknown;
  filterKeys?(keep:(key:string)=>boolean):unknown;
  compare?(property:PropertyKey, operator:'le'|'eq', value:number):boolean;
  some?(state:unknown,checks:readonly {key:string;evaluate:(state:unknown)=>boolean}[]):boolean;
  counterAmount?(spec:{target:string;counter:string;before:number;unitParameter:boolean;independent:boolean;state:unknown},evaluate:()=>number):number;
}
const adapters = new WeakMap<object, StateValueAdapter>();

/** A positive result proves equal retained values without interpreting them.
 * A negative result only means the ordinary native comparison is still needed. */
export function sameStateStorage(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const adapted = adapters.get(left);
  if (adapted?.sameStorage) return adapted.sameStorage(right);
  if (adapted || adapters.has(right)) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) &&
    sameStateStorage(Reflect.get(left, key), Reflect.get(right, key)));
}

/** A native key-only record transformation does not need to inspect retained values. */
export function filterStateKeys<T>(record:Record<string,T>,keep:(key:string)=>boolean):Record<string,T>{
  const adapter=adapters.get(record);
  return adapter?.filterKeys?adapter.filterKeys(keep) as Record<string,T>:
    Object.fromEntries(Object.keys(record).filter(keep).map(key=>[key,record[key]!]));
}

/** Select stored native inputs without forcing adapted hidden field values. */
export function pickStateFields<T extends object,K extends Extract<keyof T,string>>(record:T,keys:readonly K[]):Pick<T,K>{
  const selected=new Set<string>(keys);
  return filterStateKeys(record as Record<string,unknown>,key=>selected.has(key)) as Pick<T,K>;
}

export function registerStateValue(value: object, adapter: StateValueAdapter): void {
  adapters.set(value, adapter);
}

export function copyStateValue<T>(input: T): T {
  if (input && typeof input === 'object') {
    const adapter = adapters.get(input);
    if (adapter) return adapter.copy() as T;
  }
  try {
    // structuredClone accepts custom instances, but discards their adapter and
    // prototype. Detect nested adapters before cloning succeeds destructively.
    const visited = new Set<object>();
    const adapted = (value: unknown): boolean => {
      if (!value || typeof value !== 'object' || visited.has(value)) return false;
      if (adapters.has(value)) return true;
      visited.add(value);
      if (value instanceof Map) return [...value].some(([key, item]) => adapted(key) || adapted(item));
      if (value instanceof Set) return [...value].some(adapted);
      return Object.values(value).some(adapted);
    };
    if (adapted(input)) throw new TypeError('Nested native value adapter requires an adapter-aware copy');
    return structuredClone(input);
  } catch (error) {
    // A native working copy may contain adapted nested objects after spreading its root.
    // Never turn a genuinely unsupported value into an apparently successful clone.
    let adapted = false;
    const seen = new Map<object, unknown>();
    const copy = (value: unknown): unknown => {
      if (!value || typeof value !== 'object') {
        if (typeof value === 'function' || typeof value === 'symbol') throw error;
        return value;
      }
      if (seen.has(value)) return seen.get(value);
      const adapter = adapters.get(value);
      if (adapter) {
        adapted = true;
        const result = adapter.copy();
        seen.set(value, result);
        return result;
      }
      if (value instanceof Date) return new Date(value.getTime());
      if (value instanceof Map) {
        const result = new Map(); seen.set(value, result);
        for (const [key, item] of value) result.set(copy(key), copy(item));
        return result;
      }
      if (value instanceof Set) {
        const result = new Set(); seen.set(value, result);
        for (const item of value) result.add(copy(item));
        return result;
      }
      if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw error;
      const result: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
      seen.set(value, result);
      for (const key of Object.keys(value))
        Object.defineProperty(result, key, { enumerable: true, writable: true, configurable: true,
          value: copy((value as Record<string, unknown>)[key]) });
      return result;
    };
    const result = copy(input);
    if (!adapted) throw error;
    return result as T;
  }
}

/** The same native derivation is either evaluated now or retained by a value adapter. */
export function assignDerivedValue<S, T extends object, K extends keyof T>(
  state: S, target: T, property: K, evaluate: (state: S) => T[K], key?:string,
  idempotent?: IdempotentValue<S, T[K]>,
): void {
  const adapter = adapters.get(target);
  if (adapter?.derive) adapter.derive(state, property, evaluate as (state: unknown) => unknown,key??String(property),key!==undefined,
    idempotent as IdempotentValue<unknown, unknown> | undefined);
  else target[property] = evaluate(state);
}

/** Preserve ordinary branch-local bookkeeping when its inputs are known.
 * An adapter may retain the same pure formula if a historical input is unknown;
 * this does not supply a value or establish that missing history. */
export function assignKnownOrDerivedValue<S, T extends object, K extends keyof T>(
  state: S, target: T, property: K, evaluate: (state: S) => T[K], key: string,
): void {
  const adapter = adapters.get(target);
  if (adapter?.derive) adapter.derive(state, property, evaluate as (state: unknown) => unknown, key, true, undefined, true);
  else target[property] = evaluate(state);
}

export function derivedStateValue<S, T>(state: S, anchor: object, evaluate: (state: S) => T, key?: string): T {
  const adapter = adapters.get(anchor);
  return adapter?.deferred ? adapter.deferred(state, evaluate as (state: unknown) => unknown, key) as T : evaluate(state);
}

/** Native callers may ask only for the projection they actually use. */
export function projectStateValue<S extends object, T>(state: S, label: string, evaluate: (state: S) => T): T {
  const adapter = adapters.get(state);
  return adapter?.project ? adapter.project(state, label, evaluate as (state: unknown) => unknown) as T : evaluate(state);
}
export function projectRelatedState<S,T>(anchor:object,state:S,label:string,evaluate:(state:S)=>T):T {
  const adapter=adapters.get(anchor);
  return adapter?.project ? adapter.project(state,label,evaluate as (state:unknown)=>unknown) as T : evaluate(state);
}

export function readStateValue<T>(value:T):T {
  const adapter=value&&typeof value==='object'?adapters.get(value):undefined;
  return adapter?.resolve ? adapter.resolve() as T : value;
}
export function compareStateProperty<T extends object>(target:T, property:keyof T,operator:'le'|'eq',value:number):boolean {
  const adapter=adapters.get(target);
  if(adapter?.compare)return adapter.compare(property,operator,value);
  return operator==='le'?Number(target[property])<=value:Number(target[property])===value;
}

/** A disjunction of native predicates need not choose which hidden witness made it true. */
export function someStateChecks<S extends object>(state:S,checks:readonly {key:string;evaluate:(state:S)=>boolean}[]):boolean {
  const adapter=adapters.get(state);
  return adapter?.some?adapter.some(state,checks as readonly {key:string;evaluate:(state:unknown)=>boolean}[]):
    checks.some(check=>check.evaluate(state));
}

/** Numeric observations may bind an otherwise unbounded native setup parameter. */
export function counterAmountValue(state:object,spec:Parameters<NonNullable<StateValueAdapter['counterAmount']>>[0],evaluate:()=>number):number {
  return adapters.get(state)?.counterAmount?.(spec,evaluate)??evaluate();
}
