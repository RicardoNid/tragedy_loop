import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Area, Observation } from '../../packages/contracts/src/game.js';
import { abilityAreaRoutes, incidentAreaRoutes } from '../../packages/engine/src/runtime/knowledge-area.js';
import { publicCondition, publicValue, type PublicContext } from '../../packages/engine/src/runtime/knowledge-conditions.js';
import { PublicRegionIndex } from '../../packages/engine/src/runtime/knowledge-region.js';
import { regionalKillAbsence } from '../../packages/engine/src/runtime/knowledge-region-absence.js';
import { compileEffects } from '../../packages/engine/src/runtime/knowledge-effects.js';
import { ConstraintStore, programConstraint } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import { NativeConditionCompiler } from '../../packages/engine/src/runtime/knowledge-native-condition.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { zeroCounters, type Condition } from '../../packages/engine/src/runtime/model.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { act, character, lab, phase } from '../comprehensive/harness.js';
import { specialAreaCases } from '../../scripts/engine/solver4-special-area-cases.js';

function fixture(name = '大人物', remote = 1) {
  const item = specialAreaCases().find(c => c.id === `${name}-${remote}-closed`)!;
  const ctx: PublicContext = { pack: item.pack, clock: item.observations[0]!, days: 3, loops: 2,
    characters: new Map(item.opening.characters.map(c => [c.id, c])), boards: item.opening.boards, owner: '0' };
  ctx.regionIndex = new PublicRegionIndex(ctx.characters);
  const ability = item.pack.identities['杀人狂']!.abilities[0]!;
  const source = compileEffects(ability.steps, ability.timing, ability).find(s => s.kind === 'kill')!;
  return { ...item, ctx, ability, source };
}
function profile(roles: string[][], territory?: string[]): Profile {
  return { id: 'area-test', y: '', x: [], identityCounts: {}, active: true,
    store: new ConstraintStore(new Map([
      ...roles.map((r, i) => [`identity:${i}`, new Set(r)] as const),
      ...(territory ? [['territory:0', new Set(territory)] as const] : []),
    ])) } as Profile;
}

test('effective-area index agrees with ordinary evaluator for every placement/status/route and keeps native self ordering', () => {
  const { ctx, ability } = fixture();
  const effect = ability.steps[0]!.effects[0]!;
  assert.ok(effect.op === 'each');
  const same: Condition = { cmp: 'eq', left: { field: 'area', target: '$it' }, right: { field: 'area', target: '$self' } };
  const areas: Area[] = ['hospital', 'school', 'shrine', 'city', 'far'];
  const predicates: (Condition | undefined)[] = [same, effect.selector.where];
  for (let placement = 0; placement < 625; placement++) for (const status of ['alive', 'dead', 'absent'] as const) {
    let n = placement;
    const characters = new Map([...ctx.characters].map(([id, c], i) => {
      const area = areas[n % 5]!; n = Math.floor(n / 5);
      return [id, { ...c, area, status: i === 0 ? status : c.status }];
    }));
    const index = new PublicRegionIndex(characters);
    for (const effectiveArea of areas) for (const where of predicates) {
      const slow = { ...ctx, characters, effectiveArea, regionIndex: undefined };
      const fast = { ...slow, regionIndex: index, virtualArea: true };
      assert.equal(publicValue({ count: { kind: 'alive', where } }, fast),
        publicValue({ count: { kind: 'alive', where } }, slow));
      assert.deepEqual(index.select(where, fast)?.map(c => c.id), [...characters.values()]
        .filter(c => c.status === 'alive' && publicCondition(where, { ...slow, bindings: { it: c.id } }))
        .map(c => c.id));
    }
  }
});

test('ability routes prefer actual area, respect declaration and actor, and never apply incident offsets', () => {
  const { ctx, source, opening } = fixture();
  const pack = structuredClone(ctx.pack);
  pack.characters['大人物']!.abilityArea!.modes.reverse();
  assert.deepEqual(abilityAreaRoutes(source, { ...ctx, pack }, opening).map(r => r.context.effectiveArea), ['school', 'city']);
  assert.deepEqual(abilityAreaRoutes({ ...source, ability: { ...source.ability!, declarationArea: 'territory' } }, ctx, opening)
    .map(r => r.context.effectiveArea), ['city']);
  assert.equal(abilityAreaRoutes(source, { ...ctx, clock: { ...ctx.clock, phase: 'protagonist-abilities' } }, opening).length, 1);
  const hermit = fixture('仙人');
  const route = abilityAreaRoutes(hermit.source, { ...hermit.ctx, virtualArea: true }, hermit.opening);
  assert.equal(route.length, 1); assert.equal(route[0]!.context.virtualArea, false);
});

test('UP marker routes keep one shared ability choice and unknown historical positions remain open', () => {
  const { ctx, source, opening } = fixture('UP主');
  const routes = abilityAreaRoutes(source, ctx, opening);
  assert.equal(routes[0]!.choices[0]!.value, 'actual');
  assert.equal(new Set(routes.map(r => r.choices[0]!.key)).size, 1);
  assert.deepEqual(new Set(routes.slice(1).map(r => r.context.effectiveArea)), new Set(['school', 'city', 'shrine']));
  const past = abilityAreaRoutes(source, { ...ctx, staticOnly: true }, opening);
  assert.ok(past.some(r => r.unresolved && r.context.virtualArea && !r.context.effectiveArea));
});

for (const name of ['大人物', 'UP主', '仙人']) for (const remote of [0, 1, 2])
  test(`quiet killer regional alternatives match forward execution: ${name}/${remote}`, () => {
    const { ctx, opening, ability, observations } = fixture(name, remote);
    const step = ability.steps[0]!, effect = step.effects[0]!;
    assert.ok(effect.op === 'each');
    const p = profile([['杀人狂'], ['平民'], ['平民'], ['平民']]);
    const result = regionalKillAbsence(p, opening, ctx, '杀人狂', ability, step, effect.selector, observations[1]!);
    assert.ok(result.compiled);
    const modes = name === '仙人' ? ['actual'] : name === '大人物' ? ['actual', 'territory'] : ['actual', '0', '1', '2', '3'];
    const quiet = modes.some(mode => {
      const l = lab('FS');
      l.state.characters = {}; l.state.setup.characters = [];
      for (const c of opening.characters) character(l, c.id, c.character, c.id === '0' ? '杀人狂' : '平民', c.area);
      if (name === '大人物') l.state.setup.characters[0]!.territory = opening.territory;
      if (name === 'UP主' && mode !== 'actual') l.state.flags['streamer-target'] = mode;
      phase(l, 'day-end');
      const choice = name === 'UP主' && mode !== 'actual' ? 'streamer' : mode;
      if (l.state.pending?.options.some(c => c.kind === 'select' && c.value === choice)) act(l, { kind: 'select', value: choice });
      return Object.values(l.state.characters).every(c => c.status === 'alive');
    });
    assert.equal(p.active, quiet);
    const replay = new ConstraintStore(p.store.domains);
    for (const constraint of p.store.constraints) {
      assert.ok(constraint.program);
      replay.add(programConstraint(constraint.name, JSON.parse(JSON.stringify(constraint.program))));
    }
    assert.equal(replay.propagate(), p.active);
  });

test('unknown territory and immortality remain joint alternatives, not independent per-target requirements', () => {
  const { ctx, opening, ability, observations } = fixture();
  const effect = ability.steps[0]!.effects[0]!; assert.ok(effect.op === 'each');
  const pack = structuredClone(ctx.pack);
  pack.identities['平民']!.immortal = true;
  const p = profile([['杀人狂'], ['传谣人'], ['平民', '传谣人'], ['传谣人']], ['city', 'shrine']);
  regionalKillAbsence(p, { ...opening, territory: undefined }, { ...ctx, pack }, '杀人狂', ability,
    ability.steps[0]!, effect.selector, observations[1]!);
  assert.ok(p.active);
  assert.deepEqual([...p.store.values('territory:0')], ['city']);
  assert.deepEqual([...p.store.values('identity:2')], ['平民']);
});

test('a target without a configured identity domain retains unresolved area support', () => {
  const { ctx, opening, ability, observations } = fixture();
  const effect = ability.steps[0]!.effects[0]!; assert.ok(effect.op === 'each');
  const p = profile([['杀人狂']]);
  const result = regionalKillAbsence(p, opening, ctx, '杀人狂', ability, ability.steps[0]!, effect.selector, observations[1]!);
  assert.ok(p.active); assert.ok(result.unresolved);
});

for (const paranoia of [2, 3]) test(`special-area obligation reads virus effective identity at paranoia ${paranoia}`, () => {
  const f = fixture();
  const pack = compileOfficial('BTX');
  f.ctx.characters.get('0')!.counters.paranoia = paranoia;
  const ctx = { ...f.ctx, pack };
  const ability = pack.identities['杀人狂']!.abilities[0]!;
  const effect = ability.steps[0]!.effects[0]!; assert.ok(effect.op === 'each');
  const p = profile([['平民'], ['平民'], ['平民'], ['平民']]);
  p.x = ['妄想扩大病毒'];
  regionalKillAbsence(p, { ...f.opening, module: 'BTX' }, ctx, '杀人狂', ability,
    ability.steps[0]!, effect.selector, f.observations[1]!);
  assert.equal(p.active, paranoia < 3);
});

for (const name of ['大人物', 'UP主']) for (const targets of [['1'], ['2'], ['1', '2']])
  test(`one mandatory ${name} source retains a shared area for deaths ${targets.join('+')}`, () => {
    const f = fixture(name);
    const pack = structuredClone(f.pack);
    for (const def of [...Object.values(pack.characters), ...Object.values(pack.identities), ...Object.values(pack.plots)]) def.abilities = [];
    pack.moduleAbilities = [];
    const effect = f.ability.steps[0]!.effects[0]!;
    pack.characters[name]!.abilities = [{ id: 'shared-area-deaths', source: 'test:area', timing: 'day-end',
      mandatory: true, steps: [{ effects: [effect] }] }];
    const solver = new Solver4(pack, f.opening, 'protagonists', { nativeWorkLimit: 0 });
    solver.append([f.observations[0]!, ...targets.map((id, i): Observation => ({
      sequence: i + 2, loop: 1, day: 1, phase: 'day-end', type: 'character', data: {
        character: id, status: 'dead', area: f.opening.characters[Number(id)]!.area, counters: zeroCounters(),
      }, ...(targets.length > 1 ? { simultaneousGroup: 2, simultaneousSize: targets.length } : {}),
    }))]);
    assert.equal(solver.snapshot().status === 'contradiction', targets.length === 2);
  });

for (const { id, pack, opening, observations } of specialAreaCases())
  test(`solver4 regional closure and reconstruction: ${id}`, () => {
    const solver = new Solver4(pack, opening, 'protagonists', { nativeWorkLimit: 0 });
    solver.append(observations);
    const closed = id.endsWith('-closed');
    const excluded = closed && (id.startsWith('仙人') || id.includes('-1-'));
    assert.equal(solver.snapshot().candidates['identity:0']!['杀人狂'] === 'excluded', excluded);
    assert.equal(solver.snapshot().candidates['identity:1']!['杀人狂'] === 'excluded', closed);
    assert.deepEqual(solver.snapshot().candidates, solver.reconstruct().snapshot().candidates);
  });

test('event routes compose twins base then hermit offset, while boss territory never moves an event', () => {
  const { ctx, source, opening } = fixture('仙人');
  const pack = compileOfficial('MC');
  const event = { ...source, ability: undefined, timing: 'incident' as const, safeSnapshot: true };
  const clock = { ...ctx.clock, phase: 'incident' as const };
  for (const role of ['平民', '双胞胎']) {
    const p = profile([[role], ['平民'], ['平民'], ['平民']]);
    const context = { ...ctx, pack, clock };
    const c = new NativeConditionCompiler(p, context, opening, 'event-area-test', {});
    const routes = incidentAreaRoutes(event, context).filter(r => r.conditions!.every(condition =>
      c.values(c.condition(condition, r.context)).includes(true)));
    const reached = routes.map(r => r.context.effectiveArea);
    assert.deepEqual(reached, role === '平民' ? ['school', 'city'] : ['hospital', 'shrine']);
    for (let i = 0; i < reached.length; i++) {
      const l = lab('MC'); l.state.characters = {}; l.state.setup.characters = [];
      character(l, 'a', '仙人', role, 'school').counters.paranoia = 6;
      for (const [id, area] of [['b', 'school'], ['c', 'shrine'], ['d', 'hospital'], ['e', 'city']] as const)
        character(l, id, '女学生', '平民', area);
      l.state.setup.incidents = [{ day: 1, name: '连续杀人', culprit: 'a' }];
      phase(l, 'incident');
      if (l.state.pending?.options.some(c => c.kind === 'select' && c.value === (i ? 'clockwise' : role === '平民' ? 'actual' : 'diagonal')))
        act(l, { kind: 'select', value: i ? 'clockwise' : role === '平民' ? 'actual' : 'diagonal' });
      assert.equal(Object.values(l.state.characters).find(c => c.id !== 'a' && c.status === 'dead')?.area, reached[i]);
    }
  }
  const boss = fixture();
  const routes = incidentAreaRoutes(event, { ...boss.ctx, clock });
  assert.equal(routes.length, 1);
  assert.equal(routes[0]!.context.effectiveArea, undefined);
  assert.equal(routes[0]!.context.virtualArea, false);
});
