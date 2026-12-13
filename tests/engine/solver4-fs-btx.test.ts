import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { NativeContinuation } from '../../packages/engine/src/solver4/native-continuation.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import { initialState, validateSetup } from '../../packages/engine/src/runtime/setup.js';
import { clone, type EngineState, type RulePack } from '../../packages/engine/src/runtime/model.js';
import { drive, advance } from '../../packages/engine/src/runtime/engine.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import {
  compileSetup,
  executeSetup,
  dependencyPlans,
} from '../../packages/engine/src/solver4/compiler.js';
import { absenceProgramIndex } from '../../packages/engine/src/absence/programs.js';
import type { GameSetup } from '../../packages/contracts/src/game.js';

function traceWindow(pack: RulePack, start: EngineState) {
  const end = clone(start),
    offset = end.observations.protagonists.length;
  for (let i = 0; i < 300 && end.phase === start.phase; i++) {
    if (!end.pending) drive(pack, end, 1);
    else {
      const d = end.pending;
      const choice = d.options.find((c) => c.kind === 'pass') ?? d.options[0];
      assert.ok(choice, d.kind);
      const next = advance(
        pack,
        end,
        d.actor,
        { id: 'fixture-' + i, expectedRevision: end.revision, decisionId: d.id, choice },
        0,
      );
      assert.notEqual(next.status, 'rejected');
      Object.assign(end, next.state);
    }
  }
  assert.notEqual(end.phase, start.phase);
  return end.observations.protagonists.slice(offset);
}
function verifyWindow(pack: RulePack, start: EngineState, label: string) {
  const records = traceWindow(pack, start);
  const p: Profile = {
    id: label,
    y: start.setup.y,
    x: start.setup.x,
    identityCounts: {},
    active: true,
    store: new ConstraintStore(
      new Map(
        Object.values(start.characters)
          .filter((c) => c.character !== '临时工？')
          .map((c) => ['identity:' + c.id, new Set([c.initialIdentity])]),
      ),
    ),
  };
  const search = new NativeContinuation(pack, start, p);
  search.bindIdentities(initialPlacementView(start));
  const result = search.append(records, 12000);
  assert.equal(result.status, 'complete', label);
  assert.ok(result.branches, label + ': ' + JSON.stringify(result.firstMismatch));
  p.store.addProgram('serialized native result', JSON.parse(JSON.stringify(result.relation)));
  assert.ok(p.store.propagate(), label);
}

for (const module of ['FS', 'BTX'] as const)
  for (const anniversary of [false, true]) {
    test(`solver4 ${module} anniversary=${anniversary}: dependency inventory covers every native program`, () => {
      const pack = compileOfficial(module, anniversary);
      const native = absenceProgramIndex(pack);
      assert.deepEqual(native.unsupported, []);
      const key = (p: { kind: string; owner: string; id: string; timing: string }) =>
        [p.kind, p.owner, p.id, p.timing].join('/');
      assert.deepEqual(
        [...dependencyPlans(pack).values()]
          .flatMap((p) => (p.program ? [key(p.program)] : []))
          .sort(),
        native.programs.map(key).sort(),
      );
    });
    test(`solver4 ${module} anniversary=${anniversary}: every legal character declaration matches native setup`, () => {
      const pack = compileOfficial(module, anniversary);
      for (const def of Object.values(pack.characters).filter(
        (c) => !c.construction?.replacementOnly,
      )) {
        const exceptional = ['copy-other', 'outside-selected-pool'].includes(
          def.construction?.allocation ?? '',
        );
        const names = ['男学生', '女学生', '巫女', '刑警', '偶像', '大小姐', '教师'].filter(
          (n) => n !== def.name,
        );
        const roles = exceptional
          ? ['关键人物', '杀手', '主谋', '传谣人']
          : ['杀手', '主谋', '传谣人'];
        if (anniversary) roles.push('平民');
        const setup: GameSetup = {
          module,
          anniversary,
          loops: 2,
          days: 2,
          captain: 'p0',
          discussion: 'allowed',
          y: '谋杀计划',
          x: module === 'FS' ? ['流言四起'] : ['流言四起', '因果线'],
          incidents: [],
          characters: [
            {
              id: 'subject',
              character: def.name,
              identity:
                def.construction?.allocation === 'outside-selected-pool' ? '邪教徒' : '关键人物',
              initialArea: def.initial[0] ?? 'school',
              ...(def.construction?.allocation === 'copy-other' ? { copiedFrom: 'b0' } : {}),
              ...(def.construction?.arrival?.parameter === 'enterDay' ? { enterDay: 1 } : {}),
              ...(def.construction?.arrival?.parameter === 'enterLoop' ? { enterLoop: 1 } : {}),
              ...(def.construction?.parameter ? { x: 2 } : {}),
              ...(def.abilityArea ? { territory: 'shrine' as const } : {}),
            },
            ...roles.map((identity, i) => ({ id: 'b' + i, character: names[i]!, identity })),
          ],
          ...(anniversary ? { anniversaryFragment: 'b' + (roles.length - 1) } : {}),
        };
        assert.deepEqual(validateSetup(pack, setup), [], def.name);
        const state = initialState(pack, setup),
          view = initialPlacementView(state);
        // Construction is tested with the complete advertised roster. Solver4's
        // separate absent-until-observed policy is tested in solver4.test.ts.
        view.roster = setup.characters.map((c) => ({ id: c.id, character: c.character }));
        const profiles = executeSetup(compileSetup(pack, view));
        const p = profiles.find(
          (p) => p.active && p.y === setup.y && setup.x.every((x) => p.x.includes(x)),
        );
        assert.ok(p, def.name);
        for (const c of setup.characters)
          p.store.narrow('identity:' + c.id, [
            c.id === setup.anniversaryFragment ? '@anniversary-fragment' : c.identity,
          ]);
        assert.ok(p.store.propagate(), def.name);
      }
    });
    test(`solver4 ${module} anniversary=${anniversary}: all characters cross all incidents at both trigger sides`, () => {
      const pack = compileOfficial(module, anniversary);
      for (const def of Object.values(pack.characters).filter(
        (c) => !c.construction?.replacementOnly,
      ))
        for (const name of Object.keys(pack.incidents))
          for (const triggered of [false, true]) {
            const start = initialState(pack, {
              module,
              anniversary,
              loops: 2,
              days: 2,
              captain: 'p0',
              discussion: 'allowed',
              y: '',
              x: [],
              incidents: [{ day: 1, name, culprit: 'subject' }],
              characters: [
                {
                  id: 'subject',
                  character: def.name,
                  identity: '平民',
                  initialArea: 'school',
                  ...(def.construction?.parameter ? { x: 2 } : {}),
                  ...(def.abilityArea ? { territory: 'shrine' as const } : {}),
                },
                {
                  id: 'target',
                  character: def.name === '女学生' ? '男学生' : '女学生',
                  identity: '平民',
                  initialArea: 'school',
                },
              ],
            });
            start.phase = 'incident';
            start.characters.subject!.counters.paranoia = triggered ? 8 : 0;
            // The proxy's second actor has its own entry board and threshold.
            const replacement = Object.values(start.characters).find(
              (c) => c.character === '临时工？',
            );
            if (replacement) {
              replacement.status = 'alive';
              replacement.counters.paranoia = triggered ? 3 : 0;
            }
            verifyWindow(pack, start, `${module}/${anniversary}/${def.name}/${name}/${triggered}`);
          }
    });
  }
