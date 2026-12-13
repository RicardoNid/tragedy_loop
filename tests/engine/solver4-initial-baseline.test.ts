import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { Solver4, compileSetup, executeSetup, dependencyPlans } from '../../packages/engine/src/solver4/index.js';
import { serializeBranch } from '../../packages/engine/src/solver4/compiler.js';
import type { DeductionRuntime } from '../../packages/engine/src/solver4/runtime.js';
import { setupCases, setupEvidence } from '../../scripts/engine/solver4-setup-cases.js';

function opening(module: 'FS' | 'BTX' = 'FS', anniversary = false) {
  const view = setupCases().find(c => c.view.module === module && c.view.anniversary === anniversary && c.view.characters.length === 6)!.view;
  view.incidents = [];
  return view;
}
const internal = (s: Solver4) => s as unknown as {
  current: Pick<DeductionRuntime, 'executions'> & { causalScope?: unknown };
  ruleArchive: Map<string, { plans?: unknown }>;
};
function logical(s: Solver4) {
  const v = s.snapshot();
  return { candidates: v.candidates, relation: v.relations.at(-1)?.proposition, status: v.status };
}

test('initial baseline retains native joint constraints without execution proofs or causal history', () => {
  for (const module of ['FS', 'BTX'] as const) for (const anniversary of [false, true]) {
    const pack = compileOfficial(module, anniversary), view = opening(module, anniversary);
    const s = new Solver4(pack, view), state = internal(s), v = s.snapshot();
    const baseline = v.conclusions.filter(c => c.active && c.proposition.kind === 'baseline');
    assert.equal(baseline.length, 1);
    assert.ok(!v.conclusions.some(c => ['step', 'factor'].includes(c.proposition.kind)));
    assert.equal(state.current.executions.length, 0);
    assert.equal(state.current.causalScope, undefined);
    assert.ok([...state.ruleArchive.values()].every(a => !a.plans));
    assert.deepEqual(s.sourceTrace(), []);
    s.refine(1);
    assert.equal(state.current.causalScope, undefined, 'read-only opening access must not create history');
    const native = executeSetup(compileSetup(pack, view)).filter(p => p.active).map(serializeBranch);
    assert.deepEqual(v.relations.at(-1)!.proposition, { kind: 'relation', branches: native, clauses: [] });
    assert.ok(native.every(b => b.factors.length > 0));
    const support = v.supports.find(p => p.conclusion === baseline[0]!.id && p.valid)!;
    assert.deepEqual(new Set(support.dependencies.map(d => d.kind)), new Set(['rules', 'record', 'domain', 'assumption']));
    const inferences = s.inferenceRules().filter(i => support.inferences?.includes(i.id));
    assert.deepEqual(inferences.map(i => i.rule.kind), ['setup', 'hypothesis']);
    assert.deepEqual(inferences.find(i => i.rule.kind === 'setup')!.rule, compileSetup(pack, view));
  }
});

test('opening hypotheses retain quota correlations and can retract a contradiction without proof replay', () => {
  const s = new Solver4(compileOfficial('FS'), opening()), before = logical(s);
  assert.equal(s.compatible([{ key: 'identity:c0', value: '传谣人' }, { key: 'identity:c1', value: '传谣人' }]), 'excluded');
  s.setHypotheses([{ key: 'identity:c0', value: '传谣人' }]);
  assert.equal(s.snapshot().candidates['identity:c1']!['传谣人'], 'excluded');
  s.setHypotheses([{ key: 'identity:c0', value: '传谣人' }, { key: 'identity:c1', value: '传谣人' }]);
  assert.equal(s.snapshot().status, 'contradiction');
  s.setHypotheses([]);
  assert.deepEqual(logical(s), before);
  assert.equal(internal(s).current.executions.length, 0);
  assert.equal(internal(s).current.causalScope, undefined);
});

test('only complete real evidence starts inference and extends the saved baseline', () => {
  const s = new Solver4(compileOfficial('FS'), opening());
  const baseline = s.snapshot().conclusions.find(c => c.proposition.kind === 'baseline')!;
  const records = setupEvidence().slice(0, 2).map(o => ({ ...o, phase: 'day-end' as const, simultaneousGroup: 1, simultaneousSize: 2 }));
  s.append([records[0]!]);
  assert.equal(s.snapshot().through, 0);
  assert.equal(internal(s).current.causalScope, undefined);
  assert.equal(internal(s).current.executions.length, 0);
  s.append([records[1]!]);
  assert.ok(internal(s).current.causalScope);
  assert.ok(internal(s).current.executions.length > 0);
  assert.ok(internal(s).current.executions.every(e => e.through === 2));
  const step = s.snapshot().conclusions.find(c => c.proposition.kind === 'step')!;
  assert.equal(step.proposition.kind === 'step' && step.proposition.previous, baseline.id);
  assert.deepEqual(logical(s), logical(s.reconstruct()));
});

test('lazy rule inventories preserve versioned native provenance and caller isolation', () => {
  const pack = compileOfficial('FS'), s = new Solver4(pack, opening()), before = logical(s);
  assert.deepEqual(s.sourceRules(), [...dependencyPlans(pack).values()]);
  assert.deepEqual(logical(s), before);
  assert.equal(internal(s).current.causalScope, undefined);
  const old = s.snapshot().conclusions.find(c => c.proposition.kind === 'baseline')!.id;
  s.replaceRules(structuredClone(pack));
  assert.equal(s.snapshot().conclusions.find(c => c.id === old)!.active, false);
  assert.equal([...internal(s).ruleArchive.values()].at(-1)!.plans, undefined);
  const archive = s.rules();
  assert.equal(archive.length, 2);
  assert.deepEqual(archive[0]!.plans, archive[1]!.plans);
  archive[0]!.plans.length = 0;
  assert.ok(s.rules()[0]!.plans.length);
  assert.deepEqual(logical(s), before);
});
