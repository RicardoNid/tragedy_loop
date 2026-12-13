import assert from 'node:assert/strict';
import test from 'node:test';
import type { Observation } from '../../packages/contracts/src/game.js';
import { compareFingerprints, digest, fingerprintParts, outcomeCoverage, treeHasher } from '../../scripts/engine/solver14-reliability-audit.js';
const row = (o: Partial<Observation>): Observation => ({ sequence: 1, loop: 1, day: 1, phase: 'loop-end', type: 'boundary', data: {}, ...o });
const finish = (phase: 'loop-end' | 'final-guess') => [
  row({ phase: 'finished', completion: { scope: 'window', loop: 1, day: 1, phase, interrupted: false } }),
  row({ sequence: 2, phase: 'finished', type: 'victory', data: { winner: 'protagonists' } }),
];
test('coverage separates loop escape from a final-guess protagonist victory', () => {
  assert.equal(outcomeCoverage(finish('loop-end')).escapedLoop, true);
  assert.equal(outcomeCoverage(finish('final-guess')).escapedLoop, false);
  assert.equal(outcomeCoverage(finish('final-guess')).finalGuess, true);
});
test('failure count is per loop and an earlier failed loop does not hide a later escape', () => {
  const failure = row({ type: 'failure', data: { result: 'protagonist-failure' } });
  const death = row({ type: 'failure', data: { result: 'protagonist-death' } });
  const result = outcomeCoverage([failure, death, ...finish('loop-end').map(o => ({ ...o, loop: 2 }))]);
  assert.deepEqual(result.failureLoops, [1]);
  assert.equal(result.failureAnnouncements.length, 2);
  assert.equal(result.escapedLoop, true);
  assert.equal(outcomeCoverage([failure, ...finish('loop-end')]).escapedLoop, false);
});
test('streamed proof digest ignores key insertion order but preserves array values and order', () => {
  assert.equal(digest({ a: 1, b: [2, null], c: undefined }), digest({ b: [2, null], a: 1 }));
  assert.notEqual(digest({ a: [1, 2] }), digest({ a: [2, 1] }));
  assert.notEqual(digest({ candidates: 1, relations: 2 }), digest({ candidates: 1, relations: 3 }));
  const long = 'x'.repeat(70000);
  assert.equal(digest({ b: long, a: 1 }), digest({ a: 1, b: long }));
  const parts = { conclusions: [{ a: 1, b: undefined }], sourceTrace: [long], candidates: { b: ['2'], a: ['1'] } };
  const onePass = fingerprintParts(parts);
  assert.equal(onePass.sha256, digest(parts));
  for (const [key, value] of Object.entries(parts)) assert.equal(onePass.components[key], digest(value));
});
test('proof comparison catches a transient joint difference despite an identical endpoint', () => {
  const before = { caseSha256: 'input', through: 2, work: 0, inputMode: 'groups', sha256: 'same-endpoint',
    components: { relations: 'last' }, checkpoints: [
      { through: 1, sha256: 'old-step', components: { candidates: 'same', relations: 'old' } },
      { through: 2, sha256: 'same-endpoint', components: { relations: 'last' } },
    ] };
  const after = structuredClone(before);
  after.checkpoints[0]!.sha256 = 'new-step';
  after.checkpoints[0]!.components.relations = 'new';
  const compared = compareFingerprints(before, after);
  assert.equal(compared.identical, false);
  assert.equal(compared.firstDifferentThrough, 1);
  assert.deepEqual(compared.firstDifferentComponents, ['relations']);
  assert.throws(() => compareFingerprints(before, { ...after, work: 64 }), /different input/);
  assert.throws(() => compareFingerprints(before, { ...after, checkpoints: [] }), /checkpoints differ/);
  assert.throws(() => compareFingerprints(before, { status: 'running' }), /incomplete/);
  assert.throws(() => compareFingerprints(before, { ...before, hashAlgorithm: 'content-tree-sha256-v1' }), /hash algorithms/);
});
test('tree hashing preserves content across sharing and invalidates mutable descendants', () => {
  const hash = treeHasher(), item = Object.freeze({ values: Object.freeze([1, 2]) });
  const shared = hash({ one: item, two: item });
  assert.equal(shared.sha256, hash({ two: { values: [1, 2] }, one: { values: [1, 2] } }).sha256);
  const child = { value: 1 }, wrapper = Object.freeze({ child });
  const before = hash({ wrapper });
  child.value = 2;
  assert.notEqual(before.sha256, hash({ wrapper }).sha256);
  assert.notEqual(hash({ items: [1, 2] }).sha256, hash({ items: [2, 1] }).sha256);
});
