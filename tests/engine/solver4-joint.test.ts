import assert from 'node:assert/strict';
import test from 'node:test';
import { ConstraintStore, relation, programConstraint } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import { JointSearch } from '../../packages/engine/src/solver4/joint-search.js';

function cycle(size: number) {
  const s = new ConstraintStore(new Map(Array.from({ length: size }, (_, i) => [String(i), new Set(['0', '1'])])));
  for (let i = 0; i < size; i++) s.add(relation('different:' + i, String(i), String((i + 1) % size), (a, b) => a !== b));
  return s;
}
test('joint refutation distinguishes propagation fixed points from complete arrangements', () => {
  for (const size of [3, 4, 5, 6, 7, 8]) {
    const s = cycle(size);
    assert.equal(s.propagate(), true);
    const before = [...s.domains].map(([k, v]) => [k, [...v]]);
    let journal = 0;
    s.onInference = () => journal++;
    const search = new JointSearch(s);
    assert.equal(search.advance(100, 0).reason, 'time-limit');
    assert.equal(search.advance(0).status, 'unknown');
    let result = search.advance(1);
    while (!result.complete) result = search.advance(1);
    assert.equal(result.status, size % 2 ? 'excluded' : 'bound-witness');
    assert.equal(journal, 0);
    assert.deepEqual([...s.domains].map(([k, v]) => [k, [...v]]), before);
    assert.deepEqual(result.status, new JointSearch(s).advance(100).status);
    if (result.witness) for (let i = 0; i < size; i++) assert.notEqual(result.witness[String(i)], result.witness[String((i + 1) % size)]);
  }
});
test('uncompiled factors cannot manufacture a witness; snapshots are owned', () => {
  const s = cycle(4);
  s.add({ name: 'unknown', reads: [], revise() {} });
  const search = new JointSearch(s);
  s.narrow('0', []);
  assert.equal(search.advance(100).status, 'unknown');
  assert.throws(() => search.advance(-1));
});

test('bounded search agrees with exhaustive singleton evaluation of mixed constraints', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const source = new ConstraintStore(new Map(['a', 'b', 'c', 'd'].map(k => [k, new Set(['0', '1'])])));
    source.add(programConstraint('count', { kind: 'cardinality', keys: ['a', 'b', 'c', 'd'], value: '1', min: seed % 3, max: 2 + seed % 2 }));
    source.add(programConstraint('conditional', { kind: 'conditional-cardinality', key: 'a', keys: ['c', 'd'], value: '1', modes: { '0': 'required', '1': seed % 2 ? 'free' : 'forbidden' } }));
    source.add(relation('pair', 'b', 'c', (a, b) => seed % 2 ? a !== b : a === b));
    if (seed % 3 === 0) source.add(programConstraint('slots', { kind: 'allocation', keys: ['a', 'b', 'c', 'd'], slots: ['0', '0', '1', '1'], faces: {}, exact: true }));
    if (seed % 5 === 0) source.add(programConstraint('copy', { kind: 'copy', key: 'a', target: 'b', choices: { '0': 'c', '1': 'd' }, faces: {} }));
    let witnesses = 0;
    for (let mask = 0; mask < 16; mask++) {
      const fixed = source.clone({ checks: 0, removed: 0, branches: 0 });
      for (const [i, key] of ['a', 'b', 'c', 'd'].entries()) fixed.narrow(key, [String((mask >> i) & 1)]);
      if (fixed.propagate(true)) witnesses++;
    }
    const search = new JointSearch(source), before = [...source.domains].map(([k, v]) => [k, [...v]]);
    const result = search.advance(100);
    assert.equal(result.status, witnesses ? 'bound-witness' : 'excluded', String(seed));
    assert.deepEqual([...source.domains].map(([k, v]) => [k, [...v]]), before);
  }
});

test('depth exhaustion remains unknown and private alternative variables receive a joint check', () => {
  const source = new ConstraintStore(new Map(Array.from({ length: 70 }, (_, i) => [String(i), new Set(['0', '1'])])));
  const search = new JointSearch(source), result = search.advance(4096);
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'search-limit');
  assert.equal(search.advance(4096).work, 0);
  const small = new ConstraintStore(new Map([['x', new Set(['0'])]]));
  small.add(programConstraint('private', { kind: 'alternatives', keys: ['x'], branches: [{ domains: { hidden: ['a', 'b'] }, programs: [] }] }));
  assert.equal(new JointSearch(small).advance(100).status, 'bound-witness');
  const odd = cycle(3);
  small.add(programConstraint('private-contradiction', { kind: 'alternatives', keys: ['x'], branches: [{
    domains: Object.fromEntries([...odd.domains].map(([k, v]) => [k, [...v]])),
    programs: odd.constraints.map(c => c.program as import('../../packages/engine/src/runtime/knowledge-program.js').ConstraintProgram),
  }] }));
  const nested = new JointSearch(small);
  let checked = nested.advance(1);
  while (!checked.complete) checked = nested.advance(1);
  assert.equal(checked.status, 'excluded');
});
