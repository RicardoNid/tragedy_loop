import assert from 'node:assert/strict';
import test from 'node:test';
import { ConclusionStore } from '../../packages/engine/src/solver4/proof-store.js';
import type { Solver4Dependency, Solver4Proposition } from '../../packages/contracts/src/solver4.js';

test('dependency key caching detaches mutable callers and retains distinct versions', () => {
  const graph = new ConclusionStore();
  const evidence: Solver4Dependency = { kind: 'record', id: '7', version: 'first' };
  const claim = (value: string): Solver4Proposition => ({ kind: 'candidate', key: 'identity:c0', value, judgment: 'excluded' });
  const proof = () => ({ dependencies: [evidence], rules: [], binding: {
    observer: 'protagonists' as const, through: 7, producer: 'settlement' as const, subjects: ['c0'],
  } });
  graph.set(evidence);
  const first = graph.add(claim('a'), proof());
  const same = graph.add(claim('b'), proof());
  const retained = graph.snapshot();
  evidence.version = 'second';
  const second = graph.add(claim('c'), proof());
  assert.ok(graph.active(first));
  assert.ok(graph.active(same));
  assert.equal(graph.active(second), false);
  graph.set(evidence);
  assert.equal(graph.active(first), false);
  assert.equal(graph.active(same), false);
  assert.ok(graph.active(second));
  assert.deepEqual(retained.supports.map(p => p.dependencies[0]!.version), ['first', 'first']);
  assert.ok(retained.supports.every(p => p.valid));
  assert.deepEqual(graph.snapshot().supports.map(p => p.dependencies[0]!.version), ['first', 'first', 'second']);
});

test('dependency keys keep kinds and JSON-sensitive identifiers distinct', () => {
  const graph = new ConclusionStore();
  const evidence: Solver4Dependency[] = [
    { kind: 'record', id: 'a:b"\\c', version: '1' },
    { kind: 'coverage', id: 'a:b"\\c', version: '1' },
    { kind: 'record', id: 'a:b"\\c:next', version: '1' },
  ];
  const ids = evidence.map((d, i) => {
    graph.set(d);
    return graph.add({ kind: 'candidate', key: 'identity:c0', value: String(i), judgment: 'excluded' }, {
      dependencies: [d], rules: [], binding: {
        observer: 'protagonists', through: 1, producer: 'settlement', subjects: [],
      },
    });
  });
  graph.set({ kind: 'coverage', id: evidence[1]!.id });
  assert.deepEqual(ids.map(id => graph.active(id)), [true, false, true]);
  graph.set({ kind: 'record', id: evidence[0]!.id });
  assert.deepEqual(ids.map(id => graph.active(id)), [false, false, true]);
  graph.set(evidence[0]!);
  assert.deepEqual(ids.map(id => graph.active(id)), [true, false, true]);
});
