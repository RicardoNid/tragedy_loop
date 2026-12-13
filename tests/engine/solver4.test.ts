import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import type {
  Solver4Dependency,
  Solver4Proposition,
  Solver4Support,
} from '../../packages/contracts/src/solver4.js';
import {
  Solver4,
  ConclusionStore,
  dependencyPlans,
  compileSetup,
  executeSetup,
  executeConstraint,
  applySourceSupportInference,
} from '../../packages/engine/src/solver4/index.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { SourceSupportInferenceRule } from '../../packages/engine/src/runtime/knowledge-causes.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';

const claim = (key: string): Solver4Proposition => ({
  kind: 'candidate',
  key,
  value: 'a',
  judgment: 'excluded',
});
const proof = (
  ...dependencies: Solver4Dependency[]
): Omit<Solver4Support, 'id' | 'conclusion' | 'valid'> => ({
  dependencies,
  rules: [],
  binding: { observer: 'p0', through: 1, producer: 'projection', subjects: [] },
});
const evidence = (id: string): Solver4Dependency => ({ kind: 'record', id, version: '1' });
const upstream = (id: string): Solver4Dependency => ({ kind: 'conclusion', id });

test('solver4 AND/OR proofs preserve independent support and retract downstream conclusions', () => {
  const g = new ConclusionStore(),
    a = evidence('a'),
    b = evidence('b');
  g.set(a);
  g.set(b);
  const id = g.add(claim('x'), proof(a));
  assert.equal(g.add(claim('x'), proof(b)), id);
  const child = g.add(claim('y'), proof(upstream(id), b));
  g.set({ kind: 'record', id: 'a' });
  assert.ok(g.active(id));
  assert.ok(g.active(child));
  g.set({ kind: 'record', id: 'b' });
  assert.equal(g.active(id), false);
  assert.equal(g.active(child), false);
  g.set(a);
  assert.ok(g.active(id));
  assert.equal(g.active(child), false);
});

test('solver4 ungrounded cycles cannot keep themselves alive', () => {
  const g = new ConclusionStore(),
    root = evidence('root');
  g.set(root);
  const a = g.add(claim('x'), proof(root));
  const b = g.add(claim('y'), proof(upstream(a)));
  g.support(a, proof(upstream(b)));
  g.set({ kind: 'record', id: 'root' });
  assert.equal(g.active(a), false);
  assert.equal(g.active(b), false);
  g.set(root);
  assert.ok(g.active(a));
  assert.ok(g.active(b));
});

test('solver4 conditional conclusions cannot escape their branch', () => {
  const g = new ConclusionStore(),
    root = evidence('root');
  g.set(root);
  const guard = [{ key: 'rule:X', value: 'X' }];
  const a = g.add(claim('x'), proof(root), guard);
  const b = g.define(claim('y'));
  assert.throws(() => g.support(b, proof(upstream(a))), /branch/);
  assert.ok(g.active(g.add(claim('y'), proof(upstream(a)), guard)));
});

test('solver4 domain and coverage versions invalidate exhausted-domain proofs', () => {
  const g = new ConclusionStore();
  const domain: Solver4Dependency = { kind: 'domain', id: 'identity:a', version: 'two-values' };
  const coverage: Solver4Dependency = {
    kind: 'coverage',
    id: 'source-search',
    version: 'complete',
  };
  g.set(domain);
  g.set(coverage);
  const c = g.add(claim('x'), proof(domain, coverage));
  g.set({ ...coverage, version: 'unfinished' });
  assert.equal(g.active(c), false);
  g.set(coverage);
  assert.ok(g.active(c));
  g.set({ ...domain, version: 'three-values' });
  assert.equal(g.active(c), false);
});

function opening(module: PlayerView['module'] = 'FS', count = 3): PlayerView {
  return {
    revision: 0,
    module,
    anniversary: false,
    loops: 2,
    days: 2,
    loop: 1,
    day: 1,
    phase: 'discussion',
    captain: 'p0',
    discussionAllowed: true,
    boards: { hospital: 0, school: 0, shrine: 0, city: 0 },
    characters: ['男学生', '女学生', '巫女', '大小姐', '刑警', '偶像']
      .slice(0, count)
      .map((character, i) => ({
        id: String(i),
        character,
        area: i < 2 ? 'school' : 'shrine',
        status: 'alive',
        counters: zeroCounters(),
      })),
    incidents: [],
    placements: [],
    hands: {},
    observations: [],
  };
}
function obs(
  sequence: number,
  type: Observation['type'],
  data: Observation['data'],
  phase: Observation['phase'] = 'discussion',
  day = 1,
): Observation {
  return { sequence, type, data, phase, day, loop: 1 };
}
function comparison(solver: Solver4) {
  // Appending two deliveries grants two work slices; replaying them in one
  // delivery grants one. Compare after the bounded joint pass has settled.
  for (let i = 0; i < 200 && solver.snapshot().coverage.joint?.status === 'pending'; i++) solver.refine(4096);
  const s = solver.snapshot();
  const last = s.relations.at(-1)?.proposition;
  return { candidates: s.candidates, last, status: s.status, coverage: s.coverage };
}

test('solver4 native setup excludes impossible plots with proof and retains joint role quotas', () => {
  const solver = new Solver4(compileOfficial('FS'), opening());
  const view = solver.snapshot();
  assert.equal(view.candidates['rule:Y']!['谋杀计划'], 'excluded');
  assert.equal(view.candidates['identity:0']!['传谣人'], 'possible');
  assert.equal(view.candidates['identity:1']!['传谣人'], 'possible');
  assert.equal(
    solver.compatible([
      { key: 'identity:0', value: '传谣人' },
      { key: 'identity:1', value: '传谣人' },
    ]),
    'excluded',
  );
  for (const c of view.conclusions.filter((c) => c.active))
    assert.ok(view.supports.some((s) => s.conclusion === c.id && s.valid));
  assert.ok(view.relations.length);
  assert.equal(view.stats.rebuilds, 0);
});

test('solver4 assumptions restore base candidates and independent disclosure supports survive', () => {
  const solver = new Solver4(compileOfficial('FS'), opening('FS', 4), 'p0');
  solver.append([obs(1, 'rule', { rule: '流言四起' })]);
  const initial = solver.snapshot();
  solver.setHypotheses([{ key: 'identity:0', value: '传谣人' }]);
  assert.equal(solver.snapshot().candidates['identity:1']!['传谣人'], 'excluded');
  solver.setHypotheses([]);
  assert.equal(
    solver.snapshot().candidates['identity:1']!['传谣人'],
    initial.candidates['identity:1']!['传谣人'],
  );
  assert.equal(solver.snapshot().candidates['rule:X']!['流言四起'], 'certain');
  assert.ok(solver.snapshot().stats.reusedConclusions > 0);
  assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
});

test('solver4 later disclosure adds independent support to an already certain conditional conclusion', () => {
  const solver = new Solver4(compileOfficial('FS'), opening('FS', 4));
  solver.setHypotheses([{ key: 'rule:X', value: '流言四起' }]);
  const before = solver
    .snapshot()
    .conclusions.find(
      (c) =>
        c.active &&
        c.proposition.kind === 'candidate' &&
        c.proposition.key === 'rule:X' &&
        c.proposition.value === '流言四起' &&
        c.proposition.judgment === 'certain',
    )!;
  solver.append([obs(1, 'rule', { rule: '流言四起' })]);
  assert.ok(
    solver.snapshot().conclusions.find((c) => c.id === before.id)!.supports.length >
      before.supports.length,
  );
  solver.setHypotheses([]);
  const after = solver.snapshot();
  assert.ok(after.conclusions.find((c) => c.id === before.id)!.active);
  assert.ok(
    after.supports.some(
      (s) =>
        s.conclusion === before.id &&
        s.valid &&
        s.binding.producer === 'disclosure' &&
        s.dependencies.every((d) => d.kind !== 'assumption'),
    ),
  );
});

for (const character of ['转校生', '神灵'])
  test(`solver4 ${character} arrival restores conditional exclusions and preserves raw history`, () => {
    const view = opening();
    const solver = new Solver4(compileOfficial('FS'), view);
    solver.append([obs(1, 'rule', { rule: '流言四起' })]);
    assert.equal(solver.snapshot().candidates['rule:Y']!['谋杀计划'], 'excluded');
    solver.append([
      obs(2, 'boundary', { phase: 'day-start' }, 'day-start'),
      obs(
        3,
        'character',
        { character: 'late', status: 'alive', area: 'school', counters: zeroCounters() },
        'day-start',
      ),
    ], [{ id: 'late', character }]);
    assert.equal(solver.snapshot().candidates['rule:Y']!['谋杀计划'], 'possible');
    assert.equal(solver.snapshot().candidates['rule:X']!['流言四起'], 'certain');
    assert.equal(solver.evidence().length, 3);
    assert.equal(solver.snapshot().stats.rebuilds, 1);
    assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
  });

test('solver4 partial simultaneous deliveries do not commit observations or conclusions', () => {
  const solver = new Solver4(compileOfficial('FS'), opening('FS', 4));
  const before = solver.snapshot();
  const a = { ...obs(1, 'rule', { rule: '流言四起' }), simultaneousGroup: 1, simultaneousSize: 2 };
  const b = { ...obs(2, 'rule', { rule: '谋杀计划' }), simultaneousGroup: 1, simultaneousSize: 2 };
  solver.append([a]);
  assert.equal(solver.snapshot().through, 0);
  assert.deepEqual(solver.snapshot().candidates, before.candidates);
  solver.append([b]);
  assert.equal(solver.snapshot().through, 2);
  assert.equal(solver.snapshot().candidates['rule:Y']!['谋杀计划'], 'certain');
  const transactions = solver.snapshot().stats.transactions;
  solver.append([a, b]);
  assert.equal(solver.snapshot().stats.transactions, transactions);
  assert.throws(() => solver.append([{ ...a, data: { rule: '守护此地' } }]), /改写/);
});

for (const closure of ['open', 'closed', 'interrupted'] as const)
  test(`solver4 mandatory missing death requires closed window: ${closure}`, () => {
    const solver = new Solver4(compileOfficial('FS'), opening('FS', 4));
    solver.append([obs(1, 'boundary', { phase: 'day-end' }, 'day-end')]);
    const end = obs(2, 'boundary', { phase: 'day-start' }, 'day-start', 2);
    if (closure !== 'open')
      end.completion = {
        scope: 'window',
        loop: 1,
        day: 1,
        phase: 'day-end',
        interrupted: closure === 'interrupted',
      };
    solver.append([end]);
    assert.equal(
      solver.snapshot().candidates['identity:0']!['杀人狂'],
      closure === 'closed' ? 'excluded' : 'possible',
    );
    assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
  });

test('solver4 native dependency plans retain ownership and condition/choice/effect nodes', () => {
  const plans = [...dependencyPlans(compileOfficial('FS')).values()];
  assert.ok(plans.some((p) => p.reference.kind === 'setup' && p.reference.path === '/setupRules'));
  assert.ok(
    plans.some(
      (p) =>
        p.reference.kind === 'identity' &&
        p.reference.owner === '杀人狂' &&
        p.program?.ability.mandatory,
    ),
  );
  assert.ok(plans.some((p) => p.needs.includes('roster')));
  assert.ok(plans.some((p) => p.needs.includes('choices')));
  assert.ok(plans.some((p) => p.needs.includes('resources')));
});

test('solver4 MZ retains forged-event domain linked to culprit and native event type', () => {
  const view = opening('MZ', 6);
  view.incidents = [{ day: 1, name: '连续杀人' }];
  const solver = new Solver4(compileOfficial('MZ'), view);
  assert.deepEqual(Object.keys(solver.snapshot().candidates['forged:1']!).sort(), [
    'false',
    'true',
  ]);
  solver.setHypotheses([{ key: 'forged:1', value: 'true' }]);
  assert.equal(solver.snapshot().candidates['forged:1']!.true, 'certain');
  solver.setHypotheses([]);
  assert.equal(solver.snapshot().candidates['forged:1']!.false, 'possible');
});

test('solver4 rule revisions invalidate proofs even with unchanged supplied digest', () => {
  const pack = compileOfficial('FS'),
    solver = new Solver4(pack, opening());
  const before = solver.snapshot();
  const changed = structuredClone(pack);
  changed.plots['谋杀计划']!.identities = { 主谋: 1 };
  solver.replaceRules(changed);
  assert.equal(solver.snapshot().candidates['rule:Y']!['谋杀计划'], 'possible');
  const exclusion = before.conclusions.find(
    (c) =>
      c.proposition.kind === 'candidate' &&
      c.proposition.key === 'rule:Y' &&
      c.proposition.value === '谋杀计划',
  )!;
  assert.equal(solver.snapshot().conclusions.find((c) => c.id === exclusion.id)!.active, false);
});

for (const paranoia of [2, 3])
  test(`solver4 virus quiet-window proof reads effective identity at paranoia ${paranoia}`, () => {
    const view = opening('BTX', 4);
    view.characters[0]!.counters.paranoia = paranoia;
    const solver = new Solver4(compileOfficial('BTX'), view);
    const candidate = [
      { key: 'rule:Y', value: '和我签订契约吧！' },
      { key: 'rule:X', value: '妄想扩大病毒' },
      { key: 'rule:X', value: '因果线' },
      { key: 'identity:0', value: '平民' },
      { key: 'identity:1', value: '传谣人' },
    ];
    assert.equal(solver.compatible(candidate), 'not-ruled-out');
    solver.append([
      obs(1, 'boundary', {}, 'day-end'),
      {
        ...obs(2, 'boundary', {}, 'day-start', 2),
        completion: { scope: 'window', loop: 1, day: 1, phase: 'day-end', interrupted: false },
      },
    ]);
    assert.equal(solver.compatible(candidate), paranoia === 3 ? 'excluded' : 'not-ruled-out');
    assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
  });

test('solver4 death occurrence keeps transformed civilian and alternative native killer branches', () => {
  const view = opening('BTX', 4);
  view.characters[0]!.counters.paranoia = 3;
  const solver = new Solver4(compileOfficial('BTX'), view);
  solver.append([
    obs(1, 'boundary', {}, 'day-end'),
    obs(
      2,
      'character',
      {
        character: '1',
        area: 'school',
        status: 'dead',
        counters: zeroCounters(),
      },
      'day-end',
    ),
  ]);
  assert.equal(
    solver.compatible([
      { key: 'rule:X', value: '妄想扩大病毒' },
      { key: 'identity:0', value: '平民' },
    ]),
    'not-ruled-out',
  );
  assert.equal(solver.compatible([{ key: 'identity:0', value: '杀人狂' }]), 'not-ruled-out');
  assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
});

test('solver4 pure relation tightening is retained even with unchanged unary candidates', () => {
  const solver = new Solver4(compileOfficial('BTX'), opening('BTX', 6));
  const before = solver.snapshot();
  solver.append([
    obs(1, 'boundary', {}, 'day-end'),
    {
      ...obs(2, 'boundary', {}, 'day-start', 2),
      completion: { scope: 'window', loop: 1, day: 1, phase: 'day-end', interrupted: false },
    },
  ]);
  const after = solver.snapshot();
  assert.deepEqual(after.candidates, before.candidates);
  assert.ok(
    after.relations.some(
      (c) =>
        c.proposition.kind === 'relation' &&
        c.proposition.branches.some((b) =>
          b.factors.some((f) => f.name.startsWith('missing-kill:')),
        ),
    ),
  );
  assert.equal(
    solver.compatible([
      { key: 'identity:0', value: '杀人狂' },
      { key: 'identity:1', value: '平民' },
    ]),
    'excluded',
  );
});

test('solver4 unknown late roster names are accepted only with a committed appearance record', () => {
  const view = opening(),
    solver = new Solver4(compileOfficial('FS'), view);
  const late = {
    id: 'late',
    character: '转校生',
    status: 'alive' as const,
    area: 'school' as const,
    counters: zeroCounters(),
  };
  solver.update({ ...view, characters: [...view.characters, late] });
  assert.equal(solver.snapshot().candidates['identity:late'], undefined);
  const log = [
    obs(1, 'boundary', {}, 'day-start'),
    obs(
      2,
      'character',
      {
        character: 'late',
        status: 'alive',
        area: 'school',
        counters: zeroCounters(),
      },
      'day-start',
    ),
  ];
  solver.update({ ...view, characters: [...view.characters, late], observations: log });
  assert.ok(solver.snapshot().candidates['identity:late']);
  assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
});

test('solver4 incomplete native content cannot certify absence of all sources', () => {
  const pack = structuredClone(compileOfficial('FS'));
  pack.identities['杀人狂']!.supported = false;
  assert.throws(() => new Solver4(pack, opening()), /规则资产不完整/);
  const plots = structuredClone(compileOfficial('FS'));
  plots.plots['谋杀计划']!.supported = false;
  assert.throws(() => new Solver4(plots, opening()), /规则资产不完整/);
});

for (const singleActivation of [false, true])
  test(`solver4 simultaneous resources distinguish shared allowance from shared activation: ${singleActivation}`, () => {
    const pack = structuredClone(compileOfficial('FS'));
    for (const d of [
      ...Object.values(pack.identities),
      ...Object.values(pack.plots),
      ...Object.values(pack.characters),
    ])
      d.abilities = [];
    pack.moduleAbilities = [];
    const effects = ['school', 'city'].map((target) => ({
      op: 'counter' as const,
      target,
      counter: 'intrigue' as const,
      amount: 1,
    }));
    pack.characters['男学生']!.abilities = (
      singleActivation ? [effects] : effects.map((e) => [e])
    ).map((effects, i) => ({
      id: `shared-${i}`,
      source: 'test:shared-native-ability',
      timing: 'mastermind-abilities',
      sharedKey: 'one-allowance',
      loopLimit: 1,
      steps: [{ effects }],
    }));
    const solver = new Solver4(pack, opening());
    const reports = ['school', 'city'].map((board, i) => ({
      ...obs(i + 2, 'board', { board, intrigue: 1 }, 'mastermind-abilities'),
      simultaneousGroup: 2,
      simultaneousSize: 2,
    }));
    solver.append([obs(1, 'boundary', {}, 'mastermind-abilities'), ...reports]);
    assert.equal(solver.snapshot().status, singleActivation ? 'consistent' : 'contradiction');
    const reversed = new Solver4(pack, opening());
    reversed.append([
      obs(1, 'boundary', {}, 'mastermind-abilities'),
      ...reports
        .slice()
        .reverse()
        .map((o, i) => ({ ...o, sequence: i + 2 })),
    ]);
    assert.deepEqual(comparison(solver), comparison(reversed));
  });

test('solver4 compiled setup is executable data: changing native quotas changes the structure and result', () => {
  const pack = compileOfficial('FS'),
    view = opening();
  const first = compileSetup(pack, view);
  assert.equal(
    executeSetup(first).some((p) => p.active && p.y === '谋杀计划'),
    false,
  );
  const changed = structuredClone(pack);
  changed.plots['谋杀计划']!.identities = { 主谋: 1 };
  const second = compileSetup(changed, view);
  assert.notDeepEqual(first, second);
  assert.equal(
    executeSetup(JSON.parse(JSON.stringify(second))).some((p) => p.active && p.y === '谋杀计划'),
    true,
  );
  const branch = second.branches.find((b) => b.y === '谋杀计划')!;
  const allocation = branch.constraints.find((c) => c.program.kind === 'allocation')!;
  assert.equal(allocation.program.kind, 'allocation');
  if (allocation.program.kind === 'allocation') allocation.program.slots = [];
  assert.equal(
    executeSetup(second).find((p) => p.id === branch.id)!.active,
    false,
    'The interpreter must consume the modified structure, not rerun a hidden setup callback',
  );
});

test('solver4 bound table preserves a pure correlation and executes without native closures', () => {
  const program = {
    kind: 'table' as const,
    keys: ['a', 'b'],
    rows: [
      { a: ['x'], b: ['y'] },
      { a: ['y'], b: ['x'] },
    ],
  };
  const store = new ConstraintStore(
    new Map([
      ['a', new Set(['x', 'y'])],
      ['b', new Set(['x', 'y'])],
    ]),
  );
  executeConstraint(JSON.parse(JSON.stringify(program)), store);
  assert.equal(store.values('a').size, 2);
  assert.equal(store.values('b').size, 2);
  store.narrow('a', ['x']);
  executeConstraint(program, store);
  assert.deepEqual([...store.values('b')], ['y']);
  program.rows = [{ a: ['x'], b: ['x'] }];
  const fresh = new ConstraintStore(
    new Map([
      ['a', new Set(['x', 'y'])],
      ['b', new Set(['x', 'y'])],
    ]),
  );
  executeConstraint(program, fresh);
  assert.deepEqual([...fresh.values('b')], ['x']);
});

for (const enabled of [true, false])
  test(`solver4 native mandatory condition drives compilation and exclusion: ${enabled}`, () => {
    const pack = structuredClone(compileOfficial('FS'));
    pack.identities['杀人狂']!.abilities[0]!.condition = enabled;
    const solver = new Solver4(pack, opening('FS', 4));
    solver.append([
      obs(1, 'boundary', {}, 'day-end'),
      {
        ...obs(2, 'boundary', {}, 'day-start', 2),
        completion: { scope: 'window', loop: 1, day: 1, phase: 'day-end', interrupted: false },
      },
    ]);
    assert.equal(
      solver.snapshot().candidates['identity:0']!['杀人狂'],
      enabled ? 'excluded' : 'possible',
    );
    const rules = solver
      .inferenceRules()
      .filter((i) => i.rule.kind === 'constraint' && i.rule.name.startsWith('missing-kill:'));
    assert.equal(rules.length > 0, enabled);
    if (enabled) {
      const r = rules[0]!;
      assert.ok(r.records.includes(2));
      const bound = r.rule;
      assert.equal(bound.kind, 'constraint');
      if (bound.kind === 'constraint') assert.ok(bound.origin);
    }
  });

test('solver4 every factor support resolves to an executed structure and direct evidence', () => {
  const solver = new Solver4(compileOfficial('FS'), opening('FS', 4));
  solver.append([
    obs(1, 'boundary', {}, 'day-end'),
    {
      ...obs(2, 'boundary', {}, 'day-start', 2),
      completion: { scope: 'window', loop: 1, day: 1, phase: 'day-end', interrupted: false },
    },
  ]);
  const view = solver.snapshot(),
    rules = new Map(solver.inferenceRules().map((r) => [r.id, r]));
  const factors = view.conclusions.filter((c) => c.active && c.proposition.kind === 'factor');
  assert.ok(factors.length);
  assert.ok(
    factors.some(
      (c) => c.proposition.kind === 'factor' && c.proposition.name.startsWith('missing-kill:'),
    ),
  );
  for (const c of factors) {
    const support = view.supports.find((s) => s.conclusion === c.id && s.valid)!;
    assert.ok(support.dependencies.some((d) => d.kind === 'domain'));
    assert.ok(support.dependencies.some((d) => d.kind === 'coverage'));
    assert.ok(support.inferences?.some((id) => rules.get(id)?.rule.kind === 'constraint'));
    for (const id of support.inferences ?? []) assert.ok(rules.has(id));
  }
  assert.ok(
    view.supports.some(
      (s) =>
        s.valid &&
        s.dependencies.some((d) => d.kind === 'conclusion') &&
        view.conclusions.some((c) => c.id === s.conclusion && c.proposition.kind === 'factor'),
    ),
  );
});

test('solver4 plot assumption changes reuse the native component without history replay', () => {
  const solver = new Solver4(compileOfficial('FS'), opening('FS', 4));
  solver.append([obs(1, 'rule', { rule: '流言四起' })]);
  const before = solver.snapshot().stats;
  solver.setHypotheses([{ key: 'rule:Y', value: '谋杀计划' }]);
  solver.setHypotheses([]);
  const after = solver.snapshot().stats;
  assert.equal(after.transactions, before.transactions);
  assert.equal(after.rebuilds, before.rebuilds);
  assert.ok(after.reusedComponents! > before.reusedComponents!);
  assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
});

test('solver4 speculative component reuse preserves history and cannot leak branch exclusions', () => {
  const solver = new Solver4(compileOfficial('FS'), opening('FS', 4));
  const neutral = comparison(solver);
  solver.setHypotheses([{ key: 'identity:0', value: '传谣人' }]);
  solver.setHypotheses([]);
  assert.deepEqual(comparison(solver), neutral);
  solver.append([obs(1, 'rule', { rule: '流言四起' })]);
  solver.setHypotheses([{ key: 'identity:0', value: '传谣人' }]);
  assert.equal(solver.snapshot().candidates['identity:1']!['传谣人'], 'excluded');
  assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
  solver.setHypotheses([]);
  assert.equal(solver.snapshot().candidates['identity:1']!['传谣人'], 'possible');
});

test('solver4 append validation is atomic and duplicate delivery within a batch is idempotent', () => {
  const solver = new Solver4(compileOfficial('FS'), opening('FS', 4));
  const a = obs(1, 'rule', { rule: '流言四起' });
  assert.throws(() => solver.append([a, obs(3, 'boundary', {})]), /不连续/);
  assert.equal(solver.evidence().length, 0);
  solver.append([a, a]);
  assert.equal(solver.evidence().length, 1);
  assert.equal(solver.snapshot().stats.transactions, 1);
});

for (const targets of [['1'], ['2'], ['3'], ['1', '2']])
  test(`solver4 ability area is an actual shared choice: ${targets.join('+')}`, () => {
    const pack = structuredClone(compileOfficial('FS'));
    for (const def of [
      ...Object.values(pack.characters),
      ...Object.values(pack.identities),
      ...Object.values(pack.plots),
    ])
      def.abilities = [];
    pack.moduleAbilities = [];
    const view = opening('FS', 4);
    view.characters[0]!.character = '大人物';
    view.characters[2]!.area = 'city';
    view.characters[3]!.area = 'shrine';
    view.territory = 'city';
    pack.characters['大人物']!.abilities = [
      {
        id: 'area-test',
        source: 'test:area',
        timing: 'mastermind-abilities',
        loopLimit: 1,
        steps: [
          {
            effects: [
              {
                op: 'each',
                selector: {
                  kind: 'alive',
                  where: {
                    cmp: 'eq',
                    left: { field: 'area', target: '$it' },
                    right: { field: 'area', target: '$self' },
                  },
                },
                effects: [{ op: 'counter', counter: 'paranoia', amount: 1, target: '$it' }],
              },
            ],
          },
        ],
      },
    ];
    const solver = new Solver4(pack, view);
    const reports = targets.map((id, i) => ({
      ...obs(
        i + 2,
        'character',
        {
          character: id,
          status: 'alive',
          area: view.characters[Number(id)]!.area,
          counters: { ...zeroCounters(), paranoia: 1 },
        },
        'mastermind-abilities',
      ),
      ...(targets.length > 1 ? { simultaneousGroup: 2, simultaneousSize: targets.length } : {}),
    }));
    solver.append([obs(1, 'boundary', {}, 'mastermind-abilities'), ...reports]);
    assert.equal(solver.snapshot().status, targets.length > 1 ? 'contradiction' : 'consistent');
    if (targets.includes('3')) assert.equal(solver.snapshot().coverage.status, 'partial');
    const sources = solver
      .inferenceRules()
      .filter(
        (r) => r.rule.kind === 'constraint' && r.rule.program.kind === 'source-support-projection',
      );
    if (targets.includes('3'))
      assert.equal(
        sources.length,
        0,
        'No outside-area source is admitted; unmodeled evidence remains unresolved',
      );
    else assert.ok(sources.length);
    assert.deepEqual(comparison(solver), comparison(solver.reconstruct()));
  });

test('solver4 unlimited source resources survive a JSON round-trip and still execute', () => {
  const rule: SourceSupportInferenceRule = {
    kind: 'source-support-projection',
    id: 'unlimited',
    ordinary: [],
    quotas: [],
    conclusion: 'retain-supported-values-and-joint-relation',
    incompleteSearch: 'retain-unresolved',
    records: [
      {
        observation: 1,
        phase: 'mastermind-abilities',
        alternatives: [
          {
            label: 'public source',
            category: 'character',
            requires: [{ key: 'x', value: 'a' }],
            resources: [{ key: 'many-targets', limit: Infinity, label: 'unlimited' }],
            notes: [],
          },
        ],
      },
    ],
  };
  const profile = () => ({
    id: 'branch',
    y: 'Y',
    x: [],
    identityCounts: {},
    active: true,
    store: new ConstraintStore(new Map([['x', new Set(['a', 'b'])]])),
  });
  const first = profile(),
    network = applySourceSupportInference(first, rule);
  const compiled = JSON.parse(
    JSON.stringify(network.inferenceRules()[0]!),
  ) as SourceSupportInferenceRule;
  assert.equal(compiled.records[0]!.alternatives[0]!.resources[0]!.limit, 'unbounded');
  const second = profile();
  applySourceSupportInference(second, compiled);
  assert.ok(second.active);
  assert.deepEqual([...second.store.values('x')], ['a']);
});
