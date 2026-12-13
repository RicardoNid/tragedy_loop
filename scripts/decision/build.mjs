import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { build } = await import(pathToFileURL(require.resolve('vite')).href);
const result = await build({
  configFile: false,
  root: join(root, 'apps/web'),
  resolve: { alias: { 'node:crypto': join(root, 'apps/web/src/offline/hash.ts') } },
  worker: { format: 'iife' },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    write: false,
    minify: true,
    cssCodeSplit: false,
    lib: {
      entry: join(root, 'apps/web/src/decision/main.tsx'),
      name: 'DecisionPractice',
      formats: ['iife'],
    },
  },
});
const output = (Array.isArray(result) ? result[0] : result).output;
const js = output
  .filter((x) => x.type === 'chunk')
  .map((x) => x.code)
  .join('\n')
  .replace(/<\/script/gi, '<\\/script');
const css = output
  .filter((x) => x.type === 'asset' && x.fileName.endsWith('.css'))
  .map((x) => x.source)
  .join('\n');
const dir = join(root, 'products', 'decision');
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(dir, 'index.html'),
  `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>惨剧轮回 · 基础决策器</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`,
);
console.log('products/decision/index.html');
