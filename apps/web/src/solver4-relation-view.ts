import type {
  CandidateClause,
  CandidateLiteral,
} from '../../../packages/contracts/src/candidate-relations';
import type { Solver4ReviewView } from '../../../packages/contracts/src/solver4-review';

type Candidates = Solver4ReviewView['candidates'];
type Term = CandidateLiteral[];
export interface CompactRelation {
  id: string;
  alternatives: Term[];
  evidence: { observation: number; fact: string }[];
}
const signature = (l: CandidateLiteral) => JSON.stringify([l.key, l.value, !!l.negated]);
const termKey = (row: Term) => JSON.stringify(row.map(signature).sort());
const contains = (a: Term, b: Term) => b.every((l) => a.some((v) => signature(l) === signature(v)));
const isRule = (key: string) => key.startsWith('rule:');

/** Simplify the supplied Boolean display formula, never the solver candidates. */
function normalize(rows: Term[]): Term[] {
  let result = [
    ...new Map(
      rows.map((row) => {
        const unique = [...new Map(row.map((l) => [signature(l), l])).values()].sort((a, b) =>
          signature(a).localeCompare(signature(b)),
        );
        return [termKey(unique), unique] as const;
      }),
    ).values(),
  ].filter(
    (row) =>
      !row.some((l) =>
        row.some(
          (other) =>
            other.key === l.key &&
            ((other.value === l.value && !!other.negated !== !!l.negated) ||
              (l.key !== 'rule:X' && !l.negated && !other.negated && other.value !== l.value)),
        ),
      ),
  );
  result = result.filter((row, i) => !result.some((other, j) => i !== j && contains(row, other)));
  for (let i = 0; i < result.length; i++)
    for (let j = i + 1; j < result.length; j++) {
      const left = result[i]!,
        right = result[j]!;
      if (left.length !== right.length) continue;
      const a = left.filter((l) => !right.some((v) => signature(v) === signature(l)));
      const b = right.filter((l) => !left.some((v) => signature(v) === signature(l)));
      if (
        a.length === 1 &&
        b.length === 1 &&
        a[0]!.key === b[0]!.key &&
        a[0]!.value === b[0]!.value &&
        !!a[0]!.negated !== !!b[0]!.negated
      )
        return normalize([...result, left.filter((l) => signature(l) !== signature(a[0]!))]);
    }
  return result.sort((a, b) => termKey(a).localeCompare(termKey(b)));
}

export function compactRecordRelations(
  clauses: CandidateClause[],
  candidates: Candidates,
): CompactRelation[] {
  const grouped = new Map<string, CompactRelation>();
  for (const clause of clauses) {
    if (clause.observation <= 0) continue;
    const resolved = clause.alternatives.map((row) =>
      row.map((l) => {
        const key =
          l.key === 'rule'
            ? ['rule:Y', 'rule:X'].find((k) => l.value in (candidates[k] ?? {}))
            : l.key;
        return key ? { ...l, key } : undefined;
      }),
    );
    // Unknown/internal fields cannot be deleted from an explanation without
    // changing its meaning. Keep that formula internal instead.
    if (
      resolved.some((row) => row.some((l) => !l || !/^(identity|culprit|event|rule):/.test(l.key)))
    )
      continue;
    let rows = normalize(
      (resolved as Term[])
        .filter((row) =>
          row.every((l) => {
            const state = candidates[l.key]?.[l.value];
            return l.negated ? state !== 'certain' : state !== 'excluded';
          }),
        )
        .map((row) =>
          row.filter((l) => {
            const state = candidates[l.key]?.[l.value];
            return l.negated ? state !== 'excluded' : state !== 'certain';
          }),
        ),
    );
    if (!rows.length || rows.some((row) => !row.length)) continue;
    // Shared literals are independent single-item conclusions, shown in tables.
    const common = rows[0]!.filter((l) =>
      rows.every((row) => row.some((v) => signature(v) === signature(l))),
    );
    rows = normalize(
      rows.map((row) => row.filter((l) => !common.some((v) => signature(v) === signature(l)))),
    );
    if (rows.some((row) => !row.length)) continue;
    // Factor out independent columns, e.g. (A & C)|(A & D)|(B & C)|(B & D).
    for (const key of new Set(rows.flat().map((l) => l.key))) {
      if (rows.some((row) => row.filter((l) => l.key === key).length !== 1)) continue;
      const groups = new Map<string, Term[]>();
      for (const row of rows) {
        const literal = row.find((l) => l.key === key)!;
        const group = groups.get(signature(literal)) ?? [];
        group.push(row.filter((l) => l.key !== key));
        groups.set(signature(literal), group);
      }
      const rest = [...groups.values()].map(normalize);
      if (rest.length > 1 && rest.every((r) => JSON.stringify(r) === JSON.stringify(rest[0])))
        rows = rest[0]!;
    }
    const literals = rows.flat();
    if (
      rows.length < 2 ||
      rows.some((row) => !row.length) ||
      new Set(literals.map((l) => l.key)).size < 2 ||
      literals.every((l) => isRule(l.key))
    )
      continue;
    const id = JSON.stringify(rows.map(termKey));
    const prior = grouped.get(id);
    const evidence = { observation: clause.observation, fact: clause.fact };
    if (prior) {
      if (
        !prior.evidence.some(
          (e) => e.observation === evidence.observation && e.fact === evidence.fact,
        )
      )
        prior.evidence.push(evidence);
    } else grouped.set(id, { id, alternatives: rows, evidence: [evidence] });
  }
  const all = [...grouped.values()];
  // Replace weaker restatements with their stronger current conclusion.
  return all.filter(
    (weak, i) =>
      !all.some(
        (strong, j) =>
          i !== j &&
          strong.alternatives.every((row) =>
            weak.alternatives.some((other) => contains(row, other)),
          ),
      ),
  );
}

export function relationSentence(
  relation: CompactRelation,
  roster: { id: string; character: string }[],
): string {
  const places: Record<string, string> = {
    school: '学校',
    hospital: '医院',
    shrine: '神社',
    city: '都市',
  };
  const name = (id: string) => {
    const actor = roster.find((c) => c.id === id);
    return actor
      ? actor.character +
          (roster.some((c) => c.id !== id && c.character === actor.character) ? `（${id}）` : '')
      : (places[id] ?? id);
  };
  const label = (l: CandidateLiteral, reverse = false) => {
    const negated = !!l.negated !== reverse;
    if (isRule(l.key)) return `${negated ? '不采用' : '采用'}规则 ${l.key.slice(-1)}「${l.value}」`;
    const id = l.key.slice(l.key.indexOf(':') + 1);
    const subject = l.key.startsWith('identity:')
      ? `${name(id)}的配置身份`
      : `第 ${id} 日${l.key.startsWith('culprit:') ? '当事人' : '真实事件'}`;
    return `${subject}${negated ? '不是' : '是'}「${l.key.startsWith('culprit:') ? name(l.value) : l.value}」`;
  };
  const alternatives = relation.alternatives;
  if (alternatives.length === 2 && alternatives.every((row) => row.length === 1 && row[0]!.negated))
    return `${alternatives.map((row) => label(row[0]!, true)).join('与')}不能同时成立。`;
  const premise = alternatives.find((row) => row.length === 1 && row[0]!.negated);
  const remaining = premise ? alternatives.filter((row) => row !== premise) : alternatives;
  const grouped = new Map<string, CandidateLiteral[]>();
  const parts: string[] = [];
  for (const row of remaining) {
    if (row.length === 1 && row[0]!.key.startsWith('identity:') && !row[0]!.negated) {
      const l = row[0]!,
        group = grouped.get(l.value) ?? [];
      group.push(l);
      grouped.set(l.value, group);
    } else
      parts.push(row.length > 1 ? `（${row.map((l) => label(l)).join('且')}）` : label(row[0]!));
  }
  for (const [value, group] of grouped)
    parts.push(
      group.length === 1
        ? label(group[0]!)
        : `${group.map((l) => name(l.key.slice('identity:'.length))).join('、')}中至少一人的配置身份是「${value}」`,
    );
  const body = parts.join('；或');
  return premise
    ? `若${label(premise[0]!, true)}，则${parts.length > 1 ? '至少一项成立：' : ''}${body}。`
    : `至少一项成立：${body}。`;
}
