import test from 'node:test';
import assert from 'node:assert/strict';
import { advise, readSeat, type Mode } from '../../packages/decision/src/index.js';
import {
  exerciseTask,
  finishExercise,
  position,
  makeSetup,
  place,
  submit,
  hypothesis,
  type Settings,
  type Play,
} from '../../packages/decision/src/exercises.js';
import { canonical } from '../../packages/engine/src/runtime/model.js';
import { enumerateChoices, replay } from '../../packages/engine/src/runtime/replay.js';
import { initialize } from '../../packages/engine/src/runtime/engine.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Choice } from '../../packages/contracts/src/game.js';

const btx: Settings = { exercise: 'BTX', mode: 'team', defense: 'stay', agreement: false };
const fs: Settings = { ...btx, exercise: 'FS' };
const card = (id: string, target: string): Choice => ({
  kind: 'cards',
  placements: [{ card: id, target }],
});
const first: Play = { kind: 'horizontal', target: 'girl' };

test('FS: all twelve legal continuations replay, the advice is calculated from both menu entries', () => {
  const count: string[] = [];
  for (const defense of ['stay', 'move', 'double'] as const) {
    const { pack, task } = exerciseTask({ ...fs, defense });
    const s = position(pack, defense);
    const parent = canonical(s);
    const advice = advise(pack, task);
    if (defense === 'move') assert.equal(advice.status, 'unavailable');
    else {
      assert.ok(advice.status === 'ready');
      assert.equal(advice.choice.kind, defense === 'stay' ? 'ability' : 'pass');
      if (defense === 'stay')
        assert.deepEqual(advice.choice, { kind: 'ability', ability: 'cultist', owner: 'boy' });
    }
    for (const a of enumerateChoices(s)) {
      const after = submit(pack, s, a);
      for (const b of enumerateChoices(after)) {
        const end = submit(pack, after, b);
        const expected =
          defense === 'double' || (defense === 'stay' && a.kind === 'ability')
            ? 'mastermind'
            : 'protagonists';
        assert.equal(end.winner, expected);
        const again = replay(pack, { ...hypothesis(end), expectedObservations: end.observations });
        assert.equal(again.status, 'replayed');
        count.push(expected);
      }
    }
    assert.equal(canonical(s), parent);
  }
  assert.equal(count.length, 12);
});

test('BTX: actual solver 1 queries, same public view, either ordering, winning joint plan, no leaked answer', () => {
  const { pack, task } = exerciseTask(btx);
  assert.deepEqual(readSeat(position(pack, 'stay', true), 'p1', 'team'), task.input);
  const original = canonical(task);
  const one = advise(pack, task);
  assert.equal(canonical(task), original);
  assert.ok(one.status === 'ready' && one.choice.kind === 'cards');
  assert.equal(one.stats.checked, 2);
  assert.equal(one.stats.matched, 2);
  assert.deepEqual(advise(pack, { ...task, hypotheses: [...task.hypotheses].reverse() }), one);
  assert.doesNotMatch(JSON.stringify(one), /关键人物|时间旅者|改变未来|契约|secret|setup/);
  const x = one.choice.placements[0]!;
  const kind = task.input.view.hands.p1!.find((c) => c.id === x.card)!.kind;
  const two = advise(pack, exerciseTask(btx, { kind, target: x.target }).task);
  assert.ok(two.status === 'ready' && two.choice.kind === 'cards');
  assert.notEqual(two.choice.placements[0]!.target, x.target);
  assert.deepEqual(
    finishExercise(btx, [one.choice, two.choice]).map((e) => e.winner),
    ['protagonists', 'protagonists'],
  );
});

test('BTX: eight fixed trajectories reproduce the two distinct failure causes', () => {
  for (const save of [false, true])
    for (const help of [false, true]) {
      const choices = [
        card('p1-0', save ? 'girl' : 'hospital'),
        help ? card('p2-3', 'clerk') : card('p2-1', 'city'),
      ];
      assert.deepEqual(
        finishExercise(btx, choices).map((e) => e.winner),
        [save ? 'protagonists' : 'guess', help ? 'protagonists' : 'guess'],
      );
    }
  const { pack } = exerciseTask(btx);
  for (const [kind, target] of [
    ['horizontal', 'girl'],
    ['vertical', 'maiden'],
    ['horizontal', 'transfer'],
    ['vertical', 'girl'],
  ] as const) {
    const next = exerciseTask(btx, { kind, target });
    const answer = advise(pack, next.task);
    assert.ok(answer.status === 'ready');
    assert.deepEqual(answer.choice, card('p2-3', 'clerk'));
  }
});

test('strict seats: changing a hidden face does not alter inputs, hypotheses or recommendation', () => {
  const settings = { ...btx, mode: 'seat' as Mode };
  const a = exerciseTask(settings, first);
  const b = exerciseTask(settings, { kind: 'paranoia-1', target: 'girl' });
  assert.deepEqual(a.task, b.task);
  assert.equal(a.task.hypotheses.length, 16);
  assert.deepEqual(Object.keys(a.task.input.view.hands), ['p2']);
  assert.doesNotMatch(JSON.stringify(a.task.input), /p1-0/);
  const actual = advise(a.pack, a.task);
  assert.equal(actual.status, 'waiting');
  assert.equal(actual.stats.matched, 16);
  assert.deepEqual(advise(b.pack, b.task), actual);
  const base = position(a.pack),
    left = place(a.pack, base, first),
    right = place(a.pack, base, { kind: 'paranoia-1', target: 'girl' });
  assert.deepEqual(readSeat(left, 'mastermind', 'team'), readSeat(right, 'mastermind', 'team'));
  assert.notDeepEqual(readSeat(left, 'p2', 'team'), readSeat(right, 'p2', 'team'));
  assert.notDeepEqual(readSeat(left, 'p1', 'seat'), readSeat(right, 'p1', 'seat'));
});

test('strict seats: only a declared future exercise condition permits conditional coordination', () => {
  const { pack, task } = exerciseTask({ ...btx, mode: 'seat', agreement: true });
  const agreed = advise(pack, task);
  assert.ok(agreed.status === 'ready');
  assert.equal(agreed.choice.kind, 'cards');
  assert.equal(advise(pack, exerciseTask({ ...btx, mode: 'seat' }).task).status, 'waiting');
});

test('solver1 unknown, missing or incompatible records and search limits never become winning proofs', () => {
  const { pack, task } = exerciseTask(btx);
  for (const options of [
    { solverBudget: 0 },
    { maxSteps: 0 },
    { maxDepth: 0 },
    { hypotheses: [] },
  ]) {
    const result = advise(pack, { ...task, ...options });
    assert.equal(result.status, 'waiting');
    assert.ok(!('choice' in result));
    if ('solverBudget' in options) assert.equal(result.stats.unresolved, 2);
  }
  const changed = structuredClone(task);
  changed.hypotheses[0]!.setup.publicSpecialRules = ['尚未编译'];
  assert.equal(advise(pack, changed).status, 'waiting');
  const invalid = structuredClone(task);
  invalid.input.view.boards.school = 2;
  assert.equal(advise(pack, invalid).status, 'unavailable');
  const expired = structuredClone(task);
  expired.input.view.decision!.id = 'expired';
  assert.equal(advise(pack, expired).status, 'unavailable');
  const hidden = structuredClone(task);
  hidden.input.view.phase = 'final-guess';
  assert.equal(advise(pack, hidden).status, 'silent');
  assert.equal(
    advise(pack, {
      ...task,
      input: readSeat(initialize(pack, makeSetup('BTX')).state!, 'p0', 'team'),
    }).status,
    'silent',
  );
});

test('a hidden script unrelated to the observed roster does not receive a vote', () => {
  const { pack, task } = exerciseTask(btx);
  const extra = structuredClone(task.hypotheses[0]!);
  extra.setup.characters.find((c) => c.id === 'transfer')!.enterDay = 1;
  const result = advise(pack, { ...task, hypotheses: [extra] });
  assert.notEqual(result.status, 'ready');
  assert.equal(result.stats.matched, 0);
});

test('an alternative concealed mastermind play with the same landings is not distinguished before reveal', () => {
  const { pack, task } = exerciseTask(btx);
  const h = structuredClone(task.hypotheses[0]!);
  const last = h.choices.pop()!;
  assert.equal(last.actor, 'mastermind');
  const root = replay(pack, h);
  assert.ok(root.status === 'replayed');
  const other = place(
    pack,
    root.state,
    { kind: 'intrigue+1', target: 'hospital' },
    { kind: 'intrigue+2', target: 'school' },
    { kind: 'block-goodwill', target: 'city' },
  );
  const alternate = readSeat(other, 'p1', 'team');
  assert.deepEqual(alternate, task.input);
  const candidates = [...task.hypotheses, hypothesis(other)];
  const result = advise(pack, { ...task, hypotheses: candidates });
  assert.ok(result.status === 'ready');
  assert.equal(result.stats.matched, 3);
  assert.deepEqual(result, advise(pack, { ...task, input: alternate, hypotheses: candidates }));
});

test('a changed hidden name or reordered hypotheses cannot serve as an answer key', () => {
  const { pack, task } = exerciseTask(btx);
  // Use IDs whose lexical order differs from the exercise to force a different tie.
  const map: Record<string, string> = {
    girl: 'z9',
    transfer: 'a2',
    clerk: 'b3',
    doctor: 'c7',
    maiden: 'd1',
  };
  const renamed = task.hypotheses.map((h) => {
    const copy = structuredClone(h);
    for (const c of copy.setup.characters) c.id = map[c.id]!;
    for (const step of copy.choices)
      if (step.choice.kind === 'cards')
        for (const p of step.choice.placements) p.target = map[p.target] ?? p.target;
    return copy;
  });
  const r = replay(pack, renamed[1]!);
  assert.ok(r.status === 'replayed');
  const advice = advise(pack, {
    ...task,
    input: readSeat(r.state, 'p1', 'team'),
    hypotheses: renamed,
  });
  assert.ok(advice.status === 'ready' && advice.choice.kind === 'cards');
  assert.ok(['a2', 'b3', 'z9', 'd1'].includes(advice.choice.placements[0]!.target));
  assert.equal(advice.stats.matched, 2);
});
