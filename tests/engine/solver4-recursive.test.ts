import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';

function opening(): PlayerView {
  return {
    revision: 0,
    module: 'FS',
    anniversary: false,
    loops: 2,
    days: 2,
    loop: 1,
    day: 1,
    phase: 'discussion',
    captain: 'p0',
    discussionAllowed: true,
    boards: { hospital: 0, shrine: 0, city: 0, school: 0 },
    characters: ['男学生', '女学生', '巫女', '大小姐'].map((character, i) => ({
      id: String(i),
      character,
      area: 'school',
      status: 'alive',
      counters: zeroCounters(),
    })),
    incidents: [],
    placements: [],
    hands: {},
    observations: [],
  };
}
const observation = (sequence: number): Observation => ({
  sequence,
  loop: 1,
  day: 1,
  phase: 'discussion',
  type: 'own-choice',
  data: { actor: 'p0', choice: { kind: 'continue' } },
});
const steps = (s: Solver4) => s.snapshot().conclusions.filter((c) => c.proposition.kind === 'step');
const logical = (s: Solver4) => {
  const v = s.snapshot();
  return {
    candidates: v.candidates,
    relation: v.relations.at(-1)?.proposition,
    status: v.status,
  };
};

test('recursive results extend the previous proof with only the newly delivered group', () => {
  const s = new Solver4(compileOfficial('FS'), opening());
  s.append([observation(1), observation(2)]);
  s.append([observation(3)]);
  const v = s.snapshot(),
    chain = steps(s);
  assert.equal(chain.length, 3);
  const baseline = v.conclusions.find((c) => c.proposition.kind === 'baseline')!;
  for (let i = 0; i < chain.length; i++) {
    const node = chain[i]!,
      p = node.proposition;
    assert.equal(p.kind, 'step');
    if (p.kind !== 'step') continue;
    assert.equal(p.previous, i ? chain[i - 1]!.id : baseline.id);
    assert.equal(node.active, true);
    const support = v.supports.find((s) => s.conclusion === node.id && s.valid)!;
    assert.ok(support.dependencies.some((d) => d.kind === 'conclusion' && d.id === p.previous));
    assert.deepEqual(
      support.dependencies.filter((d) => d.kind === 'record').map((d) => d.id),
      [String(i + 1)],
    );
    assert.deepEqual(support.binding.records, [i + 1]);
  }
  s.append([observation(3)]);
  assert.equal(steps(s).length, 3, 'redelivery must not solve the same step again');
});

test('a partial simultaneous group never becomes a predecessor result', () => {
  const s = new Solver4(compileOfficial('FS'), opening());
  const a = { ...observation(1), simultaneousGroup: 1, simultaneousSize: 2 };
  const b = { ...observation(2), simultaneousGroup: 1, simultaneousSize: 2 };
  s.append([a]);
  assert.equal(steps(s).length, 0);
  assert.equal(s.snapshot().through, 0);
  s.append([b]);
  assert.equal(steps(s).length, 1);
  assert.equal(s.snapshot().through, 2);
  const last = steps(s).at(-1)!;
  assert.deepEqual(
    s.snapshot().supports.find((p) => p.conclusion === last.id)!.binding.records,
    [1, 2],
  );
});

test('recursive chunks and later appends preserve the same joint result', () => {
  const pack = compileOfficial('FS'),
    a = new Solver4(pack, opening()),
    b = new Solver4(pack, opening());
  const history = Array.from({ length: 140 }, (_, i) => observation(i + 1));
  a.append(history);
  for (let i = 0; i < history.length; i += 7) b.append(history.slice(i, i + 7));
  assert.equal(steps(a).length, 140);
  assert.deepEqual(logical(a), logical(b));
  assert.deepEqual(logical(a), logical(a.reconstruct()));
  assert.equal(a.snapshot().stats.rebuilds, 0);
});

test('assumption changes start a fresh result chain and do not leak exclusions', () => {
  const s = new Solver4(compileOfficial('FS'), opening());
  s.append([observation(1)]);
  const base = logical(s),
    old = steps(s).at(-1)!.id;
  s.setHypotheses([{ key: 'identity:0', value: '传谣人' }]);
  const changed = steps(s).at(-1)!;
  assert.equal(changed.proposition.kind === 'step' && changed.proposition.previous, undefined);
  assert.equal(steps(s).find((c) => c.id === old)!.active, false);
  assert.equal(s.snapshot().candidates['identity:1']!['传谣人'], 'excluded');
  s.setHypotheses([]);
  assert.deepEqual(logical(s), base);
  assert.equal(steps(s).find((c) => c.id === changed.id)!.active, false);
});

test('native refinement keeps the previous prefix certificate valid', () => {
  const s = new Solver4(compileOfficial('FS'), opening(), 'protagonists', { nativeWorkLimit: 0 });
  s.append([{ ...observation(1), type: 'boundary', data: { phase: 'discussion' } }]);
  const previous = steps(s).at(-1)!;
  assert.equal(s.snapshot().coverage.status, 'partial');
  s.refine(1);
  const chain = steps(s),
    last = chain.at(-1)!;
  assert.notEqual(last.id, previous.id);
  assert.equal(last.proposition.kind === 'step' && last.proposition.previous, previous.id);
  assert.equal(chain.find((c) => c.id === previous.id)!.active, true);
  assert.equal(last.active, true);
});

test('rule replacement invalidates the full predecessor chain', () => {
  const pack = compileOfficial('FS'),
    s = new Solver4(pack, opening());
  s.append([observation(1), observation(2)]);
  const old = new Set(steps(s).map((c) => c.id));
  s.replaceRules(structuredClone(pack));
  assert.ok(
    steps(s)
      .filter((c) => old.has(c.id))
      .every((c) => !c.active),
  );
  assert.ok(
    steps(s)
      .filter((c) => !old.has(c.id))
      .every((c) => c.active),
  );
  assert.deepEqual(logical(s), logical(s.reconstruct()));
});
