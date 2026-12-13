import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import {
  NativeContinuation,
  nativeParameterPartition,
} from '../../packages/engine/src/solver4/native-continuation.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { initialState } from '../../packages/engine/src/runtime/setup.js';
import { advance, drive, initializeDiscussion } from '../../packages/engine/src/runtime/engine.js';
import { clone, type EngineState, type RulePack } from '../../packages/engine/src/runtime/model.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import { enumerateChoices } from '../../packages/engine/src/runtime/replay.js';
import type { Choice } from '../../packages/contracts/src/game.js';

function run(
  pack: RulePack,
  start: EngineState,
  done: (s: EngineState) => boolean,
  choose?: (s: EngineState) => Choice | undefined,
) {
  const state = clone(start);
  for (let i = 0; i < 1000 && !done(state); i++) {
    assert.ok(!state.winner && !state.diagnostic, JSON.stringify(state.diagnostic));
    if (!state.pending) drive(pack, state, 1);
    else {
      const d = state.pending;
      const choice =
        choose?.(state) ??
        d.options.find((c) => c.kind === 'pass') ??
        d.options.find((c) => c.kind === 'continue') ??
        enumerateChoices(state).next().value;
      assert.ok(choice, d.kind);
      const next = advance(
        pack,
        state,
        d.actor,
        { id: 'history-' + i, expectedRevision: state.revision, decisionId: d.id, choice },
        0,
      );
      assert.notEqual(next.status, 'rejected', JSON.stringify({ phase: state.phase, choice }));
      Object.assign(state, next.state);
    }
  }
  assert.ok(done(state), state.phase);
  return state;
}
function profile(start: EngineState): Profile {
  return {
    id: 'history',
    y: start.setup.y,
    x: start.setup.x,
    active: true,
    identityCounts: {},
    store: new ConstraintStore(
      new Map(
        Object.values(start.characters)
          .filter((c) => c.character !== '临时工？')
          .map((c) => ['identity:' + c.id, new Set([c.initialIdentity])]),
      ),
    ),
  };
}

for (const module of ['FS', 'BTX'] as const) {
  test(`solver4 ${module} native unbounded X retains intervals and matches a large revival amount`, () => {
    const pack = compileOfficial(module);
    const start = initialState(pack, {
      module,
      anniversary: false,
      loops: 2,
      days: 2,
      captain: 'p0',
      discussion: 'allowed',
      y: '',
      x: [],
      incidents: [],
      characters: [
        { id: 'sage', character: '仙人', identity: '平民', initialArea: 'hospital', x: 1000003 },
        { id: 'body', character: '男学生', identity: '平民', initialArea: 'hospital' },
      ],
    });
    start.phase = 'protagonist-abilities';
    start.characters.sage!.counters.goodwill = 5;
    start.characters.body!.status = 'dead';
    start.characters.body!.counters.goodwill = 7;
    let requested = false;
    const end = run(
      pack,
      start,
      (s) => s.phase !== start.phase,
      (s) => {
        const d = s.pending!;
        const request =
          !requested &&
          d.options.find((c) => c.kind === 'ability' && c.ability === 'immortal-revive');
        if (request) {
          requested = true;
          return request;
        }
        return (
          d.options.find((c) => c.kind === 'select' && c.value === 'hospital') ??
          d.options.find((c) => c.kind === 'select' && c.value === 'body')
        );
      },
    );
    assert.ok(requested);
    assert.equal(end.characters.body!.status, 'alive');
    assert.equal(end.characters.body!.counters.goodwill, 1000010);
    const p = profile(start),
      opening = initialPlacementView(start);
    const records = end.observations.protagonists;
    const before = nativeParameterPartition(pack, opening, p, []);
    const after = nativeParameterPartition(pack, opening, p, records);
    assert.notDeepEqual(after, before);
    assert.ok(after.includes(JSON.stringify({ min: 1000003, max: 1000003 })));
    assert.ok(after.some((v) => JSON.parse(v).max === 'unbounded'));
    assert.ok(after.length < 40, 'Interval classes must not enumerate a million X values');
    const search = new NativeContinuation(pack, start, p);
    search.bindIdentities(opening);
    search.bindParameters(opening, p, records);
    const result = search.append(records, 20000);
    assert.equal(result.status, 'complete');
    assert.ok(result.branches, JSON.stringify(result.firstMismatch));
    const possible = new Set(
      result.relation.branches.flatMap((b) => b.domains['@parameter:sage'] ?? []),
    );
    assert.deepEqual([...possible], [JSON.stringify({ min: 1000003, max: 1000003 })]);
  });

  test(`solver4 ${module} native history preserves state across a loop reset`, () => {
    const pack = compileOfficial(module);
    const start = initialState(pack, {
      module,
      anniversary: false,
      loops: 2,
      days: 1,
      captain: 'p0',
      discussion: 'allowed',
      y: '',
      x: [],
      incidents: [],
      characters: [
        { id: 'a', character: '男学生', identity: '平民', initialArea: 'school' },
        { id: 'b', character: '女学生', identity: '平民', initialArea: 'school' },
      ],
    });
    start.phase = 'day-end';
    start.failed = true;
    start.characters.a!.counters.goodwill = 2;
    start.characters.b!.status = 'dead';
    const end = run(pack, start, (s) => s.loop === 2 && s.phase === 'day-start');
    const p = profile(start),
      search = new NativeContinuation(pack, start, p);
    search.bindIdentities(initialPlacementView(start));
    const records = end.observations.protagonists;
    const split = records.findIndex((o) => o.loop === 2);
    assert.ok(split > 0);
    const first = search.append(records.slice(0, split), 10000);
    assert.equal(first.status, 'complete');
    assert.ok(first.branches);
    const rest = search.append(records.slice(split), 10000);
    assert.equal(rest.status, 'complete');
    assert.ok(rest.branches, JSON.stringify(rest.firstMismatch));
    const replay = new NativeContinuation(pack, start, p);
    replay.bindIdentities(initialPlacementView(start));
    const all = replay.append(records, 20000);
    assert.equal(all.status, 'complete');
    assert.ok(all.branches);
    p.store.addProgram('incremental', rest.relation);
    p.store.addProgram('replayed', all.relation);
    assert.ok(p.store.propagate());
    assert.equal(end.characters.a!.counters.goodwill, 0);
    assert.equal(end.characters.b!.status, 'alive');
  });
}

test('solver4 native prefix rejects an impossible public result after all continuations close', () => {
  const pack = compileOfficial('FS');
  const start = initialState(pack, {
    module: 'FS',
    anniversary: false,
    loops: 2,
    days: 1,
    captain: 'p0',
    discussion: 'allowed',
    y: '',
    x: [],
    incidents: [],
    characters: [{ id: 'a', character: '男学生', identity: '平民', initialArea: 'school' }],
  });
  start.phase = 'incident';
  const end = run(pack, start, (s) => s.phase !== start.phase);
  const records = clone(end.observations.protagonists);
  assert.ok(records[0]);
  records[0].data = { impossible: true };
  const p = profile(start),
    search = new NativeContinuation(pack, start, p);
  const partial = search.append(records, 0);
  assert.equal(partial.status, 'partial');
  assert.ok(partial.branches);
  const complete = search.resume(10000);
  assert.equal(complete.status, 'complete');
  assert.equal(complete.branches, 0);
  p.store.addProgram('contradiction', complete.relation);
  assert.equal(p.store.propagate(), false);
});

test('solver4 complete FS history can be resumed without revoking still-valid factor proofs', () => {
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
  assert.ok(initialized.state);
  const start = initialized.state,
    opening = initialPlacementView(start);
  const end = run(pack, start, (s) => s.day === 2 && s.phase === 'day-start');
  const solver = new Solver4(pack, opening, 'p0', { nativeWorkLimit: 0 });
  solver.setHypotheses(
    setup.characters.map((c) => ({ key: 'identity:' + c.id, value: c.identity })),
  );
  solver.append(end.observations.protagonists);
  assert.equal(solver.snapshot().coverage.status, 'partial');
  const previous = solver
    .snapshot()
    .conclusions.filter((c) => c.active && c.proposition.kind === 'factor')
    .map((c) => c.id);
  for (let i = 0; i < 8 && solver.snapshot().coverage.status === 'partial'; i++)
    solver.refine(10000);
  const view = solver.snapshot();
  assert.equal(view.status, 'consistent');
  assert.equal(view.coverage.status, 'complete');
  assert.ok(previous.every((id) => view.conclusions.find((c) => c.id === id)?.active));
  assert.equal(
    solver.compatible(
      setup.characters.map((c) => ({ key: 'identity:' + c.id, value: c.identity })),
    ),
    'not-ruled-out',
  );
  const rebuilt = solver.reconstruct();
  rebuilt.refine(10000);
  assert.deepEqual(view.candidates, rebuilt.snapshot().candidates);
  assert.deepEqual(solver.evidence(), end.observations.protagonists);
});

for (const character of ['转校生', '神灵'])
  test(`solver4 native anchored ${character} appearance retracts absent-roster conclusions and replays`, () => {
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
      incidents: character === '神灵' ? [{ day: 2, name: '自杀', culprit: 'b' }] : [],
      characters: [
        {
          id: 'late',
          character,
          identity: character === '神灵' ? '杀手' : '关键人物',
          initialArea: pack.characters[character]!.initial[0]!,
          ...(character === '神灵' ? { enterLoop: 2 } : { enterDay: 1 }),
        },
        {
          id: 'b',
          character: '女学生',
          identity: character === '神灵' ? '关键人物' : '杀手',
          initialArea: 'school' as const,
        },
        { id: 'c', character: '巫女', identity: '主谋', initialArea: 'shrine' as const },
        { id: 'd', character: '男学生', identity: '传谣人', initialArea: 'school' as const },
      ],
    };
    const initialized = initializeDiscussion(pack, setup);
    assert.ok(initialized.state, JSON.stringify(initialized.diagnostics));
    const start = initialized.state,
      opening = initialPlacementView(start);
    const solver = new Solver4(pack, opening, 'p0', { nativeWorkLimit: 0 });
    solver.append(start.observations.protagonists);
    assert.equal(solver.snapshot().candidates['rule:Y']!['谋杀计划'], 'excluded');
    const next = run(
      pack,
      start,
      (s) => s.phase === 'mastermind-cards' && s.loop === (character === '神灵' ? 2 : 1),
      (s) => {
        const d = s.pending!;
        if (d.kind === 'cards')
          return {
            kind: 'cards',
            placements:
              d.actor === 'mastermind'
                ? [
                    { card: 'mastermind-4', target: 'b' },
                    { card: 'mastermind-3', target: 'c' },
                    { card: 'mastermind-8', target: 'd' },
                  ]
                : [
                    {
                      card: d.actor + '-3',
                      target: ({ p0: 'b', p1: 'c', p2: 'd' } as const)[d.actor],
                    },
                  ],
          };
        return (
          d.options.find(
            (c) => c.kind === 'ability' && c.owner === 'd' && c.ability === 'gossip',
          ) ?? d.options.find((c) => c.kind === 'select' && c.value === 'b')
        );
      },
    );
    solver.append(next.observations.protagonists, setup.characters);
    assert.notEqual(solver.snapshot().candidates['rule:Y']!['谋杀计划'], 'excluded');
    solver.setHypotheses(
      setup.characters.map((c) => ({ key: 'identity:' + c.id, value: c.identity })),
    );
    for (let i = 0; i < 4 && solver.snapshot().coverage.status === 'partial'; i++)
      solver.refine(10000);
    assert.equal(solver.snapshot().status, 'consistent');
    assert.notEqual(solver.snapshot().candidates['rule:Y']!['谋杀计划'], 'excluded');
    assert.equal(solver.snapshot().stats.rebuilds, 1);
    assert.deepEqual(solver.evidence(), next.observations.protagonists);
    assert.notEqual(
      solver.compatible(
        setup.characters.map((c) => ({ key: 'identity:' + c.id, value: c.identity })),
      ),
      'excluded',
    );
    const rebuilt = solver.reconstruct();
    rebuilt.refine(40000);
    assert.deepEqual(solver.snapshot().candidates, rebuilt.snapshot().candidates);
  });
