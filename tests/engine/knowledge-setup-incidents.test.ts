import test from 'node:test';
import assert from 'node:assert/strict';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { compileSetup } from '../../packages/engine/src/solver4/compiler.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { PlayerView } from '../../packages/contracts/src/game.js';
import { BOARDS, zeroCounters } from '../../packages/engine/src/runtime/model.js';

for (const mode of ['ordinary', 'repeat', 'mixed', 'crowd', 'forged'] as const) {
  test(`initial incident relation preserves every culprit pair: ${mode}`, () => {
    const pack = structuredClone(compileOfficial('BTX'));
    // Exercise the shared setup compiler's repeat-culprit exception even
    // though that incident is not part of the BTX content catalogue.
    if (mode === 'repeat' || mode === 'mixed')
      pack.incidents['连续杀人'] = { ...pack.incidents['失踪']!, name: '连续杀人' };
    if (mode === 'crowd') pack.incidents['失踪']!.crowdThreshold = 2;
    if (mode === 'forged')
      pack.incidents['伪造事件'] = { ...pack.incidents['失踪']!, name: '伪造事件' };
    const names =
      mode === 'repeat'
        ? ['连续杀人', '连续杀人']
        : mode === 'mixed'
          ? ['连续杀人', '失踪']
          : ['失踪', '失踪'];
    const view: PlayerView = {
      revision: 0,
      module: 'BTX',
      anniversary: false,
      loops: 2,
      days: 2,
      loop: 1,
      day: 1,
      phase: 'discussion',
      captain: 'p0',
      discussionAllowed: true,
      characters: ['男学生', '女学生', '巫女', '刑警'].map((character, i) => ({
        id: String(i),
        character,
        area: 'school',
        status: 'alive',
        counters: zeroCounters(),
      })),
      boards: { hospital: 0, shrine: 0, city: 0, school: 0 },
      incidents: names.map((name, i) => ({ day: i + 1, name })),
      placements: [],
      hands: {},
      observations: [],
    };
    const setup = compileSetup(pack, view);
    assert.ok(setup.branches.length);
    for (const branch of setup.branches) {
      assert.equal(
        branch.constraints.some((c) => c.name === 'culprit-reuse'),
        mode === 'repeat' || mode === 'mixed' || mode === 'crowd',
      );
    }
    const branch = setup.branches[0]!;
    const keys = ['event:1', 'culprit:1', 'event:2', 'culprit:2'];
    const constraints = branch.constraints.filter(
      (c) =>
        'keys' in c.program &&
        c.program.keys.length > 0 &&
        c.program.keys.every((k) => keys.includes(k)),
    );
    // Exhaust the public incident subspace independently of identity quotas.
    // This also tests rejected pairs, not only the projected unary domains.
    for (const at of branch.domains['event:1']!)
      for (const ac of branch.domains['culprit:1']!)
        for (const bt of branch.domains['event:2']!)
          for (const bc of branch.domains['culprit:2']!) {
            const values = [at, ac, bt, bc];
            const store = new ConstraintStore(
              new Map(keys.map((key, i) => [key, new Set([values[i]!])])),
            );
            for (const c of constraints)
              store.addProgram(c.name, JSON.parse(JSON.stringify(c.program)));
            const board = (id: string) => (BOARDS as readonly string[]).includes(id);
            const legalKind = (event: string, culprit: string) =>
              (pack.incidents[event]!.crowdThreshold !== undefined) === board(culprit);
            const expected =
              legalKind(at, ac) &&
              legalKind(bt, bc) &&
              (ac !== bc || board(ac) || (at === '连续杀人' && bt === '连续杀人'));
            assert.equal(store.propagate(), expected, `${mode}: ${values.join(',')}`);
          }
  });
}
