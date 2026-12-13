import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';
import { compileSetup } from '../../packages/engine/src/solver4/compiler.js';
import { DeductionRuntime } from '../../packages/engine/src/solver4/runtime.js';

function fixture() {
  const pack = compileOfficial('FS');
  const opening: PlayerView = {
    revision: 0, module: 'FS', anniversary: false, loops: 2, days: 3,
    loop: 1, day: 1, phase: 'discussion', captain: 'p0', discussionAllowed: true,
    boards: { hospital: 0, school: 0, shrine: 0, city: 0 },
    characters: ['男学生', '女学生', '巫女'].map((character, i) => ({
      id: String(i), character, area: i < 2 ? 'school' : 'shrine',
      status: 'alive', counters: zeroCounters(),
    })),
    incidents: [], placements: [], hands: {}, observations: [],
  };
  const runtime = new DeductionRuntime(pack, opening, compileSetup(pack, opening), [], 0);
  const histories = (runtime as unknown as { nativeHistories: Map<string, unknown> }).nativeHistories;
  return { runtime, histories };
}

function observation(sequence: number, type: Observation['type'], data: Observation['data']): Observation {
  return { sequence, loop: 1, day: 1, phase: 'discussion', type, data };
}

test('excluded plot searches are released during local delivery while surviving searches and proofs remain', () => {
  const { runtime, histories } = fixture();
  runtime.consumeStep([observation(1, 'boundary', { phase: 'discussion' })]);
  assert.ok(histories.size > 1);
  const before = new Map(histories);
  const factors = runtime.profiles.map(p => ({ p, factors: [...p.store.constraints] }));
  const journal = [...runtime.executions];
  runtime.consumeStep([observation(2, 'rule', { rule: '流言四起' })], false);
  const active = runtime.profiles.filter(p => p.active);
  assert.ok(active.length > 0 && active.length < before.size);
  assert.deepEqual([...histories.keys()].sort(), active.map(p => p.id).sort());
  for (const p of active) assert.equal(histories.get(p.id), before.get(p.id));
  for (const { p, factors: saved } of factors)
    for (const factor of saved) assert.ok(p.store.constraints.includes(factor));
  assert.deepEqual(runtime.executions.slice(0, journal.length), journal);
  // A later native flush must not recreate an excluded plot's continuation.
  runtime.refine(0);
  assert.deepEqual([...histories.keys()].sort(), active.map(p => p.id).sort());
});

test('native contradiction releases searches while preserving their contradiction factors', () => {
  const { runtime, histories } = fixture();
  runtime.consumeStep([observation(1, 'boundary', { impossible: true })]);
  assert.ok(histories.size > 0);
  assert.ok(runtime.profiles.some(p => p.active));
  runtime.refine(10000);
  assert.equal(runtime.profiles.some(p => p.active), false);
  assert.equal(histories.size, 0);
  assert.ok(runtime.profiles.every(p => p.store.constraints.some(c => c.name === 'native-history')));
  assert.ok(runtime.executions.some(e => !e.execution.consistent));
});
