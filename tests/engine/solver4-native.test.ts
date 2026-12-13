import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { NativeConditionCompiler } from '../../packages/engine/src/runtime/knowledge-native-condition.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';

function opening(module: 'FS' | 'BTX', count = 6): PlayerView {
  return {
    revision: 0,
    module,
    anniversary: false,
    loops: 3,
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
        area: i < 2 ? 'school' : i < 4 ? 'shrine' : 'city',
        status: 'alive',
        counters: zeroCounters(),
      })),
    incidents: [],
    placements: [],
    hands: {},
    observations: [],
  };
}
function observation(
  sequence: number,
  type: Observation['type'],
  data: Observation['data'],
  phase: Observation['phase'] = 'loop-end',
): Observation {
  return { sequence, type, data, phase, loop: 1, day: 2 };
}
function closure(sequence = 2, interrupted = false): Observation {
  return {
    ...observation(sequence, 'boundary', {}, 'final-guess'),
    completion: {
      scope: 'window',
      loop: 1,
      day: 2,
      phase: 'loop-end',
      interrupted,
    },
  };
}

for (const [module, plot, board] of [
  ['FS', '守护此地', 'school'],
  ['BTX', '被封印的邪灵', 'shrine'],
] as const)
  for (const intrigue of [1, 2])
    for (const closed of [false, true])
      test(`solver4 ${module} mandatory ${plot} intrigue=${intrigue} closed=${closed}`, () => {
        const view = opening(module);
        view.boards[board] = intrigue;
        const s = new Solver4(compileOfficial(module), view);
        s.append([observation(1, 'boundary', {})]);
        if (closed) s.append([closure()]);
        assert.equal(
          s.snapshot().candidates['rule:Y']![plot] === 'excluded',
          closed && intrigue === 2,
        );
      });

for (const plot of ['复仇的火种', '巨大定时炸弹X'] as const)
  test(`solver4 ${plot} binds initial area and effective identity in both failure directions`, () => {
    const module = plot === '复仇的火种' ? 'FS' : 'BTX',
      role = plot === '复仇的火种' ? '主谋' : '魔女';
    const view = opening(module);
    view.boards.school = 2;
    const s = new Solver4(compileOfficial(module), view);
    s.setHypotheses([{ key: 'rule:Y', value: plot }]);
    s.append([observation(1, 'boundary', {}), closure()]);
    assert.equal(s.snapshot().candidates['identity:0']![role], 'excluded');
    assert.notEqual(s.snapshot().candidates['identity:2']![role], 'excluded');
    assert.deepEqual(s.snapshot().candidates, s.reconstruct().snapshot().candidates);
    const positive = new Solver4(compileOfficial(module), view);
    positive.setHypotheses([{ key: 'rule:Y', value: plot }]);
    positive.append([
      observation(1, 'boundary', {}),
      observation(2, 'failure', { result: 'protagonist-failure' }),
    ]);
    assert.equal(positive.compatible([{ key: 'identity:2', value: role }]), 'excluded');
    assert.notEqual(positive.compatible([{ key: 'identity:0', value: role }]), 'excluded');
  });

test('solver4 contract loss excludes only the key with enough intrigue; interrupted and already-failed windows retain it', () => {
  for (const mode of ['complete', 'interrupted', 'already-failed'] as const) {
    const view = opening('BTX');
    view.characters[0]!.counters.intrigue = 2;
    view.characters[0]!.character = '女学生';
    view.characters[1]!.character = '男学生';
    const s = new Solver4(compileOfficial('BTX'), view);
    s.setHypotheses([{ key: 'rule:Y', value: '和我签订契约吧！' }]);
    const records = [observation(1, 'boundary', {})];
    if (mode === 'already-failed')
      records.push(observation(2, 'failure', { result: 'protagonist-failure' }));
    records.push(closure(records.length + 1, mode === 'interrupted'));
    s.append(records);
    assert.equal(
      s.snapshot().candidates['identity:0']!['关键人物'] === 'excluded',
      mode === 'complete',
      mode,
    );
  }
});

test('solver4 occurrence history remains linked to the future-change loop obligation', () => {
  const view = opening('BTX');
  view.incidents = [{ day: 1, name: '蝴蝶效应' }];
  view.characters[0]!.counters.paranoia = 2;
  for (const occurred of [false, true]) {
    const s = new Solver4(compileOfficial('BTX'), view);
    s.append([
      { ...observation(1, 'boundary', {}, 'incident'), day: 1 },
      { ...observation(2, 'incident', { day: 1, occurred }, 'incident'), day: 1 },
      observation(3, 'boundary', {}),
      closure(4),
    ]);
    assert.equal(s.snapshot().candidates['rule:Y']!['改变未来'] === 'excluded', occurred);
  }
});

for (const paranoia of [2, 3])
  test(`solver4 effective identity disclosure binds the virus threshold at ${paranoia}`, () => {
    const view = opening('BTX');
    view.characters[0]!.counters.paranoia = paranoia;
    const s = new Solver4(compileOfficial('BTX'), view);
    s.setHypotheses([{ key: 'rule:X', value: '妄想扩大病毒' }]);
    s.append([
      observation(1, 'identity', { character: '0', identity: '杀人狂' }, 'protagonist-abilities'),
    ]);
    assert.equal(s.snapshot().candidates['identity:0']!['平民'] === 'excluded', paranoia === 2);
    assert.notEqual(s.snapshot().status, 'contradiction');
  });

test('solver4 copycat report is a complete equality set, including omitted living characters', () => {
  const view = opening('BTX');
  view.characters[5]!.character = '模仿犯';
  const s = new Solver4(compileOfficial('BTX'), view);
  s.append([
    observation(1, 'identity', { sameIdentityAs: '5', characters: ['0'] }, 'protagonist-abilities'),
  ]);
  assert.equal(
    s.compatible([
      { key: 'identity:5', value: '平民' },
      { key: 'identity:0', value: '传谣人' },
    ]),
    'excluded',
  );
  assert.equal(
    s.compatible([
      { key: 'identity:5', value: '平民' },
      { key: 'identity:1', value: '平民' },
    ]),
    'excluded',
  );
});

test('solver4 quantified native condition stays a circuit and preserves a joint constraint', () => {
  const view = opening('BTX');
  view.characters = Array.from({ length: 18 }, (_, i) => ({
    ...view.characters[0]!,
    id: String(i),
  }));
  const p: Profile = {
    id: 'quantified',
    y: '和我签订契约吧！',
    x: [],
    identityCounts: {},
    active: true,
    store: new ConstraintStore(
      new Map(view.characters.map((c) => ['identity:' + c.id, new Set(['平民', '关键人物'])])),
    ),
  };
  const compiler = new NativeConditionCompiler(
    p,
    {
      pack: compileOfficial('BTX'),
      clock: { loop: 1, day: 1, phase: 'loop-end' },
      days: 2,
      loops: 3,
      characters: new Map(view.characters.map((c) => [c.id, c])),
      boards: view.boards,
    },
    view,
    'test',
    { native: 'count' },
  );
  compiler.require(
    compiler.condition({
      cmp: 'ge',
      left: {
        count: {
          kind: 'alive',
          where: {
            cmp: 'eq',
            left: { field: 'identity', target: '$it' },
            right: '关键人物',
          },
        },
      },
      right: 1,
    }),
  );
  assert.ok(p.store.propagate());
  assert.ok(
    p.store.constraints.length < 100,
    'Must factor count, never enumerate 2^18 identity combinations',
  );
  for (let i = 0; i < 17; i++) p.store.narrow('identity:' + i, ['平民']);
  assert.ok(p.store.propagate());
  assert.deepEqual([...p.store.values('identity:17')], ['关键人物']);
});
