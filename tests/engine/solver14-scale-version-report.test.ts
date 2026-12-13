import assert from 'node:assert/strict';
import test from 'node:test';
import type { MeasuredRun } from '../../scripts/engine/solver14-soak.js';
import { compareSavedScaleRuns } from '../../scripts/engine/solver14-scale-version-report.js';

function run(): MeasuredRun {
  return { solver: '4', status: 'complete', mode: 'windows', durationMs: 90,
    budgets: { perStageMs: 15000, perPathMs: 120000 }, stages: [],
    measurements: [{ name: 'append-local', through: 1, ms: 12, cpuMs: 10, refined: false }],
    checkpoints: [{ through: 1, phase: 'day-start', loop: 1, day: 1, elapsedMs: 30,
      status: 'consistent', complete: false, candidates: { role: ['b', 'a'] }, verified: {},
      truthExcluded: [], reasons: [], stats: {} }],
  };
}

test('partial prefixes do not manufacture timing or suffix semantic differences', () => {
  const a = run(), b = run();
  a.status = 'timeout';
  a.measurements!.push({ name: 'append-local', through: 2, ms: 25, cpuMs: 20, refined: false });
  b.measurements!.push({ name: 'append-local', through: 2, ms: 18, cpuMs: 15, refined: false });
  b.checkpoints.push({ ...b.checkpoints[0]!, through: 2 });
  const result = compareSavedScaleRuns(a, b);
  assert.equal(result.completedPathTiming, null);
  assert.equal(result.trueJoint.equal, null);
  assert.equal(result.sharedCheckpoints, 1);
  assert.equal(result.afterOnlyCheckpoints, 1);
  assert.equal(result.measuredSharedSteps, 1);
  assert.deepEqual(result.differences, []);
});

test('candidate sets ignore ordering while saved reason changes remain visible', () => {
  const a = run(), b = run();
  b.checkpoints[0]!.candidates.role = ['a', 'b'];
  assert.deepEqual(compareSavedScaleRuns(a, b).differences, []);
  b.checkpoints[0]!.candidates.role = ['a'];
  const difference = compareSavedScaleRuns(a, b).differences[0]!;
  assert.deepEqual(difference.fields, ['candidates']);
  assert.deepEqual(difference.candidateChanges, [{ key: 'role', onlyBefore: ['b'], onlyAfter: [] }]);
});

test('different budgets cannot be compared as matched samples', () => {
  const a = run(), b = run();
  b.budgets!.perStageMs = 30000;
  assert.throws(() => compareSavedScaleRuns(a, b), /Budgets changed/);
});
