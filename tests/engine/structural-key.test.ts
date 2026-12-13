import assert from 'node:assert/strict';
import test from 'node:test';
import { StructuralKey } from '../../packages/engine/src/runtime/structural-key.js';
import { immutableData } from '../../packages/engine/src/runtime/immutable-data.js';
import { canonical } from '../../packages/engine/src/runtime/model.js';

test('structural keys match canonical equality, including property order, missing values and type boundaries', () => {
  const keys = new StructuralKey();
  const samples: unknown[] = [null, undefined, false, true, 0, -0, NaN, Infinity, 1, '1', '', [], {},
    [null], [undefined], { a: undefined }, { a: null }, { a: 1, b: 2 }, { b: 2, a: 1 },
    ['a:b', 'c'], ['a', 'b:c'], { 'a,b': 2 }, { a: 'b:2' }];
  for (let i = 0; i < 200; i++) samples.push({ b: [i % 5, String(i % 7)], a: { value: i % 11 } });
  samples.push(...samples.map(s => immutableData(s)));
  const encoded = new Map<string, number>(), ids = new Map<number, string>();
  for (const sample of samples) {
    const expected = canonical(sample), actual = keys.key(sample);
    if (encoded.has(expected)) assert.equal(actual, encoded.get(expected));
    if (ids.has(actual)) assert.equal(expected, ids.get(actual));
    encoded.set(expected, actual); ids.set(actual, expected);
  }
});

test('only immutable objects are memoized; nested mutations get new keys and old snapshots remain stable', () => {
  const keys = new StructuralKey(), value = { a: [1, 2] }, snapshot = immutableData(value);
  const first = keys.key(value);
  assert.equal(keys.key(snapshot), first);
  value.a[0] = 3;
  assert.notEqual(keys.key(value), first);
  assert.equal(keys.key(snapshot), first);
  assert.equal(keys.key({ a: [1, 2] }), first);
});
