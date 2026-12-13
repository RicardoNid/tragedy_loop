import type {
  CandidateClause,
  CandidateLiteral,
} from '../../../packages/contracts/src/candidate-relations.js';
import type { Observation } from '../../../packages/contracts/src/game.js';
import type { Solver4ReviewView } from '../../../packages/contracts/src/solver4-review.js';
import type { Deduction } from '../../../packages/engine/src/solver4/compiler.js';
import type { ConstraintProgram } from '../../../packages/engine/src/runtime/knowledge-program.js';

type Setup = Extract<Deduction, { kind: 'setup' }>;
type Candidates = Solver4ReviewView['candidates'];
type Relation = NonNullable<Solver4ReviewView['relation']>;
const publicValue = (key: string, value: string) =>
  key.startsWith('identity:')
    ? value === '@anniversary-fragment'
      ? '因果残片'
      : value.split('/')[0]!
    : value;
const values = (key: string, domain: string[]) => [
  ...new Set(domain.map((v) => publicValue(key, v))),
];
const signature = (l: CandidateLiteral) => JSON.stringify([l.key, l.value]);
const subset = (a: string[], b: string[]) => a.every((v) => b.includes(v));
function minimal(rows: string[][]): string[][] {
  const unique = [
    ...new Map(
      rows.map((row) => {
        const sorted = [...new Set(row)].sort();
        return [JSON.stringify(sorted), sorted] as const;
      }),
    ).values(),
  ].sort((a, b) => a.length - b.length);
  const result: string[][] = [];
  for (const row of unique) if (!result.some((other) => subset(other, row))) result.push(row);
  return result;
}

/** Reading view of the native setup declarations, not another rule implementation.
 * Ordinary allocation, copying and anniversary quotas are intentionally absent. */
export function setupRelationText(
  setup: Setup,
  candidates: Candidates,
  roster: { character: string }[],
): string[] {
  const { setupRules, plots } = setup.declarations;
  const restrictions = [
    ...(setupRules.attributes ?? []),
    ...(setupRules.attribute
      ? [{ ...setupRules.attribute, identities: [setupRules.attribute.identity] }]
      : []),
  ];
  return [
    ...new Set(
      restrictions.flatMap((r) => {
        const type = plots[r.plot]?.type;
        const state = type && candidates['rule:' + type]?.[r.plot];
        if (!state || state === 'excluded') return [];
        const exception = roster.some((c) => c.character === r.except) ? `（${r.except}除外）` : '';
        return [
          `${state === 'certain' ? '采用' : '若采用'}规则 ${type}「${r.plot}」，${r.identities.map((i) => `「${i}」`).join('、')}必须具有「${r.attribute}」属性${exception}。`,
        ];
      }),
    ),
  ];
}

/** Does a disjunction merely restate the initial domains / identity quotas?
 * This is a sufficient algebraic check; it never executes a game rule. */
function initialEntails(branch: Setup['branches'][number], literals: CandidateLiteral[]): boolean {
  if (
    literals.some((l) =>
      l.key === 'rule:Y'
        ? branch.y === l.value
        : l.key === 'rule:X'
          ? branch.x.includes(l.value)
          : branch.domains[l.key]?.length &&
            values(l.key, branch.domains[l.key]!).every((v) => v === l.value),
    )
  )
    return true;
  for (const { program: p } of branch.constraints) {
    if (p.kind !== 'allocation' || !p.exact) continue;
    for (const value of new Set(
      literals.filter((l) => l.key.startsWith('identity:')).map((l) => l.value),
    )) {
      const included = new Set(literals.filter((l) => l.value === value).map((l) => l.key));
      // A slot only guarantees this public identity if all of its possible faces
      // have that value. In particular, civilian/fragment conversion is not equality.
      const eligibleSlots = p.slots.filter((slot) =>
        p.keys.every((key) =>
          (branch.domains[key] ?? [])
            .filter((v) => (p.faces[v] ?? v) === slot)
            .every((v) => publicValue(key, v) === value),
        ),
      );
      const outside = p.keys.filter(
        (key) =>
          !included.has(key) &&
          (branch.domains[key] ?? []).some((v) => eligibleSlots.includes(p.faces[v] ?? v)),
      );
      if (eligibleSlots.length > outside.length) return true;
    }
  }
  return false;
}

/** Summarize facts already guaranteed by every retained native continuation.
 * No candidate probes, new Solver4 instance, rule execution or complete scripts.
 * Suspended continuations participate too, so unfinished work cannot create certainty.
 * Only positive joint conclusions are collected; missing-value / pair-exclusion
 * inventories are deliberately not generated for this UI. */
export function nativeRecordRelations(
  relation: Relation,
  setup: Setup,
  candidates: Candidates,
  records: Observation[],
): CandidateClause[] {
  const occurred = records.filter(
    (o) =>
      !['briefing', 'discussion', 'loop-start', 'day-start'].includes(o.phase) &&
      ['character', 'board', 'incident', 'identity', 'death', 'failure', 'rule'].includes(o.type),
  );
  if (!occurred.length || !relation.branches.length) return [];
  // Prefer owners of rules relevant to recorded windows, rather than a different
  // plot merely supplying the same identity quota. This selects display subjects;
  // the universal continuation check below remains the sole basis of a conclusion.
  const timings = new Set<string>(occurred.map((o) => o.phase));
  if (occurred.some((o) => o.data.status === 'dead')) timings.add('death');
  if (occurred.some((o) => o.type === 'incident' && o.data.occurred === true))
    timings.add('incident-completed');
  const owners = new Set<string>();
  const referencedIdentities = (node: unknown) => {
    if (typeof node === 'string' && setup.declarations.identities[node]) owners.add(node);
    else if (Array.isArray(node)) node.forEach(referencedIdentities);
    else if (node && typeof node === 'object') Object.values(node).forEach(referencedIdentities);
  };
  for (const definition of [
    ...Object.values(setup.declarations.identities),
    ...Object.values(setup.declarations.plots),
  ])
    for (const ability of definition.abilities)
      if (timings.has(ability.timing)) {
        owners.add(definition.name);
        referencedIdentities(ability.steps);
      }
  const atoms = new Map<string, CandidateLiteral>();
  const rows: string[][] = [];
  for (const branch of relation.branches) {
    const native = branch.factors.find((f) => f.name === 'native-history')?.program as
      | ConstraintProgram
      | undefined;
    const alternatives =
      native?.kind === 'alternatives' ? native.branches : [{ domains: branch.domains }];
    // An unrecognized/empty continuation cannot supply an exhaustive explanation.
    if (!alternatives.length) return [];
    for (const alternative of alternatives) {
      const row: CandidateLiteral[] = [
        { key: 'rule:Y', value: branch.y },
        ...branch.x.map((value) => ({ key: 'rule:X', value })),
      ];
      for (const [key, domain] of Object.entries(alternative.domains)) {
        if (!/^(identity|culprit):/.test(key)) continue;
        const publicDomain = values(key, domain);
        if (publicDomain.length === 1) row.push({ key, value: publicDomain[0]! });
      }
      rows.push(
        row
          .filter(
            (l) =>
              candidates[l.key]?.[l.value] === 'possible' &&
              (l.key.startsWith('culprit:') || owners.has(l.value)),
          )
          .map((l) => {
            const id = signature(l);
            atoms.set(id, l);
            return id;
          }),
      );
    }
  }
  const required = minimal(rows);
  if (required.some((row) => !row.length)) return [];
  // Minimal hitting sets are disjunctions true in every supplied continuation.
  // This only traverses existing facts. A display budget never deletes candidates.
  let covers: string[][] = [[]];
  for (const row of required) {
    const next = covers.flatMap((cover) =>
      cover.some((id) => row.includes(id)) ? [cover] : row.map((id) => [...cover, id]),
    );
    covers = minimal(next);
    if (covers.length > 512) {
      covers = covers.filter((cover) => required.every((r) => r.some((id) => cover.includes(id))));
      break;
    }
  }
  const active = new Set(relation.branches.map((b) => b.id));
  const initial = setup.branches.filter((b) => active.has(b.id));
  const last = records.at(-1)!;
  return covers.flatMap((cover) => {
    const literals = cover.map((id) => atoms.get(id)!);
    if (
      literals.length < 2 ||
      literals.every((l) => l.key.startsWith('rule:')) ||
      new Set(literals.map((l) => l.key)).size < 2 ||
      (initial.length && initial.every((b) => initialEntails(b, literals)))
    )
      return [];
    return [
      {
        observation: last.sequence,
        fact: `截至第 ${last.loop} 轮第 ${last.day} 日的公开记录（记录 1–${last.sequence}）`,
        alternatives: literals.map((l) => [l]),
      },
    ];
  });
}
