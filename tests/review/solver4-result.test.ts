import test from 'node:test';
import assert from 'node:assert/strict';
import { freezeSolver4Result } from '../../apps/web/src/offline/solver4-result.js';
import type { Solver4ReviewView } from '../../packages/contracts/src/solver4-review.js';

test('shared solver4 worker snapshots preserve nested data and cannot corrupt saved history', () => {
  const message: Solver4ReviewView = {
    revision: 6,
    through: 5,
    status: 'partial',
    candidates: { 'identity:a': { 平民: 'possible' } },
    relation: {
      kind: 'relation',
      clauses: [],
      branches: [
        {
          id: 'test',
          y: 'Y',
          x: ['X'],
          domains: { 'identity:a': ['平民'] },
          factors: [
            {
              name: 'test',
              inputs: ['identity:a'],
              program: {
                kind: 'table',
                keys: ['identity:a'],
                rows: [{ 'identity:a': ['平民'] }],
              },
            },
          ],
        },
      ],
    },
  };
  const expected = structuredClone(message);
  const result = freezeSolver4Result(message);
  assert.equal(result, message, 'No extra copy of the transferred message');
  assert.deepEqual(result, expected);
  assert.throws(() => {
    result.candidates['identity:a']!['平民'] = 'excluded';
  }, TypeError);
  assert.throws(() => result.relation!.branches[0]!.domains['identity:a']!.pop(), TypeError);
  const next = freezeSolver4Result({ ...structuredClone(result), status: 'ready' });
  assert.notEqual(result, next);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result, expected);
});
