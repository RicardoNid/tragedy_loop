import assert from 'node:assert/strict';
import test from 'node:test';
import type { Choice } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { advance, initializeDiscussion } from '../../packages/engine/src/runtime/engine.js';
import { canonical, clone, type EngineState } from '../../packages/engine/src/runtime/model.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { enumerateChoices } from '../../packages/engine/src/runtime/replay.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import { NativeValues, NativeDemand, NativeWorkLimit } from '../../packages/engine/src/solver4/native-values.js';
import { NativeContinuation, type NativeContinuationResult } from '../../packages/engine/src/solver4/native-continuation.js';

function pendingCards() {
  const pack = compileOfficial('FS');
  const initialized = initializeDiscussion(pack, { module: 'FS', anniversary: false,
    loops: 2, days: 2, captain: 'p0', discussion: 'allowed', y: '谋杀计划', x: ['流言四起'],
    incidents: [], characters: [
      { id: 'a', character: '男学生', identity: '关键人物', initialArea: 'school' },
      { id: 'b', character: '女学生', identity: '杀手', initialArea: 'school' },
      { id: 'c', character: '巫女', identity: '主谋', initialArea: 'shrine' },
      { id: 'd', character: '刑警', identity: '传谣人', initialArea: 'city' },
    ] });
  assert.ok(initialized.state, JSON.stringify(initialized.diagnostics));
  const initial = initialized.state;
  const next = advance(pack, initial, initial.pending!.actor, { id: 'continue',
    expectedRevision: initial.revision, decisionId: initial.pending!.id, choice: { kind: 'continue' } });
  assert.notEqual(next.status, 'rejected');
  const state = next.state;
  assert.equal(state.pending?.kind, 'cards'); assert.equal(state.pending.actor, 'mastermind');
  // A small legal native card window: one submission and three different faces.
  // This isolates pending-choice ownership without hundreds of irrelevant faces.
  state.flags['mastermind-cards:1'] = '1';
  const kept = state.cards.filter(c => c.owner === 'mastermind').slice(0, 3).map(c => c.id);
  state.cards = state.cards.filter(c => c.owner !== 'mastermind' || kept.includes(c.id));
  const choice = (card = kept[0]!, target = 'a'): Choice => ({ kind: 'cards', placements: [{ card, target }] });
  const command = (source: EngineState, decision: Choice, id = 'submit') => ({ id,
    expectedRevision: source.revision, decisionId: source.pending!.id, choice: decision });
  return { pack, state, kept, choice, command };
}

test('native adapted advance keeps the shared pending input and sibling results isolated', () => {
  const { pack, state, kept, choice, command } = pendingCards();
  const values = new NativeValues(), input = values.object(state), store = new ConstraintStore(new Map());
  const before = canonical(values.retained(input));
  const run = (decision: Choice, id: string) => values.run(store, { remaining: 2000 },
    () => advance(pack, input, 'mastermind', command(input, decision, id), 0));
  const first = run(choice(kept[0]), 'first');
  assert.notEqual(first.status, 'rejected');
  const firstBefore = canonical(values.retained(first.state));
  const second = run(choice(kept[1], 'hospital'), 'second');
  assert.notEqual(second.status, 'rejected');
  assert.equal(canonical(values.retained(input)), before);
  assert.equal(canonical(values.retained(first.state)), firstBefore);
  assert.deepEqual(first.state.placements.map(p => p.target), ['a']);
  assert.deepEqual(second.state.placements.map(p => p.target), ['hospital']);
  assert.notEqual(first.state, second.state);
  const rejected = run({ kind: 'cards', placements: [] }, 'rejected');
  assert.equal(rejected.status, 'rejected'); assert.equal(rejected.state, input);
  assert.equal(canonical(values.retained(input)), before);
  const repeated = run(choice(kept[0]), 'first');
  assert.notEqual(repeated.status, 'rejected');
  assert.equal(canonical(values.retained(repeated.state)), firstBefore);
});

for (const interruption of ['demand', 'budget'] as const)
  test(`native advance preserves pending input after ${interruption} and can reuse it`, () => {
    const { pack, state, choice, command } = pendingCards();
    const values = new NativeValues(), input = values.object(state);
    input.characters.a!.status = values.variable('alive:a') as 'alive';
    const store = new ConstraintStore(new Map([['alive:a', new Set(['alive', 'dead'])]]));
    const before = canonical(values.retained(input));
    assert.throws(() => values.run(store, { remaining: interruption === 'budget' ? 0 : 1000 },
      () => advance(pack, input, 'mastermind', command(input, choice()), 0)),
    interruption === 'budget' ? NativeWorkLimit : NativeDemand);
    assert.equal(canonical(values.retained(input)), before);
    store.narrow('alive:a', ['alive']); assert.ok(store.propagate());
    const successful = values.run(store, { remaining: 2000 },
      () => advance(pack, input, 'mastermind', command(input, choice()), 0));
    assert.notEqual(successful.status, 'rejected');
    assert.equal(canonical(values.retained(input)), before);
    assert.deepEqual(successful.state.placements.map(p => p.target), ['a']);
  });

function acceptedAssignments(result: NativeContinuationResult, profile: Profile) {
  const accepted: string[] = [], keys = [...profile.store.domains.keys()];
  function visit(index: number, assignment: Record<string, string>) {
    const key = keys[index];
    if (key !== undefined) {
      for (const value of profile.store.values(key)) visit(index + 1, { ...assignment, [key]: value });
      return;
    }
    const store = profile.store.clone();
    for (const [key, value] of Object.entries(assignment)) store.narrow(key, [value]);
    store.addProgram('retained-native-relation', structuredClone(result.relation));
    if (store.propagate()) accepted.push(canonical(assignment));
  }
  visit(0, {});
  return accepted.sort();
}

test('pending alternatives survive budget interruption and later reveal selects every legal sibling', () => {
  const { pack, state, kept, choice, command } = pendingCards();
  const profile: Profile = { id: 'pending-isolation', y: state.setup.y, x: state.setup.x,
    active: true, identityCounts: {}, store: new ConstraintStore(new Map(Object.values(state.characters)
      .map(c => ['identity:' + c.id, new Set([c.initialIdentity])]))), };
  profile.store.domains.set('identity:a', new Set(['关键人物', '平民']));
  const initial = canonical(state), offset = state.observations.protagonists.length;
  for (const card of kept) {
    let forward = advance(pack, state, 'mastermind', command(state, choice(card)));
    assert.notEqual(forward.status, 'rejected');
    const hidden = forward.state.observations.protagonists.slice(offset);
    const search = new NativeContinuation(pack, state, profile);
    search.bindIdentities(initialPlacementView(state));
    let result = search.append(hidden, 1);
    assert.equal(result.status, 'partial');
    for (let i = 0; i < 30 && result.status === 'partial'; i++) result = search.resume(500);
    assert.equal(result.status, 'complete');
    assert.ok(result.branches >= 3, 'all three unrevealed faces remain legal');
    for (let i = 0; i < 3; i++) {
      const current = forward.state;
      assert.equal(current.pending?.kind, 'cards');
      const decision = enumerateChoices(current).next().value;
      assert.ok(decision);
      forward = advance(pack, current, current.pending!.actor, command(current, decision, 'p-' + i));
      assert.notEqual(forward.status, 'rejected');
    }
    assert.equal(forward.state.phase, 'mastermind-abilities');
    const completeHistory = forward.state.observations.protagonists.slice(offset);
    result = search.append(completeHistory.slice(hidden.length), 1);
    for (let i = 0; i < 60 && result.status === 'partial'; i++) result = search.resume(1000);
    assert.equal(result.status, 'complete');
    assert.ok(result.branches > 0, `legal face ${card} must survive its complete public witness`);
    const other = new NativeContinuation(pack, clone(state), profile);
    other.bindIdentities(initialPlacementView(state));
    const uninterrupted = other.append(completeHistory, 30000);
    assert.equal(uninterrupted.status, 'complete');
    // Different delivery/budget schedules may assign different internal formula
    // IDs. Compare the executable joint relation over every declared assignment.
    assert.deepEqual(acceptedAssignments(result, profile), acceptedAssignments(uninterrupted, profile));
    assert.equal(acceptedAssignments(result, profile).length, 2);
    assert.equal(canonical(state), initial, 'native search must not mutate its reusable root');
  }
});
