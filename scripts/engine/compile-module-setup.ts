import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { officialModules } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { compileModuleSetup } from '../../packages/engine/src/runtime/module-setup.js';

const target = new URL('../../packages/content/src/generated/module-setup.json', import.meta.url);
const assets = Object.fromEntries(officialModules.flatMap(module => [false, true].map(anniversary =>
  [`${module}:${anniversary}`, compileModuleSetup(compileOfficial(module, anniversary))])));
const output = JSON.stringify(assets) + '\n';
if (process.argv.includes('--check')) assert.equal(readFileSync(target, 'utf8') === output, true,
  '本地模组制作约束已过期，请运行 pnpm compile:solver4-setup');
else writeFileSync(target, output);
console.log(`${process.argv.includes('--check') ? 'Verified' : 'Compiled'} ${Object.keys(assets).length} module/anniversary templates (${Buffer.byteLength(output)} bytes).`);
