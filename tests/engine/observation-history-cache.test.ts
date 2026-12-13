import assert from 'node:assert/strict';
import test from 'node:test';
import type { Observation } from '../../packages/contracts/src/game.js';
import { immutableData } from '../../packages/engine/src/runtime/immutable-data.js';
import { normalizeHistory, observationKey } from '../../packages/engine/src/runtime/observation-history.js';

const report = (sequence: number): Observation => ({ sequence, loop: 1, day: 1,
  phase: 'day-end', type: 'character', data: { character: 'a', status: 'dead' } });

test('observation keys ignore sequence but preserve mutable changes and old immutable evidence', () => {
  const mutable = report(1), frozen = immutableData(mutable), original = observationKey(frozen);
  assert.equal(observationKey(mutable), original);
  assert.equal(observationKey(report(9)), original);
  mutable.data.status = 'alive';
  assert.notEqual(observationKey(mutable), original);
  assert.equal(observationKey(frozen), original);
});

test('cached observation keys preserve partial, complete and legacy simultaneous groups', () => {
  const a = { ...report(1), simultaneousGroup: 1, simultaneousSize: 2 };
  const b = { ...report(2), simultaneousGroup: 1, simultaneousSize: 2,
    data: { character: 'b', status: 'dead' } };
  const frozen = immutableData([a, b]);
  assert.deepEqual(normalizeHistory(frozen.slice(0, 1)), []);
  assert.deepEqual(normalizeHistory(frozen), normalizeHistory([a, b]));
  assert.deepEqual(normalizeHistory(frozen), normalizeHistory([
    { ...b, sequence: 1 }, { ...a, sequence: 2 },
  ]));
  const legacy = [a, b].map(({ simultaneousSize: _size, ...o }) => o);
  assert.deepEqual(normalizeHistory(immutableData(legacy)), normalizeHistory([a, b]));
  assert.equal(normalizeHistory(immutableData(legacy.slice(0, 1))).length, 1);
  assert.equal(normalizeHistory([...frozen, immutableData(report(3))]).length, 3);
});
