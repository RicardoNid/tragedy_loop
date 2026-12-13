import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const [folder, platform, version, inputFile, output, ...flags] = process.argv.slice(2);
if (!folder || !['node', 'browser'].includes(platform) || !['v1', 'v5'].includes(version) || !inputFile || !output)
  throw Error('Use run.mjs <build-dir> <node|browser> <v1|v5> <prepared-input.json> <new-output-dir> [--work N --slices N --stage-ms N --path-ms N]');
const num = (name, fallback) => { const at = flags.indexOf(name); return at < 0 ? fallback : Number(flags[at + 1]); };
const limits = { stageMs: num('--stage-ms', 60000), pathMs: num('--path-ms', 300000) };
const options = { work: num('--work', 4096), slices: num('--slices', 1), joint: !flags.includes('--no-joint') };
const out = resolve(output), base = resolve(folder), input = resolve(inputFile), source = JSON.parse(readFileSync(join(base, 'manifest.json'), 'utf8'));
if (existsSync(join(out, 'result.json.gz'))) throw Error('Refuse overwrite'); mkdirSync(out, { recursive: true });
const sha = data => createHash('sha256').update(data).digest('hex');
const builtVersion = source.versions.find(v => v.version === version);
for (const artifact of builtVersion.artifacts)
  if (sha(readFileSync(join(base, artifact.path))) !== artifact.sha256) throw Error('Built artifact fingerprint changed: ' + artifact.path);
let result;
if (platform === 'node') {
  result = await new Promise(resolveRun => {
    const events = [], started = performance.now(); let progress = started, buffer = '', stderr = '', status = 'running', error;
    const child = spawn(process.execPath, [join(base, version, 'node-benchmark.mjs'), 'run', input, JSON.stringify(options)],
      { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setInterval(() => {
      if (status !== 'running') return;
      if (performance.now() - started > limits.pathMs || performance.now() - progress > limits.stageMs) {
        status = 'timeout'; error = performance.now() - started > limits.pathMs ? 'path limit' : 'stage limit'; child.kill();
      }
    }, 100);
    child.stdout.on('data', bytes => {
      buffer += bytes.toString(); let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const text = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        try {
          const event = JSON.parse(text); events.push({ ...event, receivedAtMs: performance.now() - started });
          if (event.type === 'stage' || event.type === 'measurement') progress = performance.now();
          if (event.type === 'done') status = 'complete';
          if (event.type === 'error') { status = 'error'; error = event.error; }
        } catch { stderr = (stderr + text).slice(-6000); }
      }
    });
    child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-6000); });
    child.on('error', failure => { status = 'error'; error = String(failure); });
    child.on('close', code => { clearInterval(timer); if (status === 'running' || (status === 'complete' && code !== 0)) { status = 'error'; error = 'exit ' + code + ': ' + stderr; }
      resolveRun({ status, error, events, wallMs: performance.now() - started, options, limits, node: process.version }); });
  });
} else {
  const { chromium } = createRequire(join(root, 'package.json'))('@playwright/test');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const context = await browser.newContext({ offline: true }); const page = await context.newPage();
    await page.addInitScript(() => {
      const Original = globalThis.Worker, terminated = new Set();
      const counters = { created: 0, terminated: 0 };
      globalThis.solver14PhysicalWorkers = counters;
      globalThis.Worker = class extends Original {
        constructor(...args) { super(...args); this.validationId = ++counters.created; }
        terminate() {
          if (!terminated.has(this.validationId)) { terminated.add(this.validationId); counters.terminated++; }
          return super.terminate();
        }
      };
    });
    await page.goto(pathToFileURL(join(base, version, 'browser-benchmark.html')).href);
    result = await page.evaluate(({ prepared, options, limits }) => globalThis.solver14Benchmark(prepared, options, limits),
      { prepared: JSON.parse(readFileSync(input, 'utf8')), options, limits });
    result.browser = browser.version();
    result.physicalWorkers = await page.evaluate(() => globalThis.solver14PhysicalWorkers);
  } finally { await browser.close(); }
}
const metadata = { platform, version, preparedInput: input, inputSha256: sha(readFileSync(input)),
  buildManifestSha256: sha(readFileSync(join(base, 'manifest.json'))), harnessSha256: sha(readFileSync(fileURLToPath(import.meta.url))),
  source: builtVersion, options, limits };
writeFileSync(join(out, 'result.json.gz'), gzipSync(JSON.stringify({ metadata, ...result })));
const checkpoints = result.events.filter(e => e.type === 'checkpoint').map(e => e.checkpoint);
const summary = { metadata, status: result.status, error: result.error, wallMs: result.wallMs,
  browser: result.browser, node: result.node, userAgent: result.userAgent,
  physicalWorkers: result.physicalWorkers, lifecycle: result.events.filter(e => e.type === 'lifecycle'),
  transport: result.events.filter(e => e.type === 'transport'),
  dispatch: result.events.filter(e => e.type === 'dispatch'), checkpoints,
  measurements: result.events.filter(e => e.type === 'measurement').map(e => e.measurement),
  joint: result.events.find(e => e.type === 'joint'), lastStage: result.events.filter(e => e.type === 'stage').at(-1),
  note: 'Fresh process/worker. Node is not browser timing. Fixed-budget dispatch/gate/restart benchmark is not the real 100ms schedule or UI latency. Update/refine includes publish; hashing and terminal joint are outside solver timing.' };
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ status: summary.status, out, platform, version, checkpoints: checkpoints.length, wallMs: summary.wallMs, error: summary.error }));
if (summary.status !== 'complete' || checkpoints.some(p => p.truthExcluded.length) || summary.joint?.result === 'excluded') process.exitCode = 1;
