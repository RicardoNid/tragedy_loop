import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  compactRecordRelations,
  relationSentence,
} from '../../apps/web/src/solver4-relation-view.js';
import { Solver4Relations } from '../../apps/web/src/Solver4Relations.js';
import type { Solver4ReviewView } from '../../packages/contracts/src/solver4-review.js';
import type {
  CandidateClause,
  CandidateLiteral,
} from '../../packages/contracts/src/candidate-relations.js';

const candidates: Solver4ReviewView['candidates'] = {
  'rule:Y': { 契约: 'possible', 谋杀: 'possible' },
  'rule:X': { 流言四起: 'possible', 因果线: 'possible', 已排除: 'excluded' },
  'identity:a': { 主谋: 'possible', 平民: 'possible', 关键人物: 'possible' },
  'identity:b': { 主谋: 'possible', 平民: 'possible' },
  'culprit:1': { a: 'possible', b: 'possible' },
};
const a = { key: 'identity:a', value: '主谋' };
const b = { key: 'identity:b', value: '主谋' };
const r = { key: 'rule:X', value: '流言四起' };
const roster = [
  { id: 'a', character: '男学生' },
  { id: 'b', character: '巫女' },
];
const clause = (alternatives: CandidateLiteral[][], observation = 2): CandidateClause => ({
  alternatives,
  observation,
  fact: `第 1 轮第 1 日 · 学校密谋增加（记录 ${observation}）`,
});
const compact = (...clauses: CandidateClause[]) => compactRecordRelations(clauses, candidates);

test('retain a compact positive cause relation; rule aliases use current candidate judgments', () => {
  const input = [clause([[a], [b], [{ key: 'rule', value: r.value }]])];
  const before = structuredClone({ input, candidates });
  const result = compactRecordRelations(input, candidates);
  assert.equal(result.length, 1);
  assert.equal(
    relationSentence(result[0]!, roster),
    '至少一项成立：采用规则 X「流言四起」；或男学生、巫女中至少一人的配置身份是「主谋」。',
  );
  assert.deepEqual({ input, candidates }, before);
});

test('single-item confirmations, eliminations and ordinary rule combinations stay out of relations', () => {
  assert.deepEqual(
    compact(
      clause([[a]]),
      clause([[{ ...a, negated: true }]]),
      clause([[a, b]]),
      clause([[r], [{ key: 'rule:Y', value: '契约' }]]),
      clause([[a], [{ key: a.key, value: '平民' }]]),
    ),
    [],
  );
});

test('a resolved or ruled-out explanation disappears instead of leaving an exclusion log', () => {
  const current = structuredClone(candidates);
  current['rule:X']![r.value] = 'excluded';
  assert.deepEqual(compactRecordRelations([clause([[a], [r]])], current), []);
  current['rule:X']![r.value] = 'certain';
  assert.deepEqual(compactRecordRelations([clause([[a], [r]])], current), []);
  assert.equal(
    compact(clause([[a], [r]])).length,
    1,
    'restored candidates restore the current relation',
  );
});

test('retain meaningful conditional and mutual restrictions in one sentence', () => {
  const conditional = compact(clause([[{ ...r, negated: true }], [a], [b]]))[0]!;
  assert.equal(
    relationSentence(conditional, roster),
    '若采用规则 X「流言四起」，则男学生、巫女中至少一人的配置身份是「主谋」。',
  );
  const mutual = compact(clause([[{ ...a, negated: true }], [{ ...b, negated: true }]]))[0]!;
  assert.match(relationSentence(mutual, roster), /不能同时成立。$/);
});

test('merge reordered repeated conclusions and replace weaker conclusions', () => {
  const result = compact(clause([[a], [r]]), clause([[r], [a]], 3), clause([[a], [b], [r]], 4));
  assert.equal(result.length, 1);
  assert.equal(result[0]!.evidence.length, 2);
  assert.deepEqual(
    result[0]!.evidence.map((e) => e.observation),
    [2, 3],
  );
});

test('independent single-field results do not masquerade as joint relations', () => {
  const civilianA = { key: a.key, value: '平民' },
    civilianB = { key: b.key, value: '平民' };
  assert.deepEqual(
    compact(
      clause([
        [a, b],
        [a, civilianB],
        [civilianA, b],
        [civilianA, civilianB],
      ]),
    ),
    [],
  );
  assert.deepEqual(
    compact(
      clause([
        [a, r],
        [a, b],
      ]),
    )[0]!.alternatives.length,
    2,
  );
  assert(
    !compact(
      clause([
        [a, r],
        [a, b],
      ]),
    )[0]!
      .alternatives.flat()
      .some((l) => l.key === a.key),
  );
});

test('tautologies and complementary explanations add no relationship information', () => {
  assert.deepEqual(compact(clause([[a], [{ ...a, negated: true }], [r]])), []);
  assert.deepEqual(
    compact(
      clause([
        [a, r],
        [{ ...a, negated: true }, r],
      ]),
    ),
    [],
  );
  assert.deepEqual(compact(clause([[a, { key: a.key, value: '平民' }], [r]])), []);
});

test('keep conjunctions and the two X slots intact; never delete opaque conditions', () => {
  const c = { key: 'culprit:1', value: 'a' };
  const result = compact(clause([[a, c], [r]]));
  assert.equal(result[0]!.alternatives.find((row) => row.length === 2)!.length, 2);
  assert.match(
    relationSentence(result[0]!, roster),
    /第 1 日当事人是「男学生」且男学生的配置身份是「主谋」/,
  );
  assert.equal(compact(clause([[r, { key: 'rule:X', value: '因果线' }], [a]])).length, 1);
  assert.deepEqual(compact(clause([[a, { key: '@native:1', value: 'true' }], [r]])), []);
  assert.deepEqual(compact(clause([[a], [r]], 0)), []);
});

test('panel renders only setup and joint summaries with evidence folded, never raw domains', () => {
  const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const React = require('react');
  Object.assign(globalThis, { React });
  const { renderToStaticMarkup } = require('react-dom/server');
  const relation: NonNullable<Solver4ReviewView['relation']> = {
    kind: 'relation',
    clauses: [],
    branches: [
      {
        id: 'raw',
        y: '契约',
        x: ['流言四起'],
        domains: { 'identity:a': ['平民'] },
        factors: [{ name: 'quota', inputs: [], program: { kind: 'allocation' } }],
      },
    ],
  };
  const html = renderToStaticMarkup(
    React.createElement(Solver4Relations, {
      relation,
      candidates,
      roster,
      setupRelations: ['若采用规则 Y「契约」，关键人物必须具有少女属性。'],
      recordRelations: [clause([[a], [r]])],
    }),
  );
  assert.match(html, /少女属性/);
  assert.match(html, /至少一项成立/);
  assert.match(html, /<details><summary>依据/);
  assert.doesNotMatch(
    html,
    /<details open|名额集合|联合取值|关系查看范围|其他集合关系|配置身份一定不是/,
  );
});
