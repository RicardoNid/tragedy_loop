import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { PlayerView, Observation } from '../../packages/contracts/src/game.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { NativeConditionCompiler } from '../../packages/engine/src/runtime/knowledge-native-condition.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';

function opening(module: PlayerView['module'] = 'BTX'): PlayerView {
  return { revision: 0, module, anniversary: false, loops: 2, days: 3, loop: 1, day: 1,
    phase: 'discussion', captain: 'p0', discussionAllowed: true,
    boards: { hospital: 0, shrine: 0, city: 0, school: 0 }, incidents: [], hands: {}, placements: [], observations: [],
    characters: [['a', '巫女', 'shrine'], ['b', '女学生', 'school'], ['c', '住院患者', 'hospital'], ['d', '学者', 'hospital']]
      .map(([id, character, area]) => ({ id: id!, character: character!, area: area as 'hospital', status: 'alive', counters: zeroCounters() })) };
}
const boundary = (sequence: number, phase: Observation['phase']): Observation =>
  ({ sequence, type: 'boundary', data: {}, loop: 1, day: 1, phase });

for (const intrigue of [1, 2]) for (const otherSource of [false, true])
  test(`gossip sources include acquired abilities without consuming the gossip quota: school=${intrigue}, other=${otherSource}`, () => {
    const view = opening(); view.boards.school = intrigue;
    const solver = new Solver4(compileOfficial('BTX'), view, 'protagonists', { nativeWorkLimit: 0 });
    const truth = [{ key: 'rule:Y', value: '巨大定时炸弹X' },
      ...['未知因子Χ', '流言四起'].map(value => ({ key: 'rule:X', value })),
      ...['魔女', otherSource ? '平民' : '传谣人', otherSource ? '传谣人' : '平民', '不安定因子']
        .map((value, i) => ({ key: 'identity:' + 'abcd'[i], value }))];
    solver.append([boundary(1, 'mastermind-abilities')]);
    assert.notEqual(solver.compatible(truth), 'excluded');
    solver.append([{ ...boundary(2, 'mastermind-abilities'), type: 'character', simultaneousSize: 1,
      data: { character: 'd', area: 'hospital', status: 'alive', counters: { ...zeroCounters(), paranoia: 1 } } }]);
    assert.equal(solver.compatible(truth) === 'excluded', intrigue < 2 && !otherSource);
    assert.deepEqual(solver.snapshot().candidates, solver.reconstruct().snapshot().candidates);
  });

for (const intrigue of [1, 2]) for (const result of ['failure', 'closed', 'open'] as const)
  test(`acquired mandatory key death uses the same gate for observed and missing failure: city=${intrigue}, ${result}`, () => {
    const view = opening(); view.boards.city = intrigue;
    view.characters[2]!.counters.paranoia = 3;
    const solver = new Solver4(compileOfficial('BTX'), view, 'protagonists', { nativeWorkLimit: 0 });
    const truth = [{ key: 'rule:Y', value: '巨大定时炸弹X' },
      ...['未知因子Χ', '妄想扩大病毒'].map(value => ({ key: 'rule:X', value })),
      ...['魔女', '传谣人', '平民', '不安定因子'].map((value, i) => ({ key: 'identity:' + 'abcd'[i], value }))];
    solver.setHypotheses(truth.filter(l => l.key.startsWith('rule:')));
    assert.notEqual(solver.compatible(truth), 'excluded', 'setup must be legal');
    solver.append([boundary(1, 'day-end'), { ...boundary(2, 'day-end'), type: 'character', simultaneousSize: 1,
      data: { character: 'd', area: 'hospital', status: 'dead', counters: zeroCounters() } }]);
    if (result === 'failure') solver.append([{ ...boundary(3, 'day-end'), type: 'failure', data: { result: 'protagonist-failure' } }]);
    if (result === 'closed') solver.append([{ ...boundary(3, 'loop-end'), completion: {
      scope: 'window', phase: 'day-end', loop: 1, day: 1, interrupted: false } }]);
    // The living civilian at paranoia 3 becomes the serial killer and supplies
    // the death. The victim acquires key-death only above the city threshold.
    assert.equal(solver.compatible(truth) === 'excluded', result === 'failure' ? intrigue < 2 : result === 'closed' && intrigue >= 2, JSON.stringify(solver.sourceTrace()));
  });

const samples = [
  ['BTX', '不安定因子', '传谣人', 1, 0, 1, [], false],
  ['BTX', '不安定因子', '传谣人', 2, 0, 1, [], true],
  ['BTX', '不安定因子', '关键人物', 2, 0, 1, [], true],
  ['WM', '无面者', '传谣人', 0, 1, 1, [], true],
  ['WM', '无面者', '传谣人', 0, 2, 1, [], false],
  ['WM', '无面者', '深潜者', 0, 2, 1, [], true],
  ['WM', '偏执狂', '关键人物', 0, 0, 1, [], false],
  ['WM', '偏执狂', '关键人物', 0, 0, 1, ['深渊之都的私语'], true],
  ['LL', '怪杰', '传谣人', 0, 0, 2, [], false],
  ['LL', '怪杰', '主谋', 0, 0, 3, [], true],
  ['LL', '怪杰', '杀人狂', 0, 0, 3, [], true],
  ['AHR', '平民/杀人狂', '杀人狂', 0, 1, 1, [], true],
] as const;
for (const [module, slot, ability, intrigue, ex, day, x, expected] of samples)
  test(`native hasAbility: ${module} ${slot} / ${ability} board=${intrigue} ex=${ex} day=${day} plots=${x}`, () => {
    const view = opening(module); view.boards.school = view.boards.city = intrigue;
    const pack = compileOfficial(module), profile = { id: 'test', y: '', x: [...x], identityCounts: {}, active: true,
      store: new ConstraintStore(new Map([['identity:d', new Set([slot])]])) } as Profile;
    const compiler = new NativeConditionCompiler(profile, { pack, clock: { loop: 1, day, phase: 'day-end' }, ex,
      characters: new Map(view.characters.map(c => [c.id, c])), boards: view.boards, days: 3, loops: 2 }, view, 'test', {});
    assert.deepEqual(compiler.condition({ hasAbility: ability, target: 'd' }), { constant: expected });
    assert.deepEqual([...profile.store.values('identity:d')], [slot]);
  });

test('unknown lifecycle flag retains both identities and correlates identity with ability', () => {
  const view = opening('MZ'), pack = compileOfficial('MZ');
  const profile = { id: 'test', y: '因果之绊', x: [], identityCounts: {}, active: true,
    store: new ConstraintStore(new Map([['identity:d', new Set(['平民'])]])) } as Profile;
  const compiler = new NativeConditionCompiler(profile, { pack, clock: boundary(1, 'day-end'), ex: 0,
    characters: new Map(view.characters.map(c => [c.id, c])), boards: view.boards, days: 3, loops: 2 }, view, 'test', {});
  compiler.require(compiler.condition({ hasAbility: '关键人物', target: 'd' }));
  compiler.require(compiler.condition({ cmp: 'eq', left: { field: 'identity', target: 'd' }, right: '平民' }));
  assert.equal(profile.store.propagate(), false);
});
