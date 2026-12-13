import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareRuns, profiler, stageProfile, json, tryPublish } from '../../scripts/engine/solver14-parallel-common.js';
import { makeCase, probesFor } from '../../scripts/engine/solver14-parallel-worker.js';
import { isolated, timeoutReason } from '../../scripts/engine/solver14-parallel.js';

test('same marginals cannot conceal a different joint relation or plot combination', () => {
  const point = { batch: 2, through: 8, from: 3, refined: true, scope: { category: 'day-end' }, candidates: { 'identity:c0': ['平民', '杀人狂'] },
    probes: [{ literals: [{ key: 'identity:c0', value: '杀人狂' }, { key: 'rule:X', value: '因果线' }], result: { judgment: 'excluded' } }],
    plotBranches: ['A'], truthExcluded: [], coverage: {}, evidence: 'one' };
  const one = { points: [point], measurements: [] }, four = { points: [{ ...point, probes: [{ ...point.probes[0], result: { judgment: 'not-ruled-out' } }], plotBranches: ['B'] }], measurements: [] };
  const result = compareRuns(one, four);
  assert.equal(result.differences.length, 1); assert.equal(result.differences[0].marginals.length, 0);
  assert.equal(result.differences[0].joint.length, 1); assert.deepEqual(result.differences[0].plotBranches, { only1: ['A'], only4: ['B'] });
  assert.equal(compareRuns(one, { points: [], measurements: [] }).missing.length, 1);
});
test('random FS/BTX paths reject excluded characters and include cross-field implication probes', () => {
  for (const index of [0, 3, 6, 9, 12, 15]) {
    const c = makeCase(index, 20261205);
    assert.ok(['FS', 'BTX'].includes(c.setup.module));
    assert.ok(c.setup.characters.every(x => !['神灵', '转校生'].includes(x.character)));
    assert.equal(c.replay, 'replayed');
    const probes = probesFor(c, 2);
    assert.deepEqual(probes, probesFor(c, 2)); assert.equal(probes.length, 18);
    for (const family of ['identity:', 'rule:', 'culprit:']) assert.ok(probes.some(p => p.some(l => l.key.startsWith(family) && l.negated)));
    assert.ok(probes.some(p => p.length === 3 && p.some(l => l.key.startsWith('culprit:'))));
  }
});
test('nested profiling does not double count child duration as exclusive time', () => {
  class Example { outer() { this.inner(); } inner() { for (let i = 0; i < 20000; i++) Math.sqrt(i); } }
  const p = profiler(() => {}); p.wrap(Example.prototype, ['outer', 'inner'], 'example'); p.start(); new Example().outer();
  const clocks = p.stop(), outer = clocks.find(c => c.name === 'example.outer')!, inner = clocks.find(c => c.name === 'example.inner')!;
  assert.equal(outer.calls, 1); assert.ok(Math.abs(outer.exclusiveMs + inner.inclusiveMs - outer.inclusiveMs) < .001); p.restore();
});
test('phase shares use the whole phase denominator and keep mixed input distinct', () => {
  const rows = [
    { name: 'append', scope: { category: 'day-end' }, ms: 8, cpuMs: 6, methods: [{ name: 'a', exclusiveMs: 4 }] },
    { name: 'snapshot', scope: { category: 'day-end' }, ms: 2, cpuMs: 1, methods: [] },
    { name: 'append', scope: { category: 'mixed' }, ms: 20, cpuMs: 10, methods: [] },
    { name: 'evidence', scope: { category: 'day-end' }, ms: 1000, cpuMs: 1000, methods: [] },
  ];
  const stages = stageProfile(rows);
  assert.equal(stages.length, 2); assert.equal(stages[0].totalMs, 10);
  assert.equal(stages[0].methods[0].phaseShare, .4); assert.equal(stages[0].operations[0].share, .8);
});
test('external watchdog terminates a synchronous hang and retains previous checkpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'solver14-watchdog-'));
  try {
    const limits = { stageMs: 250, pathMs: 10000, startupMs: 5000, heapMb: 128 };
    assert.equal(timeoutReason(1000, 999, false, limits), undefined);
    const result = await isolated(fileURLToPath(new URL('./fixtures/solver14-parallel-child.mjs', import.meta.url)), [], join(dir, 'result'), limits, () => undefined);
    assert.equal(result.status, 'step-timeout'); assert.equal(result.points.length, 1); assert.equal(result.stage.name, 'blocked-append');
    assert.ok(result.interrupted.minimumMs >= 250); assert.ok(result.durationMs < 9000);
  } finally { rmSync(dir, { recursive: true }); }
});
test('Chinese relation names survive UTF-8 pipe chunk boundaries without false differences', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'solver14-utf8-'));
  try {
    const result = await isolated(fileURLToPath(new URL('./fixtures/solver14-parallel-child.mjs', import.meta.url)), ['utf8'], join(dir, 'result'),
      { stageMs: 1000, pathMs: 10000, startupMs: 5000, heapMb: 128 }, () => undefined);
    assert.equal(result.status, 'complete'); assert.equal(result.points[0].name, '巨大定时炸弹X');
  } finally { rmSync(dir, { recursive: true }); }
});
test('atomic JSON retries a locked Windows destination and preserves the last good state on persistent failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solver14-publication-')), file = join(dir, 'status.json');
  try {
    json(file, { sequence: 1 }); let attempts = 0;
    json(file, { sequence: 2 }, (source, destination) => {
      if (++attempts < 4) { assert.equal(JSON.parse(readFileSync(file, 'utf8')).sequence, 1); throw Object.assign(Error('reader holds file'), { code: 'EPERM' }); }
      renameSync(source, destination);
    });
    assert.equal(attempts, 4); assert.equal(JSON.parse(readFileSync(file, 'utf8')).sequence, 2);
    let failure: unknown;
    const success = tryPublish(() => json(file, { sequence: 3 }, () => { throw Object.assign(Error('persistent lock'), { code: 'EPERM' }); }), e => { failure = e; });
    assert.equal(success, false); assert.ok(failure); assert.equal(JSON.parse(readFileSync(file, 'utf8')).sequence, 2);
    assert.deepEqual(readdirSync(dir), ['status.json']);
    assert.equal(tryPublish(() => json(file, { sequence: 4 }), () => assert.fail()), true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).sequence, 4);
  } finally { rmSync(dir, { recursive: true }); }
});
