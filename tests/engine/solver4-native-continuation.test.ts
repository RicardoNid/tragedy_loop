import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { NativeContinuation } from '../../packages/engine/src/solver4/native-continuation.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { initialState } from '../../packages/engine/src/runtime/setup.js';
import { clone } from '../../packages/engine/src/runtime/model.js';
import { drive, advance, initializeDiscussion } from '../../packages/engine/src/runtime/engine.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { project, initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import type { PlayerView } from '../../packages/contracts/src/game.js';
import { absenceProgramIndex } from '../../packages/engine/src/absence/programs.js';
import { programWindow } from './program-window.js';

function root() {
  const pack = compileOfficial('BTX');
  const state = initialState(pack, {
    module: 'BTX',
    anniversary: false,
    loops: 2,
    days: 2,
    captain: 'p0',
    discussion: 'allowed',
    y: '改变未来',
    x: ['潜伏的杀人狂'],
    incidents: [],
    characters: [
      { id: 'a', character: '男学生', identity: '杀人狂', initialArea: 'school' },
      { id: 'b', character: '女学生', identity: '平民', initialArea: 'school' },
      { id: 'c', character: '巫女', identity: '平民', initialArea: 'shrine' },
    ],
  });
  state.phase = 'day-end';
  state.phaseEntered = true;
  const ability = pack.identities['杀人狂']!.abilities[0]!;
  state.frames = [
    {
      id: 'serial',
      owner: 'a',
      actor: 'mastermind',
      kind: 'mandatory',
      source: ability.source,
      ability,
      steps: ability.steps,
      step: 0,
      choices: {},
      bound: {},
      cleanup: true,
    },
  ];
  const p: Profile = {
    id: 'test',
    y: state.setup.y,
    x: state.setup.x,
    identityCounts: {},
    active: true,
    store: new ConstraintStore(
      new Map([
        ['identity:a', new Set(['杀人狂'])],
        ['identity:b', new Set(['平民', '时间旅者'])],
        ['identity:c', new Set(['平民', '关键人物', '主谋', '杀手', '传谣人'])],
      ]),
    ),
  };
  return { pack, state, p };
}
test('solver4 native continuation executes death while leaving unrelated identities symbolic', () => {
  const { pack, state, p } = root();
  const engine = clone(state);
  for (let i = 0; i < 30 && !engine.observations.protagonists.length; i++) drive(pack, engine, 1);
  assert.ok(engine.observations.protagonists.length);
  const opening = project(state, 'protagonists') as PlayerView;
  const search = new NativeContinuation(pack, state, p);
  search.bindIdentities(opening);
  const result = search.append(engine.observations.protagonists, 10000);
  assert.equal(result.status, 'complete');
  assert.ok(result.branches);
  p.store.addProgram('native', result.relation);
  assert.ok(p.store.propagate());
  assert.deepEqual([...p.store.values('identity:b')], ['平民']);
  assert.equal(p.store.values('identity:c').size, 5);
  assert.ok(result.branches < 5, 'The irrelevant character must not expand into script instances');
});

test('solver4 unfinished native execution retains its suspended alternatives', () => {
  const { pack, state, p } = root();
  const engine = clone(state);
  for (let i = 0; i < 30 && !engine.observations.protagonists.length; i++) drive(pack, engine, 1);
  const search = new NativeContinuation(pack, state, p);
  search.bindIdentities(project(state, 'protagonists') as PlayerView);
  const partial = search.append(engine.observations.protagonists, 0);
  assert.equal(partial.status, 'partial');
  assert.ok(partial.branches);
  const resumed = search.resume(10000);
  assert.equal(resumed.status, 'complete');
  assert.ok(resumed.branches);
});

test('solver4 anchors complete public history to the native interpreter', () => {
  const pack = compileOfficial('FS');
  const setup = {
    module: 'FS' as const,
    anniversary: false,
    loops: 2,
    days: 2,
    captain: 'p0' as const,
    discussion: 'allowed' as const,
    y: '谋杀计划',
    x: ['流言四起'],
    incidents: [],
    characters: [
      { id: 'a', character: '男学生', identity: '关键人物', initialArea: 'school' as const },
      { id: 'b', character: '女学生', identity: '杀手', initialArea: 'school' as const },
      { id: 'c', character: '巫女', identity: '主谋', initialArea: 'shrine' as const },
      { id: 'd', character: '刑警', identity: '传谣人', initialArea: 'city' as const },
    ],
  };
  const initialized = initializeDiscussion(pack, setup);
  assert.ok(initialized.state, JSON.stringify(initialized.diagnostics));
  const state = initialized.state;
  const solver = new Solver4(pack, initialPlacementView(state));
  solver.append(state.observations.protagonists);
  assert.equal(solver.snapshot().status, 'consistent');
  assert.equal(solver.snapshot().coverage.exhaustiveSources, true);
  const next = advance(pack, state, state.pending!.actor, {
    id: 'continue',
    expectedRevision: state.revision,
    decisionId: state.pending!.id,
    choice: { kind: 'continue' },
  });
  assert.notEqual(next.status, 'rejected');
  solver.append(next.state.observations.protagonists);
  assert.equal(solver.snapshot().status, 'consistent');
  assert.notEqual(
    solver.compatible(
      setup.characters.map((c) => ({ key: 'identity:' + c.id, value: c.identity })),
    ),
    'excluded',
  );
});

for (const guardianRole of ['平民', '时间旅者'])
  test(`solver4 native continuation retains the servant's earlier protection: ${guardianRole}`, () => {
    const pack = compileOfficial('BTX');
    const start = initialState(pack, {
      module: 'BTX',
      anniversary: false,
      loops: 2,
      days: 2,
      captain: 'p0',
      discussion: 'allowed',
      y: '改变未来',
      x: ['流言四起', '因果线'],
      incidents: [{ day: 1, name: '自杀', culprit: 'b' }],
      characters: [
        { id: 'a', character: '男学生', identity: '平民', initialArea: 'city' },
        { id: 'b', character: '女学生', identity: '平民', initialArea: 'school' },
        { id: 'c', character: '从者', identity: guardianRole, initialArea: 'school' },
      ],
    });
    start.phase = 'protagonist-abilities';
    start.characters.c!.counters.goodwill = 4;
    start.characters.b!.counters.paranoia = 3;
    const end = clone(start);
    let requested = false;
    for (let i = 0; i < 180 && !(end.phase === 'day-start' && end.day === 2); i++) {
      if (!end.pending) drive(pack, end, 1);
      else {
        const d = end.pending;
        const request =
          !requested &&
          d.options.find((c) => c.kind === 'ability' && c.owner === 'c' && c.ability === 'servant');
        const choice =
          request ||
          d.options.find((c) => c.kind === 'select' && c.value === 'b') ||
          d.options.find((c) => c.kind === 'pass') ||
          d.options[0];
        assert.ok(choice, d.kind);
        if (request) requested = true;
        const next = advance(
          pack,
          end,
          d.actor,
          { id: 'protection-' + i, expectedRevision: end.revision, decisionId: d.id, choice },
          0,
        );
        assert.notEqual(next.status, 'rejected');
        Object.assign(end, next.state);
      }
    }
    assert.ok(requested);
    assert.equal(end.characters.b!.status, 'alive');
    assert.equal(end.characters.c!.status, guardianRole === '平民' ? 'dead' : 'alive');
    const p: Profile = {
      id: 'protection',
      y: start.setup.y,
      x: start.setup.x,
      identityCounts: {},
      active: true,
      store: new ConstraintStore(
        new Map([
          ['identity:a', new Set(['平民'])],
          ['identity:b', new Set(['平民'])],
          ['identity:c', new Set(['平民', '时间旅者'])],
        ]),
      ),
    };
    const search = new NativeContinuation(pack, start, p);
    search.bindIdentities(initialPlacementView(start));
    const result = search.append(end.observations.protagonists, 30000);
    assert.equal(result.status, 'complete');
    assert.ok(result.branches, JSON.stringify(result.firstMismatch));
    p.store.addProgram('protection', result.relation);
    assert.ok(p.store.propagate());
    assert.deepEqual([...p.store.values('identity:c')], [guardianRole]);
    // The same body is illegal below its admission threshold, even though its
    // later protection/death effects would otherwise explain the trace.
    const below = clone(start);
    below.characters.c!.counters.goodwill = 3;
    const rejected = new NativeContinuation(pack, below, p);
    rejected.bindIdentities(initialPlacementView(below));
    const unavailable = rejected.append(end.observations.protagonists, 30000);
    assert.equal(unavailable.status, 'complete');
    assert.equal(unavailable.branches, 0);
  });

for (const module of ['FS', 'BTX'] as const)
  for (const anniversary of [false, true])
    test(`solver4 native ${module} anniversary=${anniversary} executes every declared program body`, () => {
      const pack = compileOfficial(module, anniversary);
      const index = absenceProgramIndex(pack);
      assert.deepEqual(index.unsupported, []);
      for (const program of index.programs) {
        const start = programWindow(module, anniversary, program);
        const end = clone(start),
          offset = end.observations.protagonists.length;
        for (let i = 0; i < 200 && end.phase === start.phase; i++) {
          if (!end.pending) drive(pack, end, 1);
          else {
            const pending = end.pending;
            const choice = pending.options.find((c) => c.kind === 'pass') ?? pending.options[0];
            assert.ok(choice, program.owner + '/' + program.id);
            const next = advance(
              pack,
              end,
              pending.actor,
              { id: 'body-' + i, expectedRevision: end.revision, decisionId: pending.id, choice },
              0,
            );
            assert.notEqual(next.status, 'rejected');
            Object.assign(end, next.state);
          }
        }
        assert.notEqual(end.phase, start.phase, program.owner + '/' + program.id);
        const p: Profile = {
          id: program.source + '/' + program.id,
          y: start.setup.y,
          x: start.setup.x,
          identityCounts: {},
          active: true,
          store: new ConstraintStore(
            new Map(
              Object.values(start.characters).map((c) => [
                'identity:' + c.id,
                new Set([c.initialIdentity]),
              ]),
            ),
          ),
        };
        const search = new NativeContinuation(pack, start, p);
        search.bindIdentities(initialPlacementView(start));
        const result = search.append(end.observations.protagonists.slice(offset), 20000);
        assert.equal(result.status, 'complete', program.owner + '/' + program.id);
        assert.ok(
          result.branches,
          program.owner + '/' + program.id + ' ' + JSON.stringify(result.firstMismatch),
        );
        // The exported relation must remain executable after removing all native
        // callbacks by serialization; the native body itself stays in RulePack.
        p.store.addProgram('body', JSON.parse(JSON.stringify(result.relation)));
        assert.ok(p.store.propagate(), program.owner + '/' + program.id);
      }
    });
