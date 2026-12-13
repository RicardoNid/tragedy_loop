import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { Solver4, compileSourceRules } from '../../packages/engine/src/solver4/index.js';
import { sourceRuleId } from '../../packages/engine/src/runtime/source-rules.js';
import { compileEffects } from '../../packages/engine/src/runtime/knowledge-effects.js';
import { compileEffectInference } from '../../packages/engine/src/runtime/knowledge-inference.js';
import { executeEffectInference } from '../../packages/engine/src/runtime/knowledge-pruning.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';

function opening(module: 'FS' | 'BTX' = 'FS', count = 3): PlayerView {
  return {
    revision: 0, module, anniversary: false, loops: 3, days: 2, loop: 1, day: 1,
    phase: 'discussion', captain: 'p0', discussionAllowed: true,
    boards: { hospital: 0, shrine: 0, city: 0, school: 0 },
    characters: ['男学生', '女学生', '巫女', '大小姐', '刑警', '偶像'].slice(0, count).map((character, i) => ({
      id: String(i), character, status: 'alive', area: i < 2 ? 'school' : i < 4 ? 'shrine' : 'city', counters: zeroCounters(),
    })), incidents: [], hands: {}, placements: [], observations: [],
  };
}
function obs(sequence: number, type: Observation['type'], data: Observation['data'],
  phase: Observation['phase'] = 'mastermind-abilities'): Observation {
  return { sequence, type, data, loop: 1, day: 1, phase };
}

test('source catalog covers every native field and program with both arrival dependencies and provenance', () => {
  for (const module of ['FS', 'BTX', 'MZ', 'MC', 'HSA', 'WM', 'AHR', 'LL'] as const) {
    const pack = compileOfficial(module, true), rules = compileSourceRules(pack);
    for (const [kind, defs] of [['identity', pack.identities], ['character', pack.characters], ['plot', pack.plots], ['incident', pack.incidents]] as const)
      for (const [owner, def] of Object.entries(defs)) {
        assert.ok(rules.has(sourceRuleId(kind, owner, '/declaration')));
        for (const [field, value] of Object.entries(def)) {
          if (['name', 'source', 'supported', 'abilities'].includes(field) || value === undefined) continue;
          const rule = rules.get(sourceRuleId(kind, owner, '/' + field));
          assert.ok(rule, `${module}/${kind}/${owner}/${field}`);
          assert.deepEqual(rule.native, value);
        }
      }
    for (const rule of rules.values()) {
      assert.ok(rule.evidence.length);
      for (const key of ['deity', 'transferStudent'] as const) {
        assert.ok(rule.arrival[key].evidence.length);
        assert.equal(typeof rule.arrival[key].affected, 'boolean');
        assert.ok(rule.arrival[key].reads.every(r => r.evidence.length && r.reason));
      }
    }
    assert.deepEqual(JSON.parse(JSON.stringify([...rules])).map(([id]: [string]) => id), [...rules.keys()]);
  }
});

test('arrival dependencies distinguish owner, live selection, absent script cards, and recurring loop-start', () => {
  const rules = [...compileSourceRules(compileOfficial('BTX', true)).values()];
  const bomb = rules.find(r => r.reference.owner === '巨大定时炸弹X' && r.program)!;
  assert.equal(bomb.arrival.deity.affected, false);
  assert.equal(bomb.arrival.transferStudent.affected, false);
  assert.ok(bomb.arrival.deity.rosterSensitive);
  assert.ok(bomb.arrival.deity.reads.some(r => r.participation === 'all-cards'));
  const reveal = rules.find(r => r.reference.owner === '神灵' && r.program && JSON.stringify(r.native).includes('reveal-culprit'))!;
  assert.ok(reveal.arrival.deity.affected);
  assert.equal(reveal.arrival.transferStudent.affected, false);
  assert.ok(reveal.arrival.transferStudent.reads.some(r => r.role === 'script'));
  const fragment = rules.find(r => r.reference.owner === '因果残片' && r.reference.path === '/runtime/startLoop')!;
  assert.ok(fragment.arrival.transferStudent.affected);
  assert.equal(fragment.arrival.transferStudent.construction.timing, 'day-start');
  assert.equal(fragment.arrival.deity.construction.timing, 'loop-start');
  const arrival = rules.find(r => r.reference.owner === '转校生' && r.reference.path === '/construction/arrival')!;
  assert.ok(arrival.arrival.transferStudent.affected);
  assert.equal(arrival.arrival.deity.affected, false);
  const henchman = rules.find(r => r.reference.owner === '手下' && r.reference.path === '/lifecycle/startPlacement')!;
  assert.equal(henchman.arrival.deity.affected, false);
  assert.equal(henchman.arrival.transferStudent.affected, false);
});

test('unknown arrival sources remain explicit and are replaced only by committed public arrivals', () => {
  const solver = new Solver4(compileOfficial('FS'), opening());
  assert.ok(solver.sourceTrace().some(r => r.field === 'roster' && r.owner?.includes('转校生')));
  const arrival = { ...obs(1, 'character', { character: 'late', status: 'alive', area: 'school', counters: zeroCounters() }, 'day-start'),
    simultaneousGroup: 1, simultaneousSize: 2 };
  solver.append([arrival], [{ id: 'late', character: '转校生' }]);
  assert.ok(solver.sourceTrace().some(r => r.field === 'roster' && r.owner?.includes('转校生')));
  solver.append([{ ...obs(2, 'board', { board: 'school', intrigue: 0 }, 'day-start'), simultaneousGroup: 1, simultaneousSize: 2 }],
    [{ id: 'late', character: '转校生' }]);
  assert.equal(solver.sourceTrace().some(r => r.field === 'roster' && r.owner?.includes('转校生')), false);
  assert.ok(solver.sourceTrace().some(r => r.field === 'roster' && r.owner?.includes('神灵')));
});

for (const detached of [false, true]) test(`absent owner rejects current ability but retains historical activation: ${detached}`, () => {
  const pack = compileOfficial('FS'), view = opening();
  const ability = pack.identities['主谋']!.abilities[0]!;
  const source = { ...compileEffects(ability.steps, ability.timing, ability)[0]!, detached };
  const actor = { ...view.characters[0]!, status: 'absent' as const };
  const reason = executeEffectInference(compileEffectInference(source), {
    kind: 'counter', target: 'school', counter: 'intrigue', sign: 1,
  }, { pack, days: 2, loops: 3, clock: obs(1, 'boundary', {}),
    owner: actor.id, characters: new Map([[actor.id, actor]]), boards: view.boards,
  }, { deaths: new Set(), occurrence: new Map() });
  assert.equal(reason, detached ? undefined : 'alive');
});

for (const character of ['神灵', '转校生']) test(`public absent ${character} keeps script quota and culprit domain`, () => {
  const view = opening();
  view.roster = [...view.characters, { id: 'late', character }];
  view.incidents = [{ day: 1, name: '自杀' }];
  const solver = new Solver4(compileOfficial('FS'), view);
  assert.equal(solver.snapshot().candidates['rule:Y']!['谋杀计划'], 'possible');
  assert.ok(solver.snapshot().candidates['identity:late']);
  assert.notEqual(solver.snapshot().candidates['culprit:1']!.late, 'excluded');
  assert.equal(solver.snapshot().coverage.rosterBasis, 'public-roster');
  solver.append([obs(1, 'culprit', { day: 1, culprit: 'late' }, 'protagonist-abilities')]);
  assert.equal(solver.snapshot().candidates['culprit:1']!.late, 'certain');
  assert.deepEqual(solver.snapshot().candidates, solver.reconstruct().snapshot().candidates);
});

test('source trace retains rejected absent owners and retracts previously possible source after disclosure', () => {
  const view = opening();
  view.roster = [...view.characters, { id: 'late', character: '神灵' }];
  const solver = new Solver4(compileOfficial('FS'), view);
  solver.append([obs(1, 'boundary', {}), obs(2, 'board', { board: 'shrine', intrigue: 1 })]);
  const before = solver.sourceTrace();
  assert.ok(before.some(r => r.owner === 'late' && r.status === 'excluded' && r.gate === 'alive'));
  const source = before.find(r => r.owner === '2' && r.status !== 'excluded' && r.requires.some(g => g.key === 'identity:2' && g.value === '主谋'));
  assert.ok(source);
  assert.ok(source.sourceRules.length);
  solver.append([obs(3, 'identity', { character: '2', identity: '平民' })]);
  const after = solver.sourceTrace();
  assert.ok(after.some(r => r.observation === 2 && r.profile === source.profile && r.owner === '2' && r.status === 'excluded' &&
    r.requires.some(g => g.key === 'identity:2' && g.value === '主谋')));
  assert.deepEqual(after, solver.reconstruct().sourceTrace());
  const ids = new Set(solver.sourceRules().map(r => r.id));
  assert.ok(after.every(r => r.sourceRules.every(id => ids.has(id))));
});

for (const status of ['absent', 'dead', 'alive'] as const) test(`serialized native selection inference checks participant status: ${status}`, () => {
  const pack = compileOfficial('FS'), view = opening();
  const ability = pack.characters['神灵']!.abilities.find(a => a.threshold === 5)!;
  const source = compileEffects(ability.steps, ability.timing, ability)[0]!;
  const owner = { ...view.characters[0]!, character: '神灵', counters: { ...zeroCounters(), goodwill: 5 } };
  const target = { ...view.characters[1]!, status };
  const rule = JSON.parse(JSON.stringify(compileEffectInference(source)));
  const reason = executeEffectInference(rule, { kind: 'counter', target: target.id, counter: 'intrigue', sign: -1 }, {
    pack, days: 2, loops: 3, clock: { loop: 1, day: 1, phase: 'protagonist-abilities' },
    owner: owner.id, characters: new Map([[owner.id, owner], [target.id, target]]), boards: view.boards,
  }, { deaths: new Set(), occurrence: new Map() });
  assert.equal(reason, status === 'alive' ? undefined : 'participation');
});

for (const closed of [false, true]) test(`absent deity witch remains a bomb source, negative evidence needs closure: ${closed}`, () => {
  const view = opening('BTX', 5);
  view.roster = [...view.characters, { id: 'late', character: '神灵' }];
  view.boards.shrine = 2;
  const solver = new Solver4(compileOfficial('BTX'), view);
  solver.setHypotheses([{ key: 'rule:Y', value: '巨大定时炸弹X' }]);
  solver.append([obs(1, 'boundary', {}, 'loop-end')]);
  if (closed) solver.append([{ ...obs(2, 'boundary', {}, 'final-guess'), completion: {
    scope: 'window', phase: 'loop-end', loop: 1, day: 1, interrupted: false,
  } }]);
  assert.equal(solver.compatible([{ key: 'identity:late', value: '魔女' }]), closed ? 'excluded' : 'not-ruled-out');
  const positive = new Solver4(compileOfficial('BTX'), view);
  positive.setHypotheses([{ key: 'rule:Y', value: '巨大定时炸弹X' }]);
  positive.append([obs(1, 'boundary', {}, 'loop-end'), obs(2, 'failure', { result: 'protagonist-failure' }, 'loop-end')]);
  assert.equal(positive.compatible([{ key: 'identity:late', value: '魔女' }]), 'not-ruled-out');
});
