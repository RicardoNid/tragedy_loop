import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';
import type { PlayerView, Observation } from '../../packages/contracts/src/game.js';

function opening(module: PlayerView['module']): PlayerView {
  const characters: PlayerView['characters'] = [
    { id: 'a', character: '女学生', area: 'school', status: 'alive', counters: zeroCounters() },
    { id: 'b', character: '男学生', area: 'school', status: 'alive', counters: zeroCounters() },
    { id: 'c', character: '学者', area: 'hospital', status: 'alive', counters: zeroCounters() },
    { id: 'd', character: '职员', area: 'city', status: 'alive', counters: zeroCounters() },
  ];
  return { revision: 0, module, anniversary: false, loops: 2, days: 1, loop: 1, day: 1,
    phase: 'discussion', captain: 'p0', discussionAllowed: true,
    boards: { hospital: 0, shrine: 0, city: 0, school: 0 }, incidents: [], hands: {}, placements: [], observations: [],
    characters, roster: characters.map(({ id, character }) => ({ id, character })) };
}
const record = (sequence: number, phase: Observation['phase'], type: Observation['type'], data: Observation['data'] = {}): Observation =>
  ({ sequence, type, data, loop: 1, day: 1, phase });

for (const count of [1, 2]) for (const alternative of [false, true])
  test(`solver1 retains acquired gossip independently of the identity quota: school=${count}, alternative=${alternative}`, () => {
    const view = opening('BTX'); view.boards.school = count;
    if (alternative) view.characters[0]!.area = 'hospital';
    const one = new LiveKnowledge(compileOfficial('BTX'), view);
    const records = ['巨大定时炸弹X', '未知因子Χ', '流言四起'].map((rule, index) =>
      record(index + 1, 'discussion', 'rule', { rule }));
    records.push(record(4, 'mastermind-abilities', 'boundary'), {
      ...record(5, 'mastermind-abilities', 'character', {
        character: 'c', area: 'hospital', status: 'alive', counters: { ...zeroCounters(), paranoia: 1 },
      }), simultaneousSize: 1,
    });
    one.append(records, 0, records.length);
    assert.equal(one.snapshot().identities.c?.includes('不安定因子') ?? false, count === 2 || alternative);
    if (count === 2) assert.ok(one.snapshot().scope?.alternatives?.some(a => a.includes('当前身份：不安定因子')));
  });

for (const [module, rule, board] of [['FS', '守护此地', 'school'], ['BTX', '被封印的邪灵', 'shrine']] as const)
  for (const count of [1, 2]) for (const window of ['open', 'closed', 'interrupted'] as const)
    test(`solver1 native mandatory absence ${module} ${count} ${window}`, () => {
      const view = opening(module); view.boards[board] = count;
      const one = new LiveKnowledge(compileOfficial(module), view);
      const records = [record(1, 'loop-end', 'boundary')];
      if (window !== 'open') records.push({ ...record(2, 'finished', 'boundary'), completion: {
        scope: 'window', loop: 1, day: 1, phase: 'loop-end', interrupted: window === 'interrupted' } });
      one.append(records, 0, records.length);
      assert.equal(one.snapshot().rules.includes(rule), !(count === 2 && window === 'closed'));
    });

test('solver4 checks a singleton incident settlement against the pre-report living state', () => {
  const view = opening('MC'); view.incidents = [{ day: 1, name: '自杀' }];
  view.characters.push(
    { id: 'e', character: '巫女', area: 'shrine', status: 'alive', counters: zeroCounters() },
    { id: 'f', character: '住院患者', area: 'hospital', status: 'alive', counters: zeroCounters() });
  view.roster = view.characters.map(({ id, character }) => ({ id, character }));
  for (const c of view.characters) c.counters.paranoia = 4;
  const four = new Solver4(compileOfficial('MC'), view, 'protagonists', { nativeWorkLimit: 0 });
  four.setHypotheses([{ key: 'rule:Y', value: '事件交织的罗网' },
    { key: 'rule:X', value: '我是名侦探' }, { key: 'rule:X', value: '愚者之舞' }]);
  const prefix = [record(1, 'incident', 'boundary'), record(2, 'incident', 'incident', { day: 1, name: '自杀', occurred: true })];
  four.append(prefix);
  assert.notEqual(four.compatible([{ key: 'culprit:1', value: 'a' }]), 'excluded');
  const death: Observation = { ...record(3, 'incident', 'character', {
    character: 'c', area: 'hospital', status: 'dead', counters: { ...zeroCounters(), paranoia: 4 } }), simultaneousSize: 1 };
  four.append([death]);
  assert.equal(four.compatible([{ key: 'culprit:1', value: 'a' }]), 'excluded');
  assert.notEqual(four.compatible([{ key: 'culprit:1', value: 'c' }]), 'excluded');
  assert.deepEqual(four.snapshot().candidates, four.reconstruct().snapshot().candidates);
});
