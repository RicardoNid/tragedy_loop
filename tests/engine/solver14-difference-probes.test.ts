import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { loadProbeSource } from '../../scripts/engine/solver14-difference-probes.js';

test('difference probes load content, solver and conditional compiler from the selected source', async () => {
  const parent = resolve('tmp');
  mkdirSync(parent, { recursive: true });
  const folder = mkdtempSync(join(parent, 'difference-source-'));
  const create = (name: string) => {
    const source = join(folder, name);
    const put = (file: string, content: string) => {
      const target = join(source, file);
      mkdirSync(resolve(target, '..'), { recursive: true });
      writeFileSync(target, content);
    };
    put('packages/content/src/official/compile.ts',
      `export const compileOfficial = (module) => ({ module, source: ${JSON.stringify(name)} });`);
    put('packages/engine/src/solver4/index.ts',
      `export class Solver4 { snapshot() { return { status: ${JSON.stringify(name)} }; } }`);
    put('packages/engine/src/solver4/compiler.ts',
      `export const publicValue = (key, value) => ${JSON.stringify(name + ':')} + key + '=' + value;`);
    return source;
  };
  try {
    const before = await loadProbeSource(create('before'));
    const after = await loadProbeSource(create('after'));
    for (const [name, source] of [['before', before], ['after', after]] as const) {
      assert.deepEqual(source.compileOfficial('MZ'), { module: 'MZ', source: name });
      assert.equal(new source.Solver4({} as never, {} as never).snapshot().status, name);
      assert.equal(source.compiler.publicValue('identity:c3', '预言家'), name + ':identity:c3=预言家');
    }
    assert.equal(before.compiler.publicValue('culprit:2', 'c5'), 'before:culprit:2=c5');
  } finally {
    const child = relative(parent, folder);
    assert.ok(child && !child.startsWith('..') && !isAbsolute(child));
    rmSync(folder, { recursive: true, force: true });
  }
});
