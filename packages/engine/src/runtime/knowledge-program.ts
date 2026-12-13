import type { ConstraintStore } from './knowledge-constraints.js';

/** Candidate algebra, not game semantics. Native RulePack/Ability predicates
 * compile into these bound relations. Rows are OR; columns in a row are AND.
 * Missing columns mean unconstrained, never an absent/false game fact. */
export type ConstraintProgram =
  | {
      kind: 'alternatives';
      keys: string[];
      branches: { domains: Record<string, string[]>; programs: ConstraintProgram[] }[];
    }
  | { kind: 'table'; keys: string[]; rows: Record<string, string[]>[] }
  | {
      kind: 'allocation';
      keys: string[];
      slots: string[];
      faces: Record<string, string>;
      exact: boolean;
    }
  | { kind: 'cardinality'; keys: string[]; value: string; min: number; max?: number }
  | {
      kind: 'conditional-cardinality';
      key: string;
      modes: Record<string, 'required' | 'forbidden' | 'free'>;
      keys: string[];
      value: string;
    }
  | {
      kind: 'copy';
      key: string;
      target: string;
      choices: Record<string, string>;
      faces: Record<string, string>;
    };

export function executeConstraint(program: ConstraintProgram, s: ConstraintStore): void {
  if (program.kind === 'alternatives') {
    const supports = new Map(program.keys.map((k) => [k, new Set<string>()]));
    let possible = false;
    for (const branch of program.branches) {
      const b = s.isolated();
      for (const [key, values] of Object.entries(branch.domains)) {
        if (b.domains.has(key)) b.narrow(key, values);
        else b.domains.set(key, new Set(values));
      }
      for (const [i, p] of branch.programs.entries()) b.addProgram('alternative:' + i, p);
      if (!b.propagate()) continue;
      possible = true;
      for (const key of program.keys) for (const v of b.values(key)) supports.get(key)!.add(v);
    }
    if (!possible) return s.invalidate();
    for (const [key, values] of supports) s.narrow(key, values);
    return;
  }
  if (program.kind === 'table') {
    const rows = program.rows.filter((row) =>
      Object.entries(row).every(([key, values]) => values.some((v) => s.values(key).has(v))),
    );
    if (!rows.length) {
      if (program.keys[0]) s.narrow(program.keys[0], []);
      return s.invalidate();
    }
    for (const key of program.keys)
      if (rows.every((row) => row[key] !== undefined))
        s.narrow(
          key,
          rows.flatMap((row) => row[key]!),
        );
    return;
  }
  if (program.kind === 'allocation') {
    const { keys, slots, faces, exact } = program;
    const face = (v: string) => faces[v] ?? v;
    function feasible(forcedKey?: string, forcedValue?: string) {
      if (exact ? keys.length !== slots.length : keys.length > slots.length) return false;
      const owners = new Array<number>(slots.length).fill(-1);
      function place(index: number, visited: Set<number>): boolean {
        const key = keys[index]!;
        const allowed = new Set(
          key === forcedKey ? [face(forcedValue!)] : [...s.values(key)].map(face),
        );
        for (let slot = 0; slot < slots.length; slot++) {
          if (visited.has(slot) || !allowed.has(slots[slot]!)) continue;
          visited.add(slot);
          if (owners[slot] === -1 || place(owners[slot]!, visited)) {
            owners[slot] = index;
            return true;
          }
        }
        return false;
      }
      return keys.every((_, i) => place(i, new Set()));
    }
    if (!feasible()) return s.invalidate();
    for (const key of keys)
      s.narrow(
        key,
        [...s.values(key)].filter((v) => feasible(key, v)),
      );
    return;
  }
  if (program.kind === 'cardinality') {
    const { keys, value, min, max } = program;
    const possible = keys.filter((k) => s.values(k).has(value));
    const fixed = possible.filter((k) => s.values(k).size === 1);
    if (possible.length < min || (max !== undefined && fixed.length > max)) return s.invalidate();
    if (possible.length === min) for (const key of possible) s.narrow(key, [value]);
    if (max !== undefined && fixed.length === max)
      for (const key of possible.filter((k) => !fixed.includes(k)))
        s.narrow(
          key,
          [...s.values(key)].filter((v) => v !== value),
        );
    return;
  }
  if (program.kind === 'conditional-cardinality') {
    const { key, keys, modes, value } = program;
    const possible = keys.filter((k) => s.values(k).has(value));
    const fixed = possible.some((k) => s.values(k).size === 1);
    s.narrow(
      key,
      [...s.values(key)].filter((v) =>
        modes[v] === 'required' ? possible.length > 0 : modes[v] !== 'forbidden' || !fixed,
      ),
    );
    const remaining = new Set([...s.values(key)].map((v) => modes[v]));
    if (remaining.size === 1 && remaining.has('required') && possible.length === 1)
      s.narrow(possible[0]!, [value]);
    if (remaining.size === 1 && remaining.has('forbidden'))
      for (const k of possible)
        s.narrow(
          k,
          [...s.values(k)].filter((v) => v !== value),
        );
    return;
  }
  const { key, target, choices, faces } = program;
  const face = (v: string) => faces[v] ?? v;
  s.narrow(
    target,
    [...s.values(target)].filter((id) =>
      [...s.values(choices[id]!)].some((r) => [...s.values(key)].some((v) => face(r) === face(v))),
    ),
  );
  s.narrow(
    key,
    [...s.values(key)].filter((v) =>
      [...s.values(target)].some((id) =>
        [...s.values(choices[id]!)].some((r) => face(r) === face(v)),
      ),
    ),
  );
  if (s.values(target).size === 1) {
    const k = choices[[...s.values(target)][0]!]!;
    s.narrow(
      k,
      [...s.values(k)].filter((r) => [...s.values(key)].some((v) => face(r) === face(v))),
    );
  }
}
