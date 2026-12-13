import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, resolve, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const webRequire = createRequire(join(root, 'apps/web/package.json'));
const viteFile = webRequire.resolve('vite'), viteRequire = createRequire(viteFile);
const { build: viteBuild } = await import(pathToFileURL(viteFile).href);
const { build: esbuild, version: esbuildVersion } = await import(pathToFileURL(viteRequire.resolve('esbuild')).href);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const slash = value => value.replaceAll('\\', '/');
const [output, first, last, ...flags] = process.argv.slice(2);
const guiOnly = flags.includes('--gui-only'), shellAt = flags.indexOf('--shell-from');
const frozenShell = shellAt < 0 ? root : resolve(flags[shellAt + 1]);
if (!output || !first || !last) throw Error('Use build.mjs <independent-output> <frozen-v1-source> <frozen-v5-source>');
const out = resolve(output), shell = join(out, 'shell'), marker = join(out, 'build-owner.json');
if (existsSync(out) && !existsSync(marker)) throw Error('Refuse an existing output directory without this builder ownership marker');
mkdirSync(out, { recursive: true });
writeFileSync(marker, JSON.stringify({ kind: 'solver14-production-build', workspace: root }, null, 2));
const rootHtml = join(root, 'tragedy-test-ui.html'), rootHtmlBefore = existsSync(rootHtml) ? sha(readFileSync(rootHtml)) : null;
function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const item of readdirSync(from, { withFileTypes: true })) {
    const input = join(from, item.name), output = join(to, item.name);
    if (item.isDirectory()) copyTree(input, output);
    else if (item.isFile()) writeFileSync(output, readFileSync(input));
    else throw Error('Unexpected link in frozen shell: ' + input);
  }
}
for (const path of ['apps/web/src', 'apps/server/src', 'scripts/engine/production']) {
  console.log('Freeze shared shell:', path);
  copyTree(join(frozenShell, path), join(shell, path));
}
writeFileSync(join(shell, 'tsconfig.base.json'), readFileSync(join(root, 'tsconfig.base.json')));
// React source files rely on automatic JSX runtime imports. A src-only shell
// silently falls back to classic JSX and can fail only after opening a game.
writeFileSync(join(shell, 'apps/web/tsconfig.json'), readFileSync(join(root, 'apps/web/tsconfig.json')));
writeFileSync(join(shell, 'apps/server/tsconfig.json'), readFileSync(join(root, 'apps/server/tsconfig.json')));
for (const name of ['engine', 'content', 'contracts'])
  if (existsSync(join(root, 'packages', name, 'tsconfig.json')))
    throw Error('Package config now exists; add an isolated config overlay before building: ' + name);
const shellFiles = [];
function walk(dir) { for (const item of readdirSync(dir, { withFileTypes: true })) {
  const file = join(dir, item.name); if (item.isDirectory()) walk(file);
  else shellFiles.push({ path: slash(relative(shell, file)), sha256: sha(readFileSync(file)) });
} }
walk(shell); shellFiles.sort((a, b) => a.path.localeCompare(b.path));
const shellSha = sha(JSON.stringify(shellFiles));
const manifest = { createdAt: new Date().toISOString(), status: guiOnly ? 'gui-built-not-tested' : 'built-not-benchmarked', node: process.version,
  builderSha256: sha(readFileSync(fileURLToPath(import.meta.url))),
  esbuild: esbuildVersion, vite: JSON.parse(readFileSync(webRequire.resolve('vite/package.json'), 'utf8')).version,
  settings: { node: { minify: true, keepNames: false, platform: 'node', target: 'node22' },
    browser: { vite: true, minify: true, format: 'iife', cryptoAlias: 'frozen apps/web/src/offline/hash.ts' } },
  shellSha, shellFiles, versions: [], inputFiles: [], rootHtmlSha: rootHtmlBefore,
  productionConfiguration: { preserved: ['tsconfig.base.json', 'apps/web/tsconfig.json', 'apps/server/tsconfig.json'],
    absentInRealWorkspace: ['packages/engine/tsconfig.json', 'packages/content/tsconfig.json', 'packages/contracts/tsconfig.json'] },
  limitations: ['Fixed slices with real public revision deduplication and gate/restart mapping; not real 100ms scheduling.',
    'Prepared campaign openings retain the controlled complete public roster.',
    'GUI source-report test reads the shared current docs HTML; other six tests use the selected frozen GUI artifact.'] };

function page(worker, title) {
  const source = JSON.stringify(worker).replaceAll('<', '\\u003c');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title><style>body{font:16px/1.6 system-ui;max-width:1100px;margin:32px auto;padding:20px}pre{white-space:pre-wrap;overflow-wrap:anywhere}button{padding:9px}</style><h1>${title}</h1><p>固定预算 worker 验证入口。选择已保存的完整公开输入，结果与完整内核摘要可下载。非自动100ms调度或页面响应速度测量。</p><input id="file" type="file" accept=".json"><button id="run">运行固定4096预算</button><button id="save" disabled>下载结果</button><pre id="status">等待输入；重基准应在空闲机器运行。</pre><script>
const workerSource=${source}; let request, lastResult;
${readFileSync(join(shell, 'scripts/engine/production/browser-controller.js'), 'utf8')}
installSolver14Benchmark(workerSource);
document.querySelector('#file').onchange=async e=>{request=JSON.parse(await e.target.files[0].text());document.querySelector('#status').textContent='已加载 '+request.id+' / '+request.frames.length+' 个真实命令返回';};
document.querySelector('#run').onclick=async()=>{if(!request)return;document.querySelector('#status').textContent='运行中';lastResult=await solver14Benchmark(request);document.querySelector('#status').textContent=JSON.stringify(lastResult,null,2);document.querySelector('#save').disabled=false;};
document.querySelector('#save').onclick=()=>{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(lastResult,null,2)],{type:'application/json'}));a.download=request.id+'-browser-result.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);};
</script></html>`;
}
for (const [version, folder] of [['v1', first], ['v5', last]]) {
  const source = resolve(folder), destination = join(out, version); mkdirSync(destination, { recursive: true });
  const used = new Set();
  const redirect = (id, importer) => {
    const [plain, query] = id.split('?');
    if (!isAbsolute(plain) && !plain.startsWith('.')) return undefined;
    const absolute = slash(isAbsolute(plain) ? plain : resolve(dirname(importer ?? root), plain));
    let target;
    const pack = absolute.match(/\/packages\/(engine|contracts|content)\/src\/(.*)$/);
    const app = absolute.match(/\/apps\/(web|server)\/src\/(.*)$/);
    if (pack) target = join(source, 'packages', pack[1], 'src', pack[2]);
    else if (app) target = join(shell, 'apps', app[1], 'src', app[2]);
    if (!target) return undefined;
    if (!existsSync(target) && target.endsWith('.js') && existsSync(target.slice(0, -3) + '.ts')) target = target.slice(0, -3) + '.ts';
    if (!existsSync(target)) {
      for (const suffix of ['.ts', '.tsx', '.js', '/index.ts']) if (existsSync(target + suffix)) { target += suffix; break; }
    }
    return target + (query ? '?' + query : '');
  };
  const originalImporter = importer => {
    if (!importer) return join(root, 'apps/web/src/main.tsx');
    const clean = importer.split('?')[0];
    if (slash(clean).startsWith(slash(shell) + '/')) return join(root, relative(shell, clean));
    if (slash(clean).startsWith(slash(source) + '/')) return join(root, relative(source, clean));
    return clean;
  };
  const plugin = () => ({ name: 'frozen-solver14-source', enforce: 'pre',
    async resolveId(id, importer) {
      if (id.startsWith('\0') || id.startsWith('node:')) return null;
      const routed = redirect(id, importer); if (routed) return routed;
      if (importer && !id.startsWith('.') && !isAbsolute(id) && originalImporter(importer) !== importer)
        return this.resolve(id, originalImporter(importer), { skipSelf: true });
      return null;
    },
    transform(_code, id) { if (existsSync(id.split('?')[0])) used.add(id.split('?')[0]); },
  });
  const artifacts = [];
  if (!guiOnly) {
  const nodeFile = join(destination, 'node-benchmark.mjs');
  const nodeBuilt = await esbuild({ entryPoints: [join(shell, 'scripts/engine/production/node-entry.ts')], outfile: nodeFile,
    bundle: true, minify: true, keepNames: false, format: 'esm', platform: 'node', target: 'node22', metafile: true,
    plugins: [{ name: 'frozen-source', setup(build) { build.onResolve({ filter: /.*/ }, args => {
      if (args.path.startsWith('node:')) return { path: args.path, external: true };
      const routed = redirect(args.path, args.importer); if (routed) return { path: routed };
      if (args.importer && !args.path.startsWith('.') && !isAbsolute(args.path))
        return { path: createRequire(originalImporter(args.importer)).resolve(args.path) };
      return undefined;
    }); } }],
  });
  for (const path of Object.keys(nodeBuilt.metafile.inputs)) used.add(resolve(path));
  artifacts.push({ path: slash(relative(out, nodeFile)), sha256: sha(readFileSync(nodeFile)) });
  }
  const alias = [
    { find: /^\.\/api$/, replacement: join(shell, 'apps/web/src/offline/api.ts') },
    { find: 'node:crypto', replacement: join(shell, 'apps/web/src/offline/hash.ts') },
  ];
  async function bundle(entry, name) {
    const built = await viteBuild({ configFile: false, root: join(root, 'apps/web'), plugins: [plugin()],
      resolve: { alias, dedupe: ['react', 'react-dom'] }, worker: { format: 'iife', plugins: () => [plugin()] },
      define: { 'process.env.NODE_ENV': JSON.stringify('production'),
        'import.meta.env.VITE_REVIEW_BUILD': JSON.stringify('solver14-' + version + '-' + shellSha.slice(0, 12)) },
      build: { write: false, minify: true, cssCodeSplit: false, lib: { entry, name, formats: ['iife'] } },
    });
    const output = (Array.isArray(built) ? built[0] : built).output;
    return { js: output.filter(o => o.type === 'chunk').map(o => o.code).join('\n'),
      css: output.filter(o => o.type === 'asset' && o.fileName.endsWith('.css')).map(o => o.source).join('\n') };
  }
  if (!guiOnly) {
  const browser = await bundle(join(shell, 'scripts/engine/production/browser-entry.ts'), 'Solver14BenchmarkWorker');
  const workerFile = join(destination, 'browser-worker.js'), browserFile = join(destination, 'browser-benchmark.html');
  writeFileSync(workerFile, browser.js); writeFileSync(browserFile, page(browser.js, '求解器生产构建验证 · ' + version));
  for (const path of [workerFile, browserFile]) artifacts.push({ path: slash(relative(out, path)), sha256: sha(readFileSync(path)) });
  }
  const gui = await bundle(join(shell, 'apps/web/src/main.tsx'), 'TragedyReview');
  const guiFile = join(destination, 'tragedy-test-ui.html');
  writeFileSync(guiFile, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>惨剧轮回 · ${version}独立验证</title><style>${gui.css}</style><div id="root"></div><script>${gui.js.replace(/<\/script/gi, '<\\/script')}</script></html>`);
  const files = [...used].filter(p => existsSync(p) && !slash(p).includes('/node_modules/')).sort().map(path => {
    if (/\/packages\/(engine|contracts|content)\/src\//.test(slash(path)) && !slash(path).startsWith(slash(source) + '/'))
      throw Error('Mixed package source: ' + path);
    return { path, sha256: sha(readFileSync(path)) };
  });
  artifacts.push({ path: slash(relative(out, guiFile)), sha256: sha(readFileSync(guiFile)) });
  manifest.versions.push({ version, source, files, artifacts });
  writeFileSync(join(destination, 'build-inputs.json'), JSON.stringify({ version, source, shellSha, files, artifacts }, null, 2));
}
if (!guiOnly) {
const baseline = await import(pathToFileURL(join(out, 'v1/node-benchmark.mjs')).href);
mkdirSync(join(out, 'inputs'), { recursive: true });
for (const [id, through] of [['s3-p2', 21], ['s14-p0', 77]]) {
  const file = join(dirname(first), 'cases', id + '.json');
  const prepared = baseline.prepare(JSON.parse(readFileSync(file, 'utf8')), through);
  const path = join(out, 'inputs', id + '-' + through + '.json'); writeFileSync(path, JSON.stringify(prepared));
  manifest.inputFiles.push({ id, through, caseFile: file, caseSha256: sha(readFileSync(file)), path: slash(relative(out, path)), sha256: sha(readFileSync(path)), frames: prepared.frames.length });
}
}
if (rootHtmlBefore !== (existsSync(rootHtml) ? sha(readFileSync(rootHtml)) : null)) throw Error('Root UI changed during independent build');
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ status: manifest.status, out, versions: manifest.versions.map(v => v.version), inputFiles: manifest.inputFiles }));

