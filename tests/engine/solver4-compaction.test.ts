import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import {
  ConstraintStore,
  relation,
} from '../../packages/engine/src/runtime/knowledge-constraints.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';
import { compileSetup } from '../../packages/engine/src/solver4/compiler.js';
import { DeductionRuntime } from '../../packages/engine/src/solver4/runtime.js';

const store = (left: string[], right: string[]) =>
  new ConstraintStore(
    new Map([
      ['a', new Set(left)],
      ['b', new Set(right)],
    ]),
  );

test('relation compaction keeps the immortal exception and both inference directions', () => {
  const left = ['主谋', '传谣人', '平民', '杀人狂'];
  const right = ['平民', '时间旅者'];
  const s = store(left, right);
  const c = relation('missing-kill', 'a', 'b', (a, b) => a !== '杀人狂' || b === '时间旅者');
  s.add(c);
  assert.ok(c.program?.kind === 'table');
  assert.deepEqual(c.program.rows, [
    { a: ['主谋', '传谣人', '平民'], b: right },
    { a: ['杀人狂'], b: ['时间旅者'] },
  ]);
  const serialized = JSON.parse(JSON.stringify(c.program));
  const killer = store(['杀人狂'], right);
  killer.addProgram('serialized', serialized);
  assert.ok(killer.propagate());
  assert.deepEqual([...killer.values('b')], ['时间旅者']);
  const mortal = store(left, ['平民']);
  mortal.addProgram('serialized', serialized);
  assert.ok(mortal.propagate());
  assert.deepEqual([...mortal.values('a')], ['主谋', '传谣人', '平民']);
});

test('compacted tables preserve all 512 binary relations on every nonempty subdomain', () => {
  const left = ['a0', 'a1', 'a2'],
    right = ['b0', 'b1', 'b2'];
  const subset = (values: string[], bits: number) => values.filter((_, i) => bits & (1 << i));
  for (let bits = 0; bits < 512; bits++) {
    const pairs = left.flatMap((a, i) =>
      right.flatMap((b, j) => (bits & (1 << (i * 3 + j)) ? [[a, b] as const] : [])),
    );
    const base = store(left, right);
    const c = relation('binary', 'a', 'b', (a, b) => pairs.some(([x, y]) => a === x && b === y));
    base.add(c);
    assert.ok(c.program?.kind === 'table');
    const program = JSON.parse(JSON.stringify(c.program));
    for (let aBits = 1; aBits < 8; aBits++)
      for (let bBits = 1; bBits < 8; bBits++) {
        const a = subset(left, aBits),
          b = subset(right, bBits);
        const allowed = pairs.filter(([x, y]) => a.includes(x) && b.includes(y));
        const narrowed = store(a, b);
        narrowed.addProgram('serialized', program);
        assert.equal(narrowed.propagate(), allowed.length > 0, `${bits}/${aBits}/${bBits}`);
        if (!allowed.length) continue;
        assert.deepEqual(
          [...narrowed.values('a')].sort(),
          [...new Set(allowed.map(([x]) => x))].sort(),
        );
        assert.deepEqual(
          [...narrowed.values('b')].sort(),
          [...new Set(allowed.map(([, y]) => y))].sort(),
        );
      }
  }
});

test('relation compaction preserves existing behavior when its two keys alias', () => {
  const values = ['x', 'y', 'z'];
  const s = new ConstraintStore(new Map([['a', new Set(values)]]));
  const c = relation('alias', 'a', 'a', (x, y) => x !== y);
  s.add(c);
  assert.ok(c.program?.kind === 'table');
  assert.deepEqual(
    c.program.rows,
    values.map((x) => ({ a: values.filter((y) => x !== y) })),
  );
});

function opening(): PlayerView {
  return {
    revision: 0,
    module: 'BTX',
    anniversary: false,
    loops: 2,
    days: 3,
    loop: 1,
    day: 1,
    phase: 'discussion',
    captain: 'p0',
    discussionAllowed: true,
    boards: { hospital: 0, school: 0, shrine: 0, city: 0 },
    characters: ['男学生', '女学生', '巫女', '大小姐', '刑警', '偶像'].map((character, i) => ({
      id: String(i),
      character,
      area: i < 2 ? 'school' : i < 4 ? 'shrine' : 'city',
      status: 'alive',
      counters: zeroCounters(),
    })),
    incidents: [],
    placements: [],
    hands: {},
    observations: [],
  };
}

interface KillOrigin {
  binding: {
    owner: string;
    target: string;
    clock: Pick<Observation, 'loop' | 'day' | 'phase'>;
    characters: PlayerView['characters'];
    boards: PlayerView['boards'];
  };
  completeness: { closure: Observation };
}

test('missing-kill proofs share one frozen snapshot per window and preserve later-window state', () => {
  const pack = compileOfficial('BTX'),
    view = opening();
  const runtime = new DeductionRuntime(pack, view, compileSetup(pack, view), [], 0);
  function close(day: number, sequence: number) {
    runtime.consumeStep([{ sequence, loop: 1, day, phase: 'day-end', type: 'boundary', data: {} }]);
    runtime.consumeStep([
      {
        sequence: sequence + 1,
        loop: 1,
        day: day + 1,
        phase: 'day-start',
        type: 'boundary',
        data: {},
        completion: { scope: 'window', loop: 1, day, phase: 'day-end', interrupted: false },
      },
    ]);
    return runtime.executions
      .filter((e) => e.through === sequence + 1 && e.execution.name.startsWith('missing-kill:'))
      .map((e) => e.execution.origin as KillOrigin);
  }
  const first = close(1, 1);
  assert.ok(first.length > 1);
  const snapshot = first[0]!.binding;
  for (const origin of first) {
    assert.equal(origin.binding.characters, snapshot.characters);
    assert.equal(origin.binding.boards, snapshot.boards);
    assert.equal(origin.completeness.closure.sequence, 2);
  }
  assert.ok(new Set(first.map((o) => o.binding.owner + ':' + o.binding.target)).size > 1);
  assert.ok(Object.isFrozen(snapshot.characters[0]!.counters));
  assert.throws(() => {
    snapshot.characters[0]!.counters.goodwill = 9;
  }, TypeError);
  assert.throws(() => {
    snapshot.boards.school = 9;
  }, TypeError);

  const changed = { ...view.characters[0]!, counters: { ...zeroCounters(), goodwill: 1 } };
  runtime.consumeStep([
    {
      sequence: 3,
      loop: 1,
      day: 2,
      phase: 'day-start',
      type: 'character',
      data: {
        character: changed.id,
        status: changed.status,
        area: changed.area,
        counters: changed.counters,
      },
    },
  ]);
  const second = close(2, 4);
  assert.ok(second.length > 1);
  assert.notEqual(second[0]!.binding.characters, snapshot.characters);
  assert.notEqual(second[0]!.binding.boards, snapshot.boards);
  assert.equal(second[0]!.binding.characters[0]!.counters.goodwill, 1);
  assert.equal(snapshot.characters[0]!.counters.goodwill, 0);
  for (const origin of second) {
    assert.equal(origin.binding.characters, second[0]!.binding.characters);
    assert.equal(origin.binding.boards, second[0]!.binding.boards);
    assert.equal(origin.binding.clock.day, 2);
    assert.equal(origin.completeness.closure.sequence, 5);
  }
  view.characters[0]!.counters.goodwill = 99;
  assert.equal(snapshot.characters[0]!.counters.goodwill, 0);
  assert.equal(second[0]!.binding.characters[0]!.counters.goodwill, 1);
});
