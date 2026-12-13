import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../../../', import.meta.url)), require = createRequire(join(root, 'apps/web/package.json'));
const { transformWithEsbuild } = await import(pathToFileURL(require.resolve('vite')).href);
const ts = createRequire(join(root, 'package.json'))('typescript');
const [output, sourceFolder, shellFolder] = process.argv.slice(2);
if (!output || !sourceFolder || !shellFolder) throw Error('Use configuration-audit.mjs <new-out> <frozen-source> <frozen-shell>');
const out = resolve(output), source = resolve(sourceFolder), shell = resolve(shellFolder); mkdirSync(out, { recursive: true });
const sha = value => createHash('sha256').update(value).digest('hex');
function config(file) {
  const path = ts.findConfigFile(dirname(file), existsSync, 'tsconfig.json');
  if (!path) return { path: null, effectiveUseDefineForClassFields: false, note: 'Vite defaults to false when both target and useDefineForClassFields are absent.' };
  const parsed = ts.getParsedCommandLineOfConfigFile(path, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); } });
  return { path, sha256: sha(readFileSync(path)), target: ts.ScriptTarget[parsed.options.target], jsx: ts.JsxEmit[parsed.options.jsx],
    effectiveUseDefineForClassFields: parsed.options.useDefineForClassFields ?? ((parsed.options.target ?? 0) >= ts.ScriptTarget.ES2022) };
}
const rows = [];
for (const path of ['apps/server/src/solver4-runner.ts', 'apps/web/src/offline/solver4.worker.ts', 'apps/web/src/Knowledge4.tsx',
  'packages/engine/src/solver4/native-continuation.ts', 'packages/engine/src/solver4/native-values.ts',
  'packages/engine/src/solver4/proof-store.ts', 'packages/engine/src/solver4/session.ts']) {
  const frozen = join(path.startsWith('apps/') ? shell : source, path), actual = join(root, path), code = readFileSync(frozen, 'utf8');
  const options = { target: 'esnext', minify: false, minifyIdentifiers: false, minifySyntax: false, minifyWhitespace: false,
    treeShaking: false, keepNames: false, sourcemap: false };
  const a = await transformWithEsbuild(code, actual, options), b = await transformWithEsbuild(code, frozen, options);
  const exact = a.code === b.code;
  const row = { path, sameSourceSha256: sha(code), actualProductionConfig: config(actual), frozenConfig: config(frozen),
    actualTransformSha256: sha(a.code), frozenTransformSha256: sha(b.code), exact };
  if (!exact) {
    const stem = path.replaceAll('/', '_');
    writeFileSync(join(out, stem + '.actual.js'), a.code); writeFileSync(join(out, stem + '.frozen.js'), b.code);
    row.outputs = [stem + '.actual.js', stem + '.frozen.js'];
  }
  rows.push(row);
}
const result = { source, shell, method: 'Same frozen source text transformed by installed Vite transformWithEsbuild with actual-source and frozen-source filenames; mirrors vite:esbuild target/esnext non-minified stage. No source or config is changed.',
  packageConfigPresence: ['engine', 'content', 'contracts'].map(name => ({ path: 'packages/' + name + '/tsconfig.json', exists: existsSync(join(root, 'packages', name, 'tsconfig.json')) })), rows,
  allExact: rows.every(row => row.exact) };
writeFileSync(join(out, 'summary.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ allExact: result.allExact, changed: rows.filter(row => !row.exact).map(row => row.path) }));
