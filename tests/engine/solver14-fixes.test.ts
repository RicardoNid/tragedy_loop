import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { Solver4, compileSetup } from '../../packages/engine/src/solver4/index.js';
import { NativeConditionCompiler } from '../../packages/engine/src/runtime/knowledge-native-condition.js';
import { IncidentSuppression } from '../../packages/engine/src/runtime/knowledge-incident-areas.js';
import { publicCardStates, type Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { ConstraintStore, programConstraint } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import { canonical, zeroCounters } from '../../packages/engine/src/runtime/model.js';
import { immutableData } from '../../packages/engine/src/runtime/immutable-data.js';
import { ConclusionStore } from '../../packages/engine/src/solver4/proof-store.js';
import { act, character, lab, phase } from '../comprehensive/harness.js';

function opening(module: PlayerView['module'] = 'FS'): PlayerView {
  return { revision: 0, module, anniversary: false, loops: 2, days: 2, loop: 1, day: 1,
    phase: 'discussion', captain: 'p0', discussionAllowed: true, boards: { hospital: 0, shrine: 0, city: 0, school: 0 },
    characters: [ ['a', '临时工', 'city'], ['b', '女学生', 'school'], ['c', '巫女', 'shrine'] ].map(([id, character, area]) =>
      ({ id: id!, character: character!, area: area as 'city', status: 'alive', counters: zeroCounters() })),
    incidents: [], hands: {}, placements: [], observations: [] };
}
const end = (sequence: number, type: Observation['type'], data: Observation['data'] = {}): Observation =>
  ({ sequence, type, data, phase: 'loop-end', loop: 1, day: 2 });

for (const intrigue of [1, 2]) for (const result of ['failure', 'closed', 'open'] as const)
  test(`replacement retains inherited role; fixed civilian does not steal it: intrigue=${intrigue}, ${result}`, () => {
    const view = opening(); view.boards.city = intrigue;
    view.roster = view.characters.map(({ id, character }) => ({ id, character }));
    const pack = compileOfficial('FS'), s = new Solver4(pack, view, 'protagonists', { nativeWorkLimit: 0 });
    s.setHypotheses([{ key: 'rule:Y', value: '复仇的火种' }, { key: 'rule:X', value: '流言四起' }]);
    s.append([end(1, 'boundary')]);
    if (result === 'failure') s.append([end(2, 'failure', { result: 'protagonist-failure' })]);
    if (result === 'closed') s.append([{ ...end(2, 'boundary'), phase: 'finished', completion: {
      scope: 'window', phase: 'loop-end', loop: 1, day: 2, interrupted: false } }]);
    const outcome = s.compatible([{ key: 'identity:a', value: '主谋' }, { key: 'identity:b', value: '传谣人' }, { key: 'identity:c', value: '平民' }]);
    assert.equal(outcome === 'excluded', result === 'failure' ? intrigue < 2 : result === 'closed' && intrigue >= 2,
      JSON.stringify(s.sourceTrace()));
    assert.equal(s.snapshot().candidates['identity:a_replacement'], undefined);
  });

test('replacement status is public state; inherited role shares the original slot; fixed role adds no domain', () => {
  const pack = compileOfficial('FS'), view = opening(), states = publicCardStates(pack, view);
  assert.equal(states.find(c => c.id === 'a_replacement')?.status, 'absent');
  const profile = { id: 'p', y: '复仇的火种', x: ['流言四起'], identityCounts: {}, active: true,
    store: new ConstraintStore(new Map([['identity:a', new Set(['平民', '主谋', '传谣人'])]])) } as Profile;
  const compiler = new NativeConditionCompiler(profile, { pack, clock: end(1, 'boundary'), characters: new Map(states.map(c => [c.id, c])),
    boards: view.boards, days: view.days, loops: view.loops }, view, 'test', { native: 'fixedIdentity/construction' });
  assert.deepEqual(compiler.read({ field: 'identity', target: 'a' }), { constant: '平民' });
  assert.equal(profile.store.domains.size, 1);
  compiler.require(compiler.condition({ cmp: 'eq', left: { field: 'identity', target: 'a_replacement' }, right: '主谋' }));
  assert.ok(profile.store.propagate()); assert.deepEqual([...profile.store.values('identity:a')], ['主谋']);
  assert.ok(!compiler.select({ kind: 'alive' }).some(([id]) => id === 'a_replacement'));
  assert.ok(compiler.select({ kind: 'cards' }).some(([id]) => id === 'a_replacement'));
  view.characters.push({ id: 'a_replacement', character: '临时工？', area: 'city', status: 'alive', counters: zeroCounters() });
  assert.equal(publicCardStates(pack, view).find(c => c.id === 'a_replacement')?.status, 'alive');
  assert.ok(compileSetup(pack, view).branches.every(p => !('identity:a_replacement' in p.domains)));
});

function suppression(options: { territory?: 'school' | 'city'; ownerStatus?: 'alive' | 'dead' | 'absent'; disable?: boolean } = {}) {
  const pack = structuredClone(compileOfficial('MZ'));
  if (options.disable) pack.identities['预言家']!.sameAreaIncidentSuppression = false;
  const view = opening('MZ'); view.territory = options.territory ?? 'school'; view.incidents = [{ day: 1, name: '医院事故' }];
  view.characters = [
    { id: 'a', character: '大人物', area: 'city', status: options.ownerStatus ?? 'alive', counters: zeroCounters() },
    { id: 'b', character: '学者', area: 'school', status: 'alive', counters: { ...zeroCounters(), paranoia: 2 } },
    { id: 'c', character: '职员', area: 'city', status: 'alive', counters: { ...zeroCounters(), paranoia: 2 } },
  ];
  const profile = { id: 'p', y: '魔爪渐进', x: ['灭亡讴歌', '爱与恨的螺旋'], identityCounts: {}, active: true,
    store: new ConstraintStore(new Map([['identity:a', new Set(['预言家'])], ['identity:b', new Set(['邪教徒'])],
      ['identity:c', new Set(['忍者'])], ['event:1', new Set(['医院事故'])], ['culprit:1', new Set(['b'])]])) } as Profile;
  const o: Observation = { sequence: 1, type: 'incident', phase: 'incident', loop: 1, day: 1, data: { day: 1, name: '医院事故', occurred: false } };
  const compiled = new IncidentSuppression(pack, profile, view, { pack, clock: o, days: 2, loops: 2,
    boards: view.boards, characters: new Map(view.characters.map(c => [c.id, c])) }, o);
  return { pack, view, profile, compiled };
}
for (const occurred of [false, true]) test(`prophet boss changes ability reach, never culprit area; occurred=${occurred}`, () => {
  const { compiled, profile, view } = suppression();
  compiled.qualify('医院事故', 'b', occurred, false);
  assert.ok(profile.store.propagate());
  assert.deepEqual([...profile.store.values('incident-trigger-area:1:1:a')], [JSON.stringify(occurred ? 'actual' : 'territory')]);
  assert.equal(view.characters[0]!.area, 'city'); assert.equal(view.characters[1]!.area, 'school');
  assert.ok(profile.store.constraints.every(c => c.program));
  const replay = new ConstraintStore(profile.store.domains);
  for (const c of profile.store.constraints) replay.add(programConstraint(c.name, JSON.parse(JSON.stringify(c.program))));
  assert.ok(replay.propagate());
});
for (const ownerStatus of ['dead', 'absent'] as const) test(`a ${ownerStatus} prophet cannot supply territory suppression`, () => {
  const { compiled, profile } = suppression({ ownerStatus });
  compiled.qualify('医院事故', 'b', false, false);
  assert.equal(profile.store.propagate(), false);
});

for (const replacementStatus of ['absent', 'alive'] as const)
  test(`fixed civilian cannot act as prophet; inherited replacement is ${replacementStatus}`, () => {
    const { pack, profile, view } = suppression();
    view.characters[0]!.character = '临时工'; view.characters[0]!.area = 'school';
    view.roster = view.characters.map(({ id, character }) => ({ id, character }));
    view.characters.push({ id: 'a_replacement', character: '临时工？', status: replacementStatus,
      area: 'school', counters: zeroCounters() });
    const o: Observation = { sequence: 1, type: 'incident', phase: 'incident', loop: 1, day: 1,
      data: { day: 1, name: '医院事故', occurred: false } };
    const compiled = new IncidentSuppression(pack, profile, view, { pack, clock: o, days: 2, loops: 2,
      boards: view.boards, characters: new Map(view.characters.map(c => [c.id, c])) }, o);
    compiled.qualify('医院事故', 'b', false, false);
    assert.equal(profile.store.propagate(), replacementStatus === 'alive');
    assert.ok(!profile.store.domains.has('identity:a_replacement'));
  });
test('editing native suppression Condition changes inference; the role name is not a hidden replacement rule', () => {
  const { compiled, profile } = suppression({ disable: true }); compiled.qualify('医院事故', 'b', false, false);
  assert.equal(profile.store.propagate(), false);
});
test('one incident ability cannot simultaneously use actual area and territory', () => {
  const { compiled, profile } = suppression();
  for (const id of ['b', 'c']) {
    const term = compiled.sources(id); assert.ok('key' in term);
    profile.store.add(programConstraint(id, { kind: 'table', keys: [term.key], rows: [{ [term.key]: ['true'] }] }));
  }
  assert.equal(profile.store.propagate(), false);
});

for (const mode of ['actual', 'territory'] as const) test(`forward prophet uses ${mode}, while event area stays actual`, () => {
  const l = lab('MZ');
  character(l, 'a', '大人物', '预言家', 'city');
  l.state.setup.characters.find(c => c.id === 'a')!.territory = 'school';
  character(l, 'b', '女学生', '平民', 'school').counters.paranoia = 4;
  l.state.setup.incidents = [{ day: 1, name: '自杀', culprit: 'b' }];
  phase(l, 'incident');
  assert.ok(l.state.pending?.options.some(c => c.kind === 'select' && c.value === mode));
  act(l, { kind: 'select', value: mode });
  const report = l.state.observations.protagonists.find(o => o.type === 'incident');
  assert.equal(report?.data.occurred, mode === 'actual');
  assert.equal(l.state.characters.a!.area, 'city');
  assert.equal(l.state.characters.b!.area, 'school');
});

test('a boss who is the culprit cannot relocate the event effect to their territory', () => {
  const l = lab('BTX');
  character(l, 'a', '大人物', '平民', 'city').counters.paranoia = 4;
  l.state.setup.characters.find(c => c.id === 'a')!.territory = 'school';
  character(l, 'b', '女学生', '平民', 'city');
  character(l, 'c', '男学生', '平民', 'school');
  l.state.setup.incidents = [{ day: 1, name: '谋杀', culprit: 'a' }];
  phase(l, 'incident');
  assert.ok(l.state.observations.protagonists.some(o => o.type === 'incident' && o.data.occurred));
  assert.equal(l.state.characters.b!.status, 'dead');
  assert.equal(l.state.characters.c!.status, 'alive');
});
test('proof snapshots share immutable payloads, retain old validity, and isolate mutable input data', () => {
  const source = { nested: ['old'] }, frozen = immutableData(source);
  source.nested[0] = 'new'; assert.equal(frozen.nested[0], 'old');
  assert.equal(immutableData(frozen), frozen); assert.equal(canonical(frozen), '{"nested":["old"]}');
  assert.throws(() => frozen.nested.push('bad'));
  const graph = new ConclusionStore(), record = { kind: 'record' as const, id: 'r', version: '1' };
  graph.set(record);
  graph.add({ kind: 'candidate', key: 'identity:a', value: '平民', judgment: 'excluded' }, {
    dependencies: [record], rules: [], binding: { observer: 'protagonists', through: 1, producer: 'projection', subjects: [] } });
  const before = graph.snapshot(), same = graph.snapshot();
  assert.equal(before.conclusions[0]!.proposition, same.conclusions[0]!.proposition);
  graph.set({ kind: 'record', id: 'r' });
  assert.equal(before.conclusions[0]!.active, true); assert.equal(graph.snapshot().conclusions[0]!.active, false);
});
