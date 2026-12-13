import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeBranch } from '../../packages/engine/src/solver4/compiler.js';
import { ConstraintStore, programConstraint } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';

test('factor snapshots share unchanged native programs and preserve old snapshots across upsert and input changes', () => {
  const profile = { id: 'p', y: '', x: [], identityCounts: {}, active: true,
    store: new ConstraintStore(new Map([['a', new Set(['x', 'y'])]])) } as Profile;
  profile.store.onInference = () => {};
  profile.store.add(programConstraint('gate', { kind: 'table', keys: ['a'], rows: [{ a: ['x', 'y'] }] }));
  const before = serializeBranch(profile), same = serializeBranch(profile);
  assert.equal(before.factors[0], same.factors[0]);
  profile.store.constraints[0]!.inputs = ['a', 'native-choice'];
  const rebound = serializeBranch(profile);
  assert.notEqual(before.factors[0], rebound.factors[0]);
  assert.deepEqual(before.factors[0]!.inputs, ['a']);
  profile.store.upsert(programConstraint('gate', { kind: 'table', keys: ['a'], rows: [{ a: ['y'] }] }));
  profile.store.propagate();
  const after = serializeBranch(profile);
  assert.deepEqual(after.domains.a, ['y']);
  assert.deepEqual(before.domains.a, ['x', 'y']);
  assert.deepEqual(before.factors[0]!.program, { kind: 'table', keys: ['a'], rows: [{ a: ['x', 'y'] }] });
  assert.notEqual(before.factors[0], after.factors[0]);
});

test('mutable external program edits are copied and cannot hide behind a cached factor', () => {
  const profile = { id: 'p', y: '', x: [], identityCounts: {}, active: true,
    store: new ConstraintStore(new Map([['a', new Set(['x', 'y'])]])) } as Profile;
  const constraint = programConstraint('gate', { kind: 'table', keys: ['a'], rows: [{ a: ['x', 'y'] }] });
  profile.store.add(constraint);
  const before = serializeBranch(profile);
  if (constraint.program?.kind !== 'table') throw Error('table required');
  constraint.program.rows[0]!.a = ['y'];
  const after = serializeBranch(profile);
  assert.notEqual(before.factors[0], after.factors[0]);
  assert.deepEqual(before.factors[0]!.program, { kind: 'table', keys: ['a'], rows: [{ a: ['x', 'y'] }] });
});
