import type { PlayerView } from '../../../contracts/src/game.js';
import { currentIdentity, identities, test, value } from './expressions.js';
import { shownIdentity, type Profile } from './knowledge-domain.js';
import { programConstraint } from './knowledge-constraints.js';
import { publicCondition, publicValue, type PublicContext } from './knowledge-conditions.js';
import {
  BOARDS,
  canonical,
  type Condition,
  type ChoiceSpec,
  type EngineState,
  type Selector,
  type Value,
} from './model.js';
import type { EffectSource } from './knowledge-effects.js';
import { immutableData } from './immutable-data.js';

type Scalar = string | number | boolean | null;
export function configuredIdentityKey(
  pack: PublicContext['pack'],
  opening: PlayerView,
  id: string,
) {
  const original = (opening.roster ?? opening.characters).find(
    (c) =>
      c.id + (pack.characters[c.character]?.construction?.replacement?.idSuffix ?? '\0') === id,
  );
  return 'identity:' + (original?.id ?? id);
}
export function effectiveIdentity(
  pack: PublicContext['pack'],
  p: Profile,
  actor: PlayerView['characters'][number],
  slot: string,
  ex = 0,
  flags: Record<string, boolean> = {},
) {
  const initialIdentity = shownIdentity(slot);
  return currentIdentity(
    {
      setup: { module: pack.module, y: p.y, x: p.x,
        characters: [{ id: actor.id, character: actor.character, identity: initialIdentity,
          reverseIdentity: slot.split('/')[1] }] },
      characters: {
        [actor.id]: {
          ...actor,
          initialIdentity,
          identity: pack.characters[actor.character]?.fixedIdentity ?? initialIdentity,
          flags,
        },
      },
      ex,
    } as Parameters<typeof currentIdentity>[0],
    actor.id,
  );
}
/** Project the existing native ownership function onto public state. Configured
 * slots stay untouched: acquiring an ability does not acquire its identity quota. */
export function publicAbilityIdentities(ctx: PublicContext, profile: Profile, id: string, identity: string): string[] {
  return identities({
    setup: { module: ctx.pack.module, y: profile.y, x: profile.x },
    boards: ctx.boards,
    day: ctx.clock.day,
    ex: ctx.ex ?? 0,
    characters: { ...Object.fromEntries(ctx.characters), [id]: { ...ctx.characters.get(id), identity } },
  } as unknown as EngineState, id);
}
export type Term = { constant: Scalar } | { key: string };
const literal = (constant: Scalar): Term => ({ constant });
const encode = (v: Scalar) => JSON.stringify(v);

/** Compile the native expression tree into a circuit of small relations. A
 * count over ten characters is ten predicates and ten additions, never a
 * Cartesian enumeration of their configured identities. Native test/value
 * remain the authority for scalar operators. Unknown historical operands are
 * explicit free inputs and cannot silently become false. */
export class NativeConditionCompiler {
  private index = 0;
  private memo = new Map<string, Term>();
  private identityMemo = new Map<string, Term>();
  readonly unknown = new Set<string>();
  constructor(
    readonly profile: Profile,
    readonly context: PublicContext,
    readonly opening: PlayerView,
    readonly prefix: string,
    readonly origin: unknown,
  ) { this.origin = immutableData(origin); }

  private native = {} as EngineState;
  /** Bind a native choice once per activation/window, shared by all effects. */
  choice(spec: ChoiceSpec): Term {
    if (!Array.isArray(spec.options)) throw Error('Bind selector choices before creating a finite choice term');
    return this.input(spec.key, spec.options);
  }
  domain(key: string): Term { return this.mapped(key, value => value); }
  /** A conservative native identity projection can retain several effective
   * forms for one configured slot when its historical flag is not public. */
  alternatives(key: string, values: (slot: string) => Scalar[]): Term {
    const out = `${this.prefix}:value:${this.index++}`;
    const rows = [...this.profile.store.values(key)].flatMap(slot => values(slot).map(v => ({ [key]: [slot], [out]: [encode(v)] })));
    const range = new Set(rows.flatMap(r => r[out]!));
    if (range.size === 1) return literal(JSON.parse([...range][0]!) as Scalar);
    this.profile.store.domains.set(out, range);
    this.profile.store.add(programConstraint(out, { kind: 'table', keys: [key, out], rows }, this.origin));
    return { key: out };
  }
  private input(key: string, values: Scalar[]): Term {
    if (!this.profile.store.domains.has(key))
      this.profile.store.domains.set(key, new Set(values.map(encode)));
    return { key };
  }
  private unresolved(node: unknown, values: Scalar[] = [false, true]): Term {
    const id = canonical(node);
    this.unknown.add(id);
    return this.input(`${this.prefix}:unknown:${id}`, values);
  }
  values(term: Term): Scalar[] {
    return 'constant' in term
      ? [term.constant]
      : [...this.profile.store.values(term.key)].map((v) => JSON.parse(v) as Scalar);
  }
  /** Each operator has at most two inputs. Persist the complete truth table,
   * including outputs which are not currently selected by the observation. */
  apply(inputs: Term[], evaluate: (...args: Scalar[]) => Scalar): Term {
    if (inputs.every((t) => 'constant' in t))
      return literal(evaluate(...inputs.map((t) => t.constant)));
    const keys = [...new Set(inputs.flatMap((t) => ('key' in t ? [t.key] : [])))];
    const result = `${this.prefix}:value:${this.index++}`;
    const rows: Record<string, string[]>[] = [];
    const outputs = new Set<string>();
    const selected = new Map<string, string>();
    const visit = (i: number) => {
      const key = keys[i];
      if (key) {
        for (const v of this.profile.store.values(key)) {
          selected.set(key, v);
          visit(i + 1);
        }
        return;
      }
      const output = encode(
        evaluate(
          ...inputs.map((t) => ('constant' in t ? t.constant : JSON.parse(selected.get(t.key)!))),
        ),
      );
      outputs.add(output);
      rows.push({
        ...Object.fromEntries([...selected].map(([k, v]) => [k, [v]])),
        [result]: [output],
      });
    };
    visit(0);
    if (outputs.size === 1) return literal(JSON.parse([...outputs][0]!) as Scalar);
    this.profile.store.domains.set(result, outputs);
    this.profile.store.add(
      programConstraint(result, { kind: 'table', keys: [...keys, result], rows }, this.origin),
    );
    return { key: result };
  }
  all(terms: Term[]): Term {
    if (terms.some((t) => 'constant' in t && !t.constant)) return literal(false);
    return terms
      .filter((t) => !('constant' in t))
      .reduce(
        (a, b) => ('constant' in a ? b : this.apply([a, b], (x, y) => Boolean(x && y))),
        literal(true),
      );
  }
  any(terms: Term[]): Term {
    if (terms.some((t) => 'constant' in t && t.constant)) return literal(true);
    return terms
      .filter((t) => !('constant' in t))
      .reduce(
        (a, b) => ('constant' in a ? b : this.apply([a, b], (x, y) => Boolean(x || y))),
        literal(false),
      );
  }
  not(term: Term) {
    return this.apply([term], (x) => !x);
  }
  source(source: EffectSource, ctx = this.context): Term {
    const choices = [...source.choices];
    const visit = (i: number, bound: PublicContext): Term => {
      const next = choices[i];
      if (!next) return this.all(source.conditions.map((c) => this.condition(c, bound)));
      const [name, options] = next,
        assigned = bound.bindings?.[name];
      if (Array.isArray(options)) {
        if (options.some((v) => v.startsWith('$')))
          return this.unresolved([source, bound.owner, bound.bindings]);
        const possible = assigned ? options.filter((v) => v === assigned) : options;
        return this.any(
          possible.map((id) =>
            visit(i + 1, { ...bound, bindings: { ...bound.bindings, [name]: id } }),
          ),
        );
      }
      return this.any(
        this.select(options, bound)
          .filter(([id]) => !assigned || id === assigned)
          .map(([id, selected]) =>
            this.all([
              selected,
              visit(i + 1, { ...bound, bindings: { ...bound.bindings, [name]: id } }),
            ]),
          ),
      );
    };
    // Detached sources retain their own historical choices. The current board
    // cannot prove which cards were alive at that earlier activation.
    return source.detached || ctx.staticOnly
      ? this.all(source.conditions.map((c) => this.condition(c, { ...ctx, staticOnly: true })))
      : visit(0, ctx);
  }
  require(term: Term, expected = true) {
    const keys = 'key' in term ? [term.key] : [];
    this.profile.store.add(
      programConstraint(
        `${this.prefix}:require:${this.index++}`,
        {
          kind: 'table',
          keys,
          rows:
            'key' in term
              ? [{ [term.key]: [encode(expected)] }]
              : term.constant === expected
                ? [{}]
                : [],
        },
        this.origin,
      ),
    );
  }
  guard(term: Term): { key: string; value: string }[] | undefined {
    if ('constant' in term) return term.constant ? [] : undefined;
    return [{ key: term.key, value: 'true' }];
  }
  private mapped(key: string, evaluate: (value: string) => Scalar): Term {
    const out = `${this.prefix}:value:${this.index++}`;
    const rows = [...this.profile.store.values(key)].map((v) => ({
      [key]: [v],
      [out]: [encode(evaluate(v))],
    }));
    const range = new Set(rows.flatMap((r) => r[out]!));
    if (range.size === 1) return literal(JSON.parse([...range][0]!) as Scalar);
    this.profile.store.domains.set(out, range);
    this.profile.store.add(
      programConstraint(out, { kind: 'table', keys: [key, out], rows }, this.origin),
    );
    return { key: out };
  }
  private target(ref: string, ctx: PublicContext): Term {
    if (!ref.startsWith('$')) return literal(ref);
    const [name, field] = ref.slice(1).split('.');
    const id = name === 'self' ? ctx.owner : ctx.bindings?.[name!];
    if (id && (field === 'area' || field === 'initialArea'))
      return this.read({ field, target: id }, ctx);
    if (id && !field) return literal(id);
    return this.unresolved({ ref, bindings: ctx.bindings, owner: ctx.owner }, [
      ...ctx.characters.keys(),
      ...BOARDS,
    ]);
  }
  private identity(id: string, ctx: PublicContext): Term {
    const actor = ctx.characters.get(id), key = configuredIdentityKey(ctx.pack, this.opening, id);
    if (!actor || !this.profile.store.domains.has(key)) throw new UnknownOperand({ field: 'identity', target: id });
    const cacheKey = canonical([id, actor, ctx.ex ?? 0]);
    const cached = this.identityMemo.get(cacheKey);
    if (cached) return cached;
    // Native identity projection reads Boolean lifecycle flags. Hidden flags
    // are finite inputs, shared by identity and ability predicates in this circuit.
    const flagNames = new Set<string>();
    const probe = new Proxy<Record<string, boolean>>({}, { get: (_, name) => {
      if (typeof name === 'string') flagNames.add(name);
      return false;
    } });
    for (const slot of this.profile.store.values(key)) effectiveIdentity(ctx.pack, this.profile, actor, slot, ctx.ex, probe);
    const names = [...flagNames].filter(name => [...this.profile.store.values(key)].some(slot =>
      effectiveIdentity(ctx.pack, this.profile, actor, slot, ctx.ex) !==
      effectiveIdentity(ctx.pack, this.profile, actor, slot, ctx.ex, { [name]: true })));
    if (!names.length) {
      const result = this.mapped(key, slot => effectiveIdentity(ctx.pack, this.profile, actor, slot, ctx.ex));
      this.identityMemo.set(cacheKey, result);
      return result;
    }
    const slots = this.mapped(key, slot => slot);
    const flags = names.map(name => this.input(`${this.prefix}:native-flag:${id}:${name}`, [false, true]));
    const result = this.apply([slots, ...flags], (slot, ...values) =>
      effectiveIdentity(ctx.pack, this.profile, actor, String(slot), ctx.ex,
        Object.fromEntries(names.map((name, i) => [name, Boolean(values[i])]))));
    this.identityMemo.set(cacheKey, result);
    return result;
  }
  select(selector: Selector, ctx = this.context): [string, Term][] {
    const regional = selector.kind === 'alive' ? ctx.regionIndex?.select(selector.where, ctx) : undefined;
    if (regional) return regional.map(c => [c.id, literal(true)]);
    const ids =
      selector.kind === 'boards'
        ? BOARDS
        : selector.kind === 'alive-or-boards'
          ? [...ctx.characters.keys(), ...BOARDS]
          : [...ctx.characters.keys()];
    return ids.flatMap((id) => {
      const c = ctx.characters.get(id);
      const selected =
        selector.kind === 'cards' ||
        !c ||
        c.status === (selector.kind === 'dead' ? 'dead' : 'alive');
      if (!selected) return [];
      return [
        [id, this.condition(selector.where, { ...ctx, bindings: { ...ctx.bindings, it: id } })],
      ];
    });
  }
  read(node: Value, ctx = this.context): Term {
    if (node === null || typeof node !== 'object') return literal(node);
    if ('ref' in node) return this.target(node.ref, ctx);
    if ('count' in node || 'sum' in node) {
      const selected = this.select('count' in node ? node.count : node.sum, ctx);
      const terms = selected.map(([id, yes]) =>
        'count' in node
          ? this.apply([yes], (v) => (v ? 1 : 0))
          : this.apply(
              [yes, this.read(node.value, { ...ctx, bindings: { ...ctx.bindings, it: id } })],
              (v, n) => (v ? Number(n) : 0),
            ),
      );
      return terms.reduce(
        (a, b) => this.apply([a, b], (x, y) => Number(x) + Number(y)),
        literal(0),
      );
    }
    if ('op' in node) {
      const terms = node.args.map((n) => this.read(n, ctx));
      if (!terms.length) return literal(value(ctx.pack, this.native, node, {}));
      if (node.op === 'subtract')
        return this.apply([terms[0] ?? literal(0), terms[1] ?? literal(0)], (a, b) =>
          value(ctx.pack, this.native, { ...node, args: [a, b] }, {}),
        );
      return terms.reduce((a, b) =>
        this.apply([a, b], (x, y) => value(ctx.pack, this.native, { ...node, args: [x, y] }, {})),
      );
    }
    if ('target' in node) {
      const t = this.target(node.target, ctx);
      if ('key' in t) {
        const branches = this.values(t).map((id) => ({
          id,
          term: this.read({ ...node, target: String(id) }, ctx),
        }));
        // Native target selection is a multiplexer, with a relation per target.
        // Avoid cross products of the target's independent character fields.
        const out = `${this.prefix}:value:${this.index++}`;
        const values = new Set(branches.flatMap((b) => this.values(b.term).map(encode)));
        this.profile.store.domains.set(out, values);
        const rows = branches.flatMap(({ id, term }) =>
          this.values(term).map((v) => ({
            [t.key]: [encode(id)],
            [out]: [encode(v)],
            ...('key' in term ? { [term.key]: [encode(v)] } : {}),
          })),
        );
        const keys = [
          ...new Set([
            t.key,
            out,
            ...branches.flatMap((b) => ('key' in b.term ? [b.term.key] : [])),
          ]),
        ];
        this.profile.store.add(programConstraint(out, { kind: 'table', keys, rows }, this.origin));
        return { key: out };
      }
      const id = String(t.constant),
        actor = ctx.characters.get(id);
      if ('field' in node && node.field === 'identity' && actor && !ctx.staticOnly) {
        const key = configuredIdentityKey(ctx.pack, this.opening, id);
        if (this.profile.store.domains.has(key)) {
          return this.identity(id, ctx);
        }
      }
      if ('field' in node && node.field === 'initialArea' && actor) {
        const known = this.opening.characters.find((c) => c.id === id);
        if (known) return literal(known.area);
        for (const original of this.opening.roster ?? this.opening.characters) {
          const replacement = ctx.pack.characters[original.character]?.construction?.replacement;
          if (replacement && original.id + replacement.idSuffix === id) return literal(replacement.area);
        }
        const key = 'area:' + id;
        if (this.profile.store.domains.has(key)) return this.mapped(key, (v) => v);
      }
      const result = publicValue({ ...node, target: id }, ctx);
      if (typeof result !== 'symbol') return literal(result);
    } else {
      const result = publicValue(node, ctx);
      if (typeof result !== 'symbol') return literal(result);
    }
    // An unavailable numeric value cannot be safely assigned a finite domain.
    // Its enclosing comparison is left as a Boolean historical variable.
    throw new UnknownOperand(node);
  }
  condition(node: Condition | undefined, ctx = this.context): Term {
    const key = canonical([
      node ?? true,
      ctx.owner ?? null,
      ctx.bindings ?? {},
      ctx.effectiveArea ?? null,
      ctx.staticOnly ?? false,
    ]);
    const cached = this.memo.get(key);
    if (cached) return cached;
    let result: Term;
    const known = publicCondition(node, ctx);
    if (known !== undefined) result = literal(known);
    else if (ctx.staticOnly) result = this.unresolved([node, ctx.owner, ctx.bindings]);
    else if (node && typeof node === 'object' && 'all' in node)
      result = this.all(node.all.map((n) => this.condition(n, ctx)));
    else if (node && typeof node === 'object' && 'any' in node)
      result = this.any(node.any.map((n) => this.condition(n, ctx)));
    else if (node && typeof node === 'object' && 'not' in node)
      result = this.not(this.condition(node.not, ctx));
    else if (node && typeof node === 'object' && 'hasAbility' in node) {
      const target = this.target(node.target, ctx);
      result = this.any(this.values(target).map(id => {
        if (!ctx.characters.has(String(id))) return literal(false);
        try {
          return this.all([
            this.apply([target], value => value === id),
            this.apply([this.identity(String(id), ctx)], identity =>
              publicAbilityIdentities(ctx, this.profile, String(id), String(identity)).includes(node.hasAbility)),
          ]);
        } catch (error) {
          if (!(error instanceof UnknownOperand)) throw error;
          return this.unresolved([node, ctx.owner, ctx.bindings]);
        }
      }));
    }
    else if (node && typeof node === 'object' && 'cmp' in node) {
      try {
        result = this.apply([this.read(node.left, ctx), this.read(node.right, ctx)], (a, b) =>
          test(ctx.pack, this.native, { ...node, left: a, right: b }, {}),
        );
      } catch (error) {
        if (!(error instanceof UnknownOperand)) throw error;
        result = this.unresolved([node, ctx.owner, ctx.bindings]);
      }
    } else result = this.unresolved([node, ctx.owner, ctx.bindings]);
    this.memo.set(key, result);
    return result;
  }
}
class UnknownOperand extends Error {
  constructor(readonly node: Value) {
    super('Unknown native operand');
  }
}
