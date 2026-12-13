import assert from 'node:assert/strict';
import test from 'node:test';
import type { GameSetup } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { initialState, validateSetup } from '../../packages/engine/src/runtime/setup.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import {
  compileSetup,
  executeSetup,
  executeHypotheses,
} from '../../packages/engine/src/solver4/compiler.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';

function setup(mobs: number, anniversary: boolean, darkest = true): GameSetup {
  const roles = [
    '关键人物',
    '杀手',
    '主谋',
    '传谣人',
    darkest ? '亲友' : '平民',
    ...Array.from({ length: 4 }, (_, i) => (i < mobs ? '暴徒' : '平民')),
  ];
  return {
    module: 'FS',
    anniversary,
    loops: 2,
    days: 2,
    captain: 'p0',
    discussion: 'allowed',
    y: '谋杀计划',
    x: [darkest ? '最黑暗的剧本' : '流言四起'],
    incidents: [],
    characters: ['男学生', '女学生', '巫女', '刑警', '偶像', '大小姐', '职员', '教师', '医生'].map(
      (character, i) => ({ id: 'c' + i, character, identity: roles[i]! }),
    ),
    ...(anniversary ? { anniversaryFragment: 'c8' } : {}),
  };
}

for (const anniversary of [false, true]) {
  test(`FS mob setup anniversary=${anniversary}: native validation and serialized solver quotas agree on 0/1/2/3`, () => {
    const pack = compileOfficial('FS', anniversary);
    const opening = initialPlacementView(initialState(pack, setup(0, anniversary)));
    // Changing the number of mobs never changes the announced roster.
    const compiled = JSON.parse(JSON.stringify(compileSetup(pack, opening))) as ReturnType<
      typeof compileSetup
    >;
    for (const darkest of [true, false])
      for (const mobs of [0, 1, 2, 3]) {
        const input = setup(mobs, anniversary, darkest);
        const expected = darkest ? mobs <= 2 : mobs === 0;
        const errors = validateSetup(pack, input);
        assert.equal(errors.length === 0, expected, JSON.stringify({ darkest, mobs, errors }));
        if (!expected) assert.ok(errors.some((e) => e.code === 'identity-pool'));
        const profiles = executeSetup(compiled).filter(
          (p) => p.y === input.y && p.x.includes(input.x[0]!),
        );
        // Bind the allocated civilian slot before the native anniversary overlay.
        for (const p of profiles) {
          for (const c of input.characters)
            p.store.narrow('identity:' + c.id, [
              c.id === input.anniversaryFragment ? '@anniversary-fragment' : c.identity,
            ]);
          p.active &&= p.store.propagate();
        }
        assert.equal(
          profiles.some((p) => p.active),
          expected,
          `${darkest}/${mobs}`,
        );
      }
    // Required roles remain required when the optional quota is reduced to zero.
    for (const index of [3, 4]) {
      const input = setup(0, anniversary);
      input.characters[index]!.identity = '平民';
      assert.ok(validateSetup(pack, input).some((e) => e.code === 'identity-pool'));
      const profiles = executeSetup(compiled).filter(
        (p) => p.y === input.y && p.x.includes(input.x[0]!),
      );
      executeHypotheses(profiles, {
        kind: 'hypothesis',
        literals: input.characters
          .filter((c) => c.id !== input.anniversaryFragment)
          .map((c) => ({ key: 'identity:' + c.id, value: c.identity })),
      });
      assert.equal(
        profiles.some((p) => p.active),
        false,
      );
    }
    assert.deepEqual(pack.identities['暴徒']!.abilities, []);
    assert.deepEqual(pack.plots['最黑暗的剧本']!.abilities, []);
  });

  test(`FS mob setup anniversary=${anniversary}: solver4 retains 0–2 and excludes a third ordinary allocation`, () => {
    const pack = compileOfficial('FS', anniversary),
      input = setup(0, anniversary);
    const state = initialState(pack, input);
    state.phase = 'discussion';
    const solver = new Solver4(pack, initialPlacementView(state));
    const required = [
      { key: 'rule:Y', value: input.y },
      { key: 'rule:X', value: input.x[0]! },
      ...input.characters.slice(0, 5).map((c) => ({ key: 'identity:' + c.id, value: c.identity })),
    ];
    solver.setHypotheses(required);
    for (const id of ['c5', 'c6', 'c7'])
      assert.equal(solver.snapshot().candidates['identity:' + id]!['暴徒'], 'possible');
    assert.equal(
      solver.compatible(['c5', 'c6', 'c7'].map((id) => ({ key: 'identity:' + id, value: '暴徒' }))),
      'excluded',
    );
    solver.setHypotheses([
      ...required,
      { key: 'identity:c5', value: '暴徒' },
      { key: 'identity:c6', value: '暴徒' },
    ]);
    assert.equal(solver.snapshot().candidates['identity:c7']!['暴徒'], 'excluded');
    solver.setHypotheses([...required, { key: 'identity:c5', value: '暴徒' }]);
    assert.equal(solver.snapshot().candidates['identity:c7']!['暴徒'], 'possible');
    assert.deepEqual(solver.snapshot().candidates, solver.reconstruct().snapshot().candidates);
  });
}
