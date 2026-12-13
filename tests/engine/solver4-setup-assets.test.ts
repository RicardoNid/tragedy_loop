import assert from 'node:assert/strict';
import test from 'node:test';
import { officialModules } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { loadModuleSetup } from '../../packages/engine/src/solver4/setup-assets.js';
import { compileSetup, executeSetup } from '../../packages/engine/src/solver4/compiler.js';
import { compileModuleSetup } from '../../packages/engine/src/runtime/module-setup.js';
import { setupCases } from '../../scripts/engine/solver4-setup-cases.js';

test('all official setup templates load from disk and equal the native compiler', () => {
  for (const module of officialModules) for (const anniversary of [false, true]) {
    const pack = compileOfficial(module, anniversary), loaded = loadModuleSetup(pack);
    assert.equal(loaded.source, 'local', `${module}/${anniversary}`);
    assert.deepEqual(JSON.parse(JSON.stringify(loaded.template)), JSON.parse(JSON.stringify(compileModuleSetup(pack))));
    assert.equal(loadModuleSetup(structuredClone(pack)).template, loaded.template);
    assert.ok(Object.isFrozen(loaded.template.profiles[0]!.counts));
    assert.throws(() => loaded.template.domains[0]!.push('corruption'));
  }
});

test('modified native declarations cannot reuse an official asset with an unchanged digest', () => {
  const original = compileOfficial('BTX');
  const changes = [
    (p: typeof original) => { p.plots['谋杀计划']!.identities = { 主谋: 1 }; },
    (p: typeof original) => { p.identities['传谣人']!.max = 0; },
    (p: typeof original) => { p.characters['男学生']!.forbiddenInitial = 'civilian'; },
    (p: typeof original) => { p.characters['女学生']!.attributes = []; },
    (p: typeof original) => { p.setupRules.xSlots = 1; },
    (p: typeof original) => { p.identities['杀手']!.supported = false; },
  ];
  for (const change of changes) {
    const pack = structuredClone(original);
    change(pack);
    assert.equal(pack.digest, original.digest);
    const loaded = loadModuleSetup(pack);
    assert.equal(loaded.source, 'custom');
    assert.deepEqual(loaded.template, compileModuleSetup(pack));
    assert.equal(loadModuleSetup(pack).template, loaded.template, 'identical custom rules compile only once');
    pack.characters['男学生']!.attributes.push('少女');
    assert.notEqual(loadModuleSetup(pack).template, loaded.template, 'mutable caller edits invalidate the cache');
  }
  const onlyAbility = structuredClone(original);
  onlyAbility.identities['杀人狂']!.abilities = [];
  assert.equal(loadModuleSetup(onlyAbility).source, 'local', 'setup-independent abilities must not invalidate setup data');
});

test('game bindings and propagation never mutate shared module templates or another game', () => {
  for (const module of ['FS', 'BTX'] as const) for (const anniversary of [false, true]) {
    const pack = compileOfficial(module, anniversary);
    const view = setupCases().find(c => c.view.module === module && c.view.anniversary === anniversary && c.view.characters.length === 6)!.view;
    view.incidents = [];
    const template = loadModuleSetup(pack).template;
    const before = JSON.stringify(template);
    const first = compileSetup(pack, view), second = compileSetup(pack, view);
    const running = executeSetup(first);
    const active = running.find(p => p.active)!;
    active.store.narrow('identity:c0', []);
    assert.equal(active.store.propagate(), false);
    first.branches[0]!.domains['identity:c0']!.length = 0;
    assert.deepEqual(compileSetup(pack, view), second);
    const larger = structuredClone(view);
    larger.characters.push({ ...larger.characters[0]!, id: 'extra' });
    larger.roster!.push({ id: 'extra', character: larger.characters[0]!.character });
    assert.ok(compileSetup(pack, larger).branches.some(b => b.domains['identity:extra']));
    assert.equal(JSON.stringify(template), before);
  }
});
