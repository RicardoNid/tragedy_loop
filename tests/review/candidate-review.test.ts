import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { SolverRelations } from '../../apps/web/src/SolverRelations.js';
import type { CandidateRelations } from '../../packages/contracts/src/candidate-relations.js';
const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { createElement } = require('react');
// Root tsx uses the classic JSX transform; production Vite uses automatic JSX.
Object.assign(globalThis, { React: require('react') });
const { renderToStaticMarkup } = require('react-dom/server');

test('求解器1保留纯规则分支、跨角色析取和否定联合；重复显示合并后保留索引', () => {
  const relations: CandidateRelations = {
    pairs: [],
    observations: [
      {
        observation: 2,
        fact: '联合条件',
        alternatives: [
          [
            { key: 'identity:a', value: '身份甲' },
            { key: 'culprit:1', value: 'a', negated: true },
          ],
          [{ key: 'rule', value: '规则甲' }],
        ],
      },
      {
        observation: 2,
        fact: '纯规则关联',
        alternatives: [[{ key: 'rule', value: '规则甲' }], [{ key: 'rule', value: '规则乙' }]],
      },
      {
        observation: 2,
        fact: '多角色析取',
        alternatives: [
          [{ key: 'identity:a', value: '身份甲' }],
          [{ key: 'identity:b', value: '身份甲' }],
        ],
      },
      {
        observation: 7,
        fact: '未来证据不应出现',
        alternatives: [[{ key: 'rule', value: '未来规则' }]],
      },
    ],
  };
  relations.observations.push(structuredClone(relations.observations[0]!));
  const before = structuredClone(relations);
  const html = renderToStaticMarkup(
    createElement(SolverRelations, { relations, roster: [], through: 2 }),
  );
  assert.match(html, /非（第 1 日当事人为「a」）/);
  assert.match(html, /剧本采用「规则甲」 或 剧本采用「规则乙」/);
  assert.match(html, /a的初始身份为「身份甲」 或 b的初始身份为「身份甲」/);
  assert.match(html, /observations\[0\].*observations\[4\]/);
  assert(!html.includes('未来规则'));
  assert.deepEqual(relations, before);
});
