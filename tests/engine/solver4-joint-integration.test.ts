import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { Solver4 } from '../../packages/engine/src/solver4/session.js';
import { compileSetup, executeSetup } from '../../packages/engine/src/solver4/compiler.js';
import { replayJoint, JointSearch, JointRefiner } from '../../packages/engine/src/solver4/joint-search.js';
import { ConstraintStore, relation, programConstraint } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import { initialState, validateSetup } from '../../packages/engine/src/runtime/setup.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import type { GameSetup, Observation } from '../../packages/contracts/src/game.js';
import { setupCases } from '../../scripts/engine/solver4-setup-cases.js';

// Synthetic combinations of existing RulePack declarations, not new rules in
// the solver. The forward setup validator is the independent assignment oracle.
function fixture(triangle: boolean) {
  const pack = structuredClone(compileOfficial('FS'));
  pack.plots = Object.fromEntries(Object.entries(pack.plots).filter(([k]) => ['谋杀计划', '流言四起'].includes(k)));
  pack.plots['流言四起']!.identities = {};
  const roles = ['关键人物', '杀手', '主谋', '平民'];
  pack.setupRules.oppositeAttributes = (triangle ? [[0, 1], [1, 2], [0, 2]] : [[0, 1], [1, 2]]).map(([a, b]) => ({
    plot: '流言四起', identities: [roles[a!]!, roles[b!]!], groups: [['男性', '少年'], ['女性', '少女']], except: [],
  }));
  const setup: GameSetup = { module: 'FS', anniversary: false, loops: 2, days: 2,
    captain: 'p0', discussion: 'allowed', y: '谋杀计划', x: ['流言四起'], incidents: [],
    characters: ['男学生', '女学生', '刑警', '大小姐'].map((character, i) => ({ id: String(i), character, identity: roles[i]! })) };
  // The opening is public and identical for both rule combinations.
  const state = initialState(compileOfficial('FS'), { ...setup, x: ['流言四起'],
    characters: setup.characters.map((c, i) => ({ ...c, identity: ['关键人物', '杀手', '主谋', '传谣人'][i]! })) });
  state.phase = 'discussion';
  return { pack, setup, opening: initialPlacementView(state), roles };
}
function permutations<T>(xs: T[]): T[][] {
  return xs.length ? xs.flatMap((x, i) => permutations(xs.filter((_, j) => i !== j)).map(rest => [x, ...rest])) : [[]];
}
function finish(s: Solver4) {
  for (let i = 0; i < 100 && s.snapshot().coverage.joint?.status === 'pending'; i++) s.refine(128);
  assert.notEqual(s.snapshot().coverage.joint?.status, 'pending');
}
for (const triangle of [false, true]) test(`native declaration conjunction matches forward assignments: triangle=${triangle}`, () => {
  const { pack, setup, opening, roles } = fixture(triangle);
  const valid = permutations(roles).filter(values => !validateSetup(pack, { ...setup,
    characters: setup.characters.map((c, i) => ({ ...c, identity: values[i]! })) }).length);
  assert.equal(valid.length > 0, !triangle);
  assert.ok(executeSetup(compileSetup(pack, opening)).some(p => p.active), 'local propagation retains both inputs');
  const s = new Solver4(pack, opening, 'protagonists', { jointWorkLimit: 0 });
  assert.equal(s.snapshot().status, 'consistent');
  assert.equal(s.checkJoint([], 0).status, 'not-ruled-out');
  const query = s.beginJointCheck([]);
  let result = query.advance(1);
  for (let i = 0; i < 100 && !result.complete; i++) result = query.advance(1);
  assert.equal(result.status, triangle ? 'excluded' : 'not-ruled-out');
  finish(s);
  assert.equal(s.snapshot().status, triangle ? 'contradiction' : 'consistent');
  for (const values of valid) assert.notEqual(s.checkJoint(values.map((value, i) => ({ key: 'identity:' + i, value }))).status, 'excluded');
  if (triangle) {
    const proofs = s.inferenceRules().flatMap(i => i.rule.kind === 'constraint' && i.rule.name.startsWith('joint-refutation:') ? [i.rule] : []);
    assert.ok(proofs.length);
    for (const proof of proofs) {
      const origin = proof.origin as { basis: JointSearch['basis'] };
      assert.equal(replayJoint(JSON.parse(JSON.stringify(origin.basis))).status, 'excluded');
    }
    const old = s.snapshot().conclusions.filter(c => c.active && c.proposition.kind === 'contradiction').map(c => c.id);
    s.replaceRules(fixture(false).pack); finish(s);
    assert.equal(s.snapshot().status, 'consistent');
    assert.ok(s.snapshot().conclusions.filter(c => old.includes(c.id)).every(c => !c.active));
  }
});

test('failed literal pruning preserves correlations and produces replayable evidence', () => {
  const s = new ConstraintStore(new Map(['gate', 'a', 'b', 'c'].map(k => [k, new Set(['0', '1'])])));
  for (const [a, b] of [['a', 'b'], ['b', 'c']]) s.add(relation(a! + b!, a!, b!, (x, y) => x !== y));
  s.add(programConstraint('gate', { kind: 'table', keys: ['gate', 'a', 'c'], rows: [
    { gate: ['0'] }, { gate: ['1'], a: ['0'], c: ['1'] }, { gate: ['1'], a: ['1'], c: ['0'] },
  ] }));
  assert.ok(s.propagate());
  const journal: unknown[] = []; s.onInference = e => journal.push(e);
  const refiner = new JointRefiner(s);
  while (refiner.snapshot().pending) refiner.advance(1);
  assert.deepEqual([...s.values('gate')], ['0']);
  assert.deepEqual([...s.values('a')], ['0', '1']);
  const learned = s.constraints.find(c => c.name.startsWith('joint-refutation:'))!;
  assert.ok(learned && journal.length);
  assert.equal(replayJoint((learned.origin as { basis: JointSearch['basis'] }).basis).status, 'excluded');
});

test('open announcements, query ownership and hypothesis retraction remain isolated', () => {
  const { pack, opening } = fixture(false);
  const s = new Solver4(pack, opening, 'protagonists', { jointWorkLimit: 0 });
  const query = s.beginJointCheck([{ key: 'identity:0', value: '关键人物', negated: true }]);
  const before = s.snapshot();
  const record: Observation = { sequence: 1, loop: 1, day: 1, phase: 'discussion', type: 'rule', data: { rule: '谋杀计划' }, simultaneousGroup: 1, simultaneousSize: 2 };
  s.append([record]);
  assert.deepEqual(s.snapshot(), before);
  s.setHypotheses([{ key: 'identity:0', value: '关键人物' }]); finish(s);
  assert.equal(s.checkJoint([{ key: 'identity:0', value: '关键人物', negated: true }]).status, 'excluded');
  assert.equal(query.advance(128).status, 'not-ruled-out');
  s.setHypotheses([]); finish(s);
  const rebuilt = s.reconstruct(); finish(rebuilt);
  assert.deepEqual(s.snapshot().candidates, rebuilt.snapshot().candidates);
  assert.deepEqual(s.snapshot().relations.at(-1)?.proposition, rebuilt.snapshot().relations.at(-1)?.proposition);
});

test('official FS anniversary three-character quota difference is confirmed by forward setup', () => {
  const pack = compileOfficial('FS', true);
  const opening = setupCases().find(c => c.id === 'FS/true/3')!.view;
  const profiles = executeSetup(compileSetup(pack, opening)).filter(p => p.active);
  const solver = new Solver4(pack, opening); finish(solver);
  const supported = new Map<string, Set<string>>();
  let valid = 0;
  for (const p of profiles) {
    const keys = opening.characters.map(c => 'identity:' + c.id);
    for (const a of p.store.values(keys[0]!)) for (const b of p.store.values(keys[1]!)) for (const c of p.store.values(keys[2]!)) {
      const values = [a, b, c], fragments = values.flatMap((v, i) => v === '@anniversary-fragment' ? [opening.characters[i]!.id] : []);
      if (fragments.length > 1) continue;
      const setup: GameSetup = { module: 'FS', anniversary: true, loops: 3, days: 3, captain: 'p0', discussion: 'allowed',
        y: p.y, x: p.x, incidents: [], ...(fragments.length ? { anniversaryFragment: fragments[0] } : {}),
        characters: opening.characters.map((character, i) => ({ id: character.id, character: character.character,
          identity: values[i] === '@anniversary-fragment' ? '平民' : values[i]! })) };
      if (validateSetup(pack, setup).length) continue;
      valid++;
      const state = initialState(pack, setup);
      for (const character of Object.values(state.characters)) {
        const key = 'identity:' + character.id;
        const set = supported.get(key) ?? new Set<string>(); set.add(character.initialIdentity); supported.set(key, set);
        assert.notEqual(solver.snapshot().candidates[key]![character.initialIdentity], 'excluded');
      }
    }
  }
  assert.ok(valid > 0);
  for (const [key, values] of supported) {
    assert.equal(values.has('平民'), false);
    assert.equal(solver.snapshot().candidates[key]!['平民'], 'excluded');
    assert.equal(solver.snapshot().candidates[key]!['因果残片'], 'possible');
  }
});

test('joint refutations after a committed prefix are grounded factor proofs', () => {
  const { pack, opening } = fixture(true);
  const s = new Solver4(pack, opening, 'protagonists', { jointWorkLimit: 0 });
  s.append([{ sequence: 1, loop: 1, day: 1, phase: 'discussion', type: 'own-choice', data: { actor: 'p0', choice: { kind: 'continue' } } }]);
  assert.equal(s.snapshot().status, 'consistent');
  finish(s);
  const view = s.snapshot();
  assert.equal(view.status, 'contradiction');
  const factor = view.conclusions.find(c => c.active && c.proposition.kind === 'factor' && c.proposition.name.startsWith('joint-refutation:'))!;
  assert.ok(factor);
  const support = view.supports.find(p => p.valid && p.conclusion === factor.id)!;
  assert.ok(support.dependencies.some(d => d.kind === 'record' && d.id === '1'));
  assert.ok(support.inferences?.length);
  const unchanged = s.snapshot(); s.refine(0); assert.deepEqual(s.snapshot(), unchanged);
});
