import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, type Run } from '../../scripts/engine/solver14-campaign.js';
import type { Checkpoint } from '../../scripts/engine/solver14-worker.js';
function checkpoint(through: number, candidates: Record<string, string[]>, extra: Partial<Checkpoint> = {}): Checkpoint {
  return { through, phase: 'day-end', loop: 1, day: 1, elapsedMs: 0, status: 'consistent', complete: false,
    candidates, verified: {}, truthExcluded: [], reasons: [], stats: {}, refined: false, ...extra };
}
function run(...checkpoints: Checkpoint[]): Run {
  return { solver: '', status: 'complete', durationMs: 0, mode: 'windows', budgets: { perStageMs: 8000, perPathMs: 25000 }, stages: [], checkpoints };
}
test('cross-campaign compares only the same complete public prefix and refinement stage', () => {
  const a = run(checkpoint(1, { 'identity:a': ['平民'] }), checkpoint(3, { 'identity:a': ['主谋'] }));
  const b = run(checkpoint(1, { 'identity:a': ['平民'] }), checkpoint(2, { 'identity:a': ['平民'] }), checkpoint(3, {}, { refined: true }));
  const c = compare(a, b);
  assert.equal(c.equal, 1); assert.equal(c.different, 0); assert.equal(c.bothExact, 0);
});
test('unfinished candidate differences are not witnessed contradictions', () => {
  const a = run(checkpoint(5, { 'rule:Y': ['复仇的火种', '谋杀计划'] }));
  const b = run(checkpoint(5, { 'rule:Y': ['复仇的火种'] }));
  assert.equal(compare(a, b).different, 1); assert.equal(compare(a, b).witnessedConflict, 0);
  a.checkpoints[0]!.verified = { 'rule:Y': ['谋杀计划'] };
  assert.equal(compare(a, b).witnessedConflict, 1);
});
test('true joint rejection is reported even when every unary candidate agrees', () => {
  const c = { 'identity:a': ['平民', '主谋'], 'rule:Y': ['复仇的火种'] };
  const a = run(checkpoint(76, c), checkpoint(77, c));
  const b = run(checkpoint(76, c), checkpoint(77, c, { truthExcluded: ['joint-true-script'] }));
  const result = compare(a, b);
  assert.equal(result.equal, 2); assert.equal(result.firstTruthExclusion4?.through, 77);
  assert.equal(result.firstTruthExclusion1, undefined);
});
