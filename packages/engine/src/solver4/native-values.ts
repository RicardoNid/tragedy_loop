import { canonical } from '../runtime/model.js';
import { ConstraintStore, programConstraint } from '../runtime/knowledge-constraints.js';
import { registerStateValue, type StateValueAdapter } from '../runtime/state-copy.js';

type Expression = { readonly expression: number; readonly label: string; evaluate: () => unknown };
type Storage = Record<string, unknown>;
type ObjectAdapter = StateValueAdapter & {
  owner: NativeValues;
  proxy: Storage;
  data: Storage;
};
const raw = new WeakMap<object, Storage>();
const expressions = new WeakSet<object>();
const boxes = new WeakMap<object, Expression>();
const encode = (value: unknown) => canonical(value === undefined ? { undefined: true } : { value });
const decode = (value: string) => (JSON.parse(value) as { value?: unknown }).value;
export class NativeDemand extends Error {
  constructor(readonly key: string) {
    super(key);
  }
}
export class NativeWorkLimit extends Error {
  constructor() {
    super('Native relation work limit');
  }
}

/** Values retained by the forward interpreter, not complete script instances.
 * A native projection becomes a local relation. Branching selects its result;
 * identities which produce the same result remain in the same domain. Copying
 * and native derivation preserve formulas without reading hidden fields. */
export class NativeValues {
  private active?: {
    store: ConstraintStore;
    selected: Map<string, string>;
    budget: { remaining: number };
  };
  private interned = new Map<string, Expression>();
  private serial = 0;
  run<T>(store: ConstraintStore, budget: { remaining: number }, evaluate: () => T): T {
    const prior = this.active;
    this.active = { store, budget, selected: new Map() };
    try {
      return evaluate();
    } finally {
      this.active = prior;
    }
  }
  private context() {
    if (!this.active) throw Error('Native symbolic value read outside interpreter');
    return this.active;
  }
  private read(key: string) {
    const { store, selected } = this.context();
    const chosen = selected.get(key);
    if (chosen !== undefined) return chosen;
    const domain = store.values(key);
    if (!domain?.size) throw Error('Empty native input: ' + key);
    if (domain.size === 1) return [...domain][0]!;
    throw new NativeDemand(key);
  }
  private expression(label: string, input: unknown, evaluate: () => unknown): Expression {
    const signature = canonical([label, this.retained(input)]);
    let e = this.interned.get(signature);
    if (!e) {
      e = { expression: ++this.serial, label, evaluate };
      this.interned.set(signature, e);
      expressions.add(e);
    }
    return e;
  }
  variable(key: string, map: (value: string) => unknown = (v) => v): unknown {
    return this.expression('input:' + key, String(map), () => map(this.read(key)));
  }
  /** Structural snapshot of retained formulas, without invoking native getters. */
  retained(input: unknown): unknown {
    if (!input || typeof input !== 'object') return input;
    if (expressions.has(input)) return { nativeExpression: (input as Expression).expression };
    if (boxes.has(input)) return { nativeBox: boxes.get(input)!.expression };
    const contents = raw.get(input) ?? input;
    if (Array.isArray(contents)) return contents.map((v) => this.retained(v));
    return Object.fromEntries(Object.entries(contents).map(([key, v]) => [key, this.retained(v)]));
  }
  copy<T>(input: T): T {
    if (!input || typeof input !== 'object' || expressions.has(input)) return input;
    if (boxes.has(input)) return this.box(boxes.get(input)!) as T;
    const contents = raw.get(input) ?? input;
    if (Array.isArray(contents)) return contents.map((v) => this.copy(v)) as T;
    return this.wrap(
      Object.fromEntries(Object.entries(contents).map(([k, v]) => [k, this.copy(v)])),
    ) as T;
  }
  object<T extends object>(input: T): T {
    if (raw.has(input)) return input;
    return this.copy(input);
  }
  // These callbacks depend on this interpreter, not on an individual wrapper.
  // Keep their captured input snapshots local to each invocation.
  private readonly projectValue: NonNullable<StateValueAdapter['project']> = (state, label, evaluate) => {
    const captured = this.copy(state);
    return this.resolve(this.expression(label, captured, () => evaluate(captured)));
  };
  private readonly deferredValue: NonNullable<StateValueAdapter['deferred']> = (state, evaluate, label) => {
    const captured = this.copy(state);
    return this.box(
      this.expression(label ?? 'native-deferred', captured, () => evaluate(captured)),
    );
  };
  private readonly someValues: NonNullable<StateValueAdapter['some']> = (state, checks) => {
    const captured = this.copy(state);
    let key: string | undefined;
    for (const check of checks) {
      const next = this.materialize(
        this.expression(check.key, captured, () => check.evaluate(captured)),
      );
      if (!key) {
        key = next;
        continue;
      }
      const left = key,
        right = next;
      key = this.materialize(
        this.expression(
          'native-or',
          [left, right],
          () => Boolean(decode(this.read(left))) || Boolean(decode(this.read(right))),
        ),
      );
    }
    return key ? Boolean(decode(this.read(key))) : false;
  };
  private readonly counterAmountValue: NonNullable<StateValueAdapter['counterAmount']> = (_spec, evaluate) => evaluate();
  // Every state copy keeps its own storage, but the proxy operations only need
  // the owning interpreter and that storage. Share the operations across copies
  // instead of allocating six closures for every nested state object.
  private readonly objectHandler: ProxyHandler<Storage> = {
    ownKeys: (target) => Reflect.ownKeys(raw.get(target)!),
    getOwnPropertyDescriptor: (target, key) =>
      typeof key === 'string' && Object.hasOwn(raw.get(target)!, key)
        ? { enumerable: true, configurable: true, writable: true }
        : undefined,
    get: (target, key) => {
      if (typeof key !== 'string') return Reflect.get(target, key);
      const item = raw.get(target)![key];
      return item && typeof item === 'object' && expressions.has(item)
        ? this.resolve(item as Expression)
        : item;
    },
    set: (target, key, item) => {
      if (typeof key !== 'string') return false;
      raw.get(target)![key] = this.copy(item);
      return true;
    },
    deleteProperty: (target, key) => typeof key === 'string' && delete raw.get(target)![key],
    has: (target, key) => Object.hasOwn(raw.get(target)!, key),
  };
  // Adapter methods also depend only on their receiver's storage and owner.
  // Each copy stores two references; its interpreter supplies the shared methods.
  private readonly objectAdapter: Omit<ObjectAdapter, 'proxy' | 'data'> = {
    owner: this,
    copy(this: ObjectAdapter) { return this.owner.copy(this.proxy); },
    derive(this: ObjectAdapter, state: unknown, property: PropertyKey,
      evaluate: (state: unknown) => unknown, key: string) {
      const captured = this.owner.copy(state);
      this.data[String(property)] = this.owner.expression(key, captured, () => evaluate(captured));
    },
    sameStorage(this: ObjectAdapter, other: unknown) {
      return canonical(this.owner.retained(this.proxy)) === canonical(this.owner.retained(other));
    },
    filterKeys(this: ObjectAdapter, keep: (key: string) => boolean) {
      return this.owner.object(Object.fromEntries(Object.keys(this.data)
        .filter(keep).map(k => [k, this.data[k]])));
    },
    project: this.projectValue,
    deferred: this.deferredValue,
    some: this.someValues,
    counterAmount: this.counterAmountValue,
  };
  private wrap<T extends object>(input: T): T {
    const data: Storage = {};
    for (const [key, value] of Object.entries(input)) data[key] = value;
    const target: Storage = {};
    raw.set(target, data);
    const proxy = new Proxy(target, this.objectHandler);
    raw.set(proxy, data);
    const adapter: ObjectAdapter = Object.assign(Object.create(this.objectAdapter), { proxy, data });
    registerStateValue(proxy, adapter);
    return proxy as T;
  }
  private box(expression: Expression): unknown {
    const proxy = new Proxy(
      {},
      {
        get: (_, key) =>
          key === Symbol.toPrimitive
            ? () => this.resolve(expression)
            : Reflect.get(Object(this.resolve(expression)), key),
        ownKeys: () => Reflect.ownKeys(Object(this.resolve(expression))),
        getOwnPropertyDescriptor: (_, key) =>
          Object.hasOwn(Object(this.resolve(expression)), key)
            ? { enumerable: true, configurable: true }
            : undefined,
      },
    );
    registerStateValue(proxy, {
      copy: () => this.box(expression),
      resolve: () => this.resolve(expression),
    });
    boxes.set(proxy, expression);
    // Preserve the expression when this box is captured by another formula.
    raw.set(proxy, { '$native-box': expression });
    return proxy;
  }
  private resolve(expression: Expression): unknown {
    return decode(this.read(this.materialize(expression)));
  }
  private materialize(expression: Expression): string {
    const ctx = this.context(),
      key = '@native:' + expression.expression;
    if (ctx.store.domains.has(key)) return key;
    const saved = ctx.selected;
    ctx.selected = new Map();
    const rows: Record<string, string[]>[] = [];
    const outputs = new Set<string>();
    const inputs = new Set<string>();
    const visit = () => {
      if (--ctx.budget.remaining < 0) throw new NativeWorkLimit();
      try {
        const result = encode(expression.evaluate());
        outputs.add(result);
        rows.push({
          ...Object.fromEntries([...ctx.selected].map(([k, v]) => [k, [v]])),
          [key]: [result],
        });
      } catch (error) {
        if (!(error instanceof NativeDemand)) throw error;
        if (ctx.selected.has(error.key)) throw Error('Recursive native demand');
        inputs.add(error.key);
        for (const v of ctx.store.values(error.key)) {
          ctx.selected.set(error.key, v);
          visit();
        }
        ctx.selected.delete(error.key);
      }
    };
    try {
      visit();
    } finally {
      ctx.selected = saved;
    }
    ctx.store.domains.set(key, outputs);
    ctx.store.add(
      programConstraint(
        key,
        { kind: 'table', keys: [...inputs, key], rows },
        { kind: 'native-value-projection', label: expression.label, inputs: [...inputs] },
      ),
    );
    return key;
  }
}
