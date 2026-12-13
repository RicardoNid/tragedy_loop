import assert from 'node:assert/strict';
import test from 'node:test';
import type { Observation } from '../../packages/contracts/src/game.js';
import { evidenceHasher, groupPhases, replayCommandBoundaries, compareDigests } from '../../scripts/engine/solver14-refinement-probe.js';
import type { MeasuredRun } from '../../scripts/engine/solver14-soak.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import * as engine from '../../packages/engine/src/runtime/engine.js';
import { generateCase, randomSetup } from '../../scripts/engine/solver14-cases.js';

test('refinement proof digests retain joint relations and reasons independently of object layout', () => {
  const hash = evidenceHasher();
  const shared = Object.freeze({ candidate: '杀人狂', reason: '完整窗口无死亡' });
  const a = { proof: [shared, shared], relation: { x: ['因果线'], y: '巨型定时炸弹X' } };
  const b = { relation: { y: '巨型定时炸弹X', x: ['因果线'] }, proof: [{ candidate: shared.candidate, reason: String(shared.reason) }, { candidate: shared.candidate, reason: String(shared.reason) }] };
  assert.equal(hash(a), hash(b));
  b.relation.x = ['妄想扩大病毒'];
  assert.notEqual(hash(a), hash(b));
  b.relation.x = ['因果线']; b.proof[1]!.reason = '未闭合窗口';
  assert.notEqual(hash(a), hash(b));
});

test('digest cache cannot hide mutable descendants below a shallow freeze', () => {
  const hash = evidenceHasher();
  const child = { status: 'possible' }, wrapper = Object.freeze({ child });
  const before = hash(wrapper);
  child.status = 'excluded';
  assert.notEqual(hash(wrapper), before);
  assert.notEqual(hash({ a: 1 }), hash([1]));
  assert.equal(hash({ a: 1, b: undefined }), hash({ a: 1 }));
});

test('phase labels preserve both the entering phase and the just-closed window', () => {
  const group = [{ phase: 'day-start', completion: { phase: 'day-end' } },
    { phase: 'day-start' }] as Observation[];
  assert.deepEqual(groupPhases(group), ['day-start', 'day-end']);
});

test('command delivery replays returned state and excludes announcements internal to one command', () => {
  const pack = compileOfficial('FS'), seed = 149424210;
  const c = generateCase(0, randomSetup(pack, seed, 2), seed, 0, 'copy-and-transform');
  const boundaries = replayCommandBoundaries(c, pack, engine);
  assert.equal(boundaries.length, c.choices.length + 1);
  assert.equal(boundaries.at(-1)!.through, c.history.length);
  const reveal = c.history.find(o => o.phase === 'card-resolution' && o.type === 'cards');
  assert.ok(reveal);
  assert.ok(!boundaries.some(b => b.through === reveal.sequence), 'reveal announcement is inside the last card submission');
  const returned = boundaries.find(b => b.through > reveal.sequence);
  assert.ok(returned);
  assert.equal(returned.choice, 'cards');
  const changed = structuredClone(c);
  changed.history[0]!.data.captain = 'p1';
  assert.throws(() => replayCommandBoundaries(changed, pack, engine), /public history differs/);
});

test('digest comparisons distinguish commands that return the same announcement prefix', () => {
  const point = (batch: number, proof: string) => ({ through: 21, refined: true,
    stats: { batch, digests: { candidates: 'same', relations: 'same', coverage: 'same', proof } } });
  const a = { checkpoints: [point(5, 'before'), point(6, 'continued')] } as unknown as MeasuredRun;
  const b = { checkpoints: [point(6, 'continued'), point(5, 'before')] } as unknown as MeasuredRun;
  assert.deepEqual(compareDigests(a, b).map(p => [p.batch, p.same]), [[5, true], [6, true]]);
});
