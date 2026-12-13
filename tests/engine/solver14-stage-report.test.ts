import assert from 'node:assert/strict';
import test from 'node:test';
import type { GameSetup, Observation } from '../../packages/contracts/src/game.js';
import type { MeasuredRun } from '../../scripts/engine/solver14-soak.js';
import {
  attributeRun,
  inputScope,
  pairedSteps,
  scriptConfigurationKey,
} from '../../scripts/engine/solver14-stage-report.js';

test('supplemental generation seeds do not split an existing setup, but changed setups stay separate', () => {
  const setup: GameSetup = { module: 'MZ', anniversary: false, loops: 3, days: 6, y: '被封印的邪灵',
    x: [], characters: [], captain: 'p0', discussion: 'allowed', incidents: [] };
  const paths = [11, 22, 33].map((seed) => ({ script: 4, setup, seed, pathSeed: seed + 100003 }));
  assert.equal(new Set(paths.map((c) => scriptConfigurationKey('v5', c))).size, 1);
  assert.equal(new Set(paths.map((c) => c.pathSeed)).size, 3);
  const reordered = Object.fromEntries(Object.entries(setup).reverse()) as unknown as GameSetup;
  assert.equal(scriptConfigurationKey('v5', paths[0]!),
    scriptConfigurationKey('v5', { script: 4, setup: reordered }));
  assert.notEqual(scriptConfigurationKey('v5', paths[0]!),
    scriptConfigurationKey('v5', { script: 4, setup: { ...setup, days: 5 } }));
});

const boundary: Observation = {
  sequence: 1,
  loop: 1,
  day: 2,
  phase: 'day-start',
  type: 'boundary',
  data: { phase: 'day-start' },
  completion: { scope: 'window', loop: 1, day: 1, phase: 'day-end', interrupted: false },
};
const current: Observation = {
  sequence: 2,
  loop: 1,
  day: 2,
  phase: 'day-start',
  type: 'character',
  data: {},
};
function run(ms = 20): MeasuredRun {
  return {
    solver: '4',
    status: 'complete',
    mode: 'incremental',
    durationMs: 100,
    budgets: { perStageMs: 1000, perPathMs: 5000 },
    stages: [],
    measurements: [{ name: 'append-local', through: 1, refined: false, ms, cpuMs: ms }],
    checkpoints: [
      {
        through: 1,
        phase: 'day-start',
        loop: 1,
        day: 2,
        elapsedMs: 10,
        status: 'consistent',
        complete: false,
        candidates: {},
        verified: {},
        truthExcluded: [],
        reasons: [],
        stats: {},
        refined: false,
      },
    ],
  };
}

test('phase transition is attributed to its completed window, preserving the entered window', () => {
  const scope = inputScope([boundary], 0, 1);
  assert.equal(scope.category, 'day-end');
  assert.deepEqual(scope.windows, [{ loop: 1, day: 1, phase: 'day-end' }]);
  assert.deepEqual(scope.transitions[0]?.to, { loop: 1, day: 2, phase: 'day-start' });
});

test('mixed windows are never labeled solely with the last phase, including repeated phases on different days', () => {
  assert.equal(inputScope([boundary, current], 0, 2).category, 'mixed');
  assert.equal(
    inputScope([boundary, { ...boundary, completion: { ...boundary.completion!, day: 2 } }], 0, 2)
      .category,
    'mixed',
  );
});

test('construction and terminal history operations remain separate from the seven phases', () => {
  const r = run();
  r.measurements = ['construct', 'snapshot', 'bounded-refinement', 'joint-validation'].map(
    (name) => ({ name, through: 1, refined: false, ms: 1, cpuMs: 1 }),
  );
  const a = attributeRun({ history: [boundary] }, r);
  assert.deepEqual(
    a.steps.map((s) => s.attribution),
    ['initialization', 'whole-history', 'whole-history', 'whole-history'],
  );
  assert.ok(a.steps.every((s) => s.category !== 'day-end'));
});

test('pending timeout has an input window and a lower bound, but no measured duration', () => {
  const r = run();
  r.status = 'timeout';
  r.error = 'stage exceeded 1000 ms';
  r.stage = { name: 'append-local', through: 2 };
  const a = attributeRun({ history: [boundary, current] }, r);
  assert.equal(a.steps.length, 1);
  assert.equal(a.interrupted?.from, 1);
  assert.equal(a.interrupted?.category, 'day-start');
  assert.equal(a.interrupted?.durationMs, null);
  assert.equal(a.interrupted?.minimumMs, 1000);
  r.error = 'path exceeded 5000 ms';
  assert.equal(attributeRun({ history: [boundary, current] }, r).interrupted?.minimumMs, null);
});

test('completed measurement is retained if failure follows; it is not counted as a pending timeout', () => {
  const r = run();
  r.status = 'error';
  r.stage = { name: 'append-local', through: 1 };
  assert.equal(attributeRun({ history: [boundary] }, r).interrupted, null);
});

test('speed gaps require identical input range, shared checkpoints and both ratio and absolute thresholds', () => {
  const a = attributeRun({ history: [boundary] }, run(20)).steps;
  const b = attributeRun({ history: [boundary] }, run(200)).steps;
  assert.equal(pairedSteps(a, b)[0]?.fourSignificantlySlower, true);
  assert.equal(pairedSteps(a, [{ ...b[0]!, from: 1 }]).length, 0);
  assert.equal(pairedSteps(a, [{ ...b[0]!, checkpointComplete: false }]).length, 0);
  assert.equal(
    pairedSteps(a, attributeRun({ history: [boundary] }, run(60)).steps)[0]
      ?.fourSignificantlySlower,
    false,
  );
});
