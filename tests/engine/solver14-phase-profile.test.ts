import assert from 'node:assert/strict';
import test from 'node:test';
import { savedAppendPlan } from '../../scripts/engine/solver14-phase-profile.js';
import type { MeasuredRun } from '../../scripts/engine/solver14-soak.js';

const run = (status: MeasuredRun['status'], at: number): Pick<MeasuredRun, 'measurements' | 'stage' | 'status' | 'mode'> => ({
  status, mode: 'windows', stage: { name: 'append-local', through: at },
  measurements: [104, 124, 126].flatMap(through => ['append-local', 'snapshot'].map(name => ({ name, through, refined: false, ms: 10, cpuMs: 10 }))),
});
test('saved completed prefix and exact unfinished append remain distinct', () => {
  const saved = run('timeout', 133);
  assert.deepEqual(savedAppendPlan(saved, 133), { mode: 'windows', batches: [104, 124, 126, 133], from: 126, through: 133, originalTarget: 'unfinished-timeout', originalMeasurement: undefined });
  assert.equal(savedAppendPlan(saved, 126).originalTarget, 'completed');
  assert.throws(() => savedAppendPlan(saved, 130), /exact original unfinished/);
  assert.throws(() => savedAppendPlan(run('complete', 133), 133), /exact original unfinished/);
});
test('snapshot timeout cannot be relabeled as unfinished append and modes remain original', () => {
  const saved = run('timeout', 133); saved.stage = { name: 'snapshot', through: 133 };
  assert.throws(() => savedAppendPlan(saved, 133), /exact original unfinished/);
  saved.mode = 'incremental';
  assert.equal(savedAppendPlan(saved, 126).mode, 'incremental');
});
