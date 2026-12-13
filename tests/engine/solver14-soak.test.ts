import assert from 'node:assert/strict';
import test from 'node:test';
import {
  comparePerformance,
  evidenceThrough,
  generationOutcomes,
  runProcess,
  type MeasuredRun,
} from '../../scripts/engine/solver14-soak.js';

test('campaign deadline is separate from generation errors and timeouts', () => {
  assert.deepEqual(generationOutcomes(['complete', 'deadline', 'timeout', 'error']
    .map(status => ({ generated: { status } }))),
  { generationFailures: 2, generationDeadlineStops: 1 });
  assert.deepEqual(generationOutcomes([{ generated: { status: 'deadline' } }]),
    { generationFailures: 0, generationDeadlineStops: 1 });
});

test('correctness evidence retains its public prefix even if construction or candidate differences occur earlier', () => {
  assert.equal(evidenceThrough([24, undefined], [0, 10], 81), 24);
  assert.equal(evidenceThrough([], [undefined, 45], 81), 45);
  assert.equal(evidenceThrough([], [], 81), 81);
});

function run(ms: number, through = 3): MeasuredRun {
  return {
    solver: '',
    status: 'complete',
    durationMs: ms,
    mode: 'incremental',
    budgets: { perStageMs: 1000, perPathMs: 1000 },
    stages: [],
    checkpoints: [
      {
        through,
        phase: 'day-end',
        loop: 1,
        day: 1,
        elapsedMs: ms,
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
    measurements: [{ name: 'append-local', through, refined: false, ms, cpuMs: ms / 2 }],
  };
}
test('performance compares only shared completed checkpoints and excludes witness validation', () => {
  assert.equal(comparePerformance(run(5), run(500, 4)).length, 0);
  const a = run(5),
    b = run(500);
  a.measurements.push({
    name: 'joint-validation',
    through: 3,
    refined: false,
    ms: 1000,
    cpuMs: 500,
  });
  b.measurements.push({ name: 'joint-validation', through: 3, refined: false, ms: 1, cpuMs: 1 });
  const speed = comparePerformance(a, b);
  assert.equal(speed.length, 1);
  assert.equal(speed[0]!.slower, '4');
  assert.equal(speed[0]!.significant, true);
  assert.equal(comparePerformance(run(0.01), run(1))[0]!.significant, false);
  assert.equal(comparePerformance(run(900), run(1000))[0]!.significant, false);
});
test('the solve watchdog does not overwrite done while waiting for a clean child exit', async () => {
  const code =
    "process.stdout.write(JSON.stringify({type:'stage',name:'snapshot',through:0})+'\\n'+JSON.stringify({type:'done'})+'\\n');setTimeout(()=>{},500)";
  const result = await runProcess(
    ['--eval', code],
    'fixture',
    'test',
    { perStageMs: 400, perPathMs: 10000 },
    Date.now() + 10000,
  );
  assert.equal(result.status, 'complete', result.error);
  assert.ok(result.durationMs >= 500);
});
test('unfinished work is timed out and its checkpoint prefix remains available', async () => {
  const code =
    "process.stdout.write(JSON.stringify({type:'stage',name:'append-local',through:5})+'\\n');setTimeout(()=>{},10000)";
  const result = await runProcess(
    ['--eval', code],
    'fixture',
    'test',
    { perStageMs: 400, perPathMs: 10000 },
    Date.now() + 10000,
  );
  assert.equal(result.status, 'timeout');
  assert.equal(result.stage?.through, 5);
});
