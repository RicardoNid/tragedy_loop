import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { advance, drive, initializeDiscussion } from '../../packages/engine/src/runtime/engine.js';
import { project } from '../../packages/engine/src/runtime/ports.js';
import { clone, type EngineState } from '../../packages/engine/src/runtime/model.js';
import type { Choice } from '../../packages/contracts/src/game.js';

for (const phase of ['mastermind-abilities', 'day-end', 'loop-start', 'loop-end'] as const)
test(`${phase}: mastermind resolves mandatory then optional results before publishing the ordered phase`, () => {
  const pack = clone(compileOfficial('FS'));
  const created = initializeDiscussion(pack, {
    module: 'FS', anniversary: false, days: 2, loops: 2, captain: 'p0',
    discussion: 'between-loops', y: '复仇的火种', x: ['流言四起'],
    characters: [
      { id: 'boy', character: '男学生', identity: '主谋' },
      { id: 'girl', character: '女学生', identity: '传谣人' },
      { id: 'doctor', character: '医生', identity: '平民' },
      { id: 'maiden', character: '巫女', identity: '平民' },
    ], incidents: [],
  });
  assert.ok(created.state);
  let state = created.state;
  pack.identities['传谣人']!.abilities = [
    { id: 'test-mandatory', source: 'test', timing: phase, mandatory: true,
      steps: [{ effects: [{ op: 'counter', target: '$self', counter: 'paranoia', amount: 1 }] }] },
    { id: 'test-optional', source: 'test', timing: phase,
      steps: [{ effects: [{ op: 'counter', target: '$self', counter: 'paranoia', amount: 2 }] }] },
    { id: 'test-other-optional', source: 'test', timing: phase,
      steps: [{ effects: [{ op: 'counter', target: '$self', counter: 'goodwill', amount: 1 }] }] },
  ];
  state.pending = null;
  state.frames = [];
  state.batch = null;
  state.phase = phase;
  state.phaseEntered = false;
  const before = project(state, 'p0');
  drive(pack, state, 1);
  assert.deepEqual(project(state, 'p0').observations, before.observations);
  drive(pack, state, 100);
  assert.equal((state as EngineState).pending?.kind, 'ability');
  assert.equal(project(state, 'mastermind').characters.find(c => c.id === 'girl')!.counters.paranoia, 1);
  assert.deepEqual(project(state, 'p0').observations, before.observations);
  assert.deepEqual(project(state, 'p0').characters, before.characters);
  function submit(choice: Choice) {
    const result = advance(pack, state, state.pending!.actor, {
      id: `phase-test-${state.revision}`, expectedRevision: state.revision,
      decisionId: state.pending!.id, choice,
    });
    assert.notEqual(result.status, 'rejected');
    state = result.state;
  }
  submit({ kind: 'ability', owner: 'girl', ability: 'test-optional' });
  assert.equal(state.characters.girl!.counters.paranoia, 3);
  // The other mastermind ability keeps the window open until an explicit pass.
  assert.equal((state as EngineState).pending?.kind, 'ability');
  for (const observer of ['p0', 'p1', 'p2', 'protagonists'] as const) {
    assert.deepEqual(project(state, observer).observations, before.observations);
    assert.deepEqual(project(state, observer).characters, before.characters);
  }
  const ordered = clone(state.observations.protagonists);
  const reloaded = clone(state);
  assert.deepEqual(project(reloaded, 'p0'), project(state, 'p0'));
  submit({ kind: 'pass' });
  const published = project(state, 'p0');
  assert.deepEqual(published.observations.slice(0, ordered.length), ordered);
  const changes = published.observations.slice(before.observations.length)
    .filter(o => o.type === 'character' && o.data.character === 'girl');
  assert.deepEqual(changes.slice(0, 2).map(o => (o.data.counters as { paranoia: number }).paranoia), [1, 3]);
  if (phase !== 'loop-end') assert.equal(published.characters.find(c => c.id === 'girl')!.counters.paranoia, 3);
});
