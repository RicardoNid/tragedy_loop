/** Independent diagnostics: never runs in a performance worker or warms its caches.
 * coverage <campaign-dir> <output-prefix>
 * digest <source-root> <case.json> <output.json> [through] [native-work-per-group=0] [hash=canonical]
 * timeline <source-root> <case.json> <output.json> [through] [native-work-per-group=0] [hash=canonical]
 * inspect <source-root> <case.json> <output.json> [through] [native-work-per-group=0]
 * joints <source-root> <case.json> <output.json> [1|4|both] [stage-ms=15000] [path-ms=120000]
 * compare <before.json> <after.json> <output.json>
 * paired <before-source> <after-source> <case.json> <output-dir> [path-ms=600000] [hash=merkle]
 * Digest and joint modes use complete announcement groups, including an unfinished
 * window when its individual publication group is complete. Native work is explicit.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, renameSync, openSync, closeSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Observation } from '../../packages/contracts/src/game.js';
import type { CampaignCase } from './solver14-cases.js';
import { trueLiterals, type Checkpoint } from './solver14-worker.js';
import { runProcess } from './solver14-soak.js';

/** Streaming, key-order-independent JSON hash; arrays retain their semantic order. */
function canonicalTokens(value: unknown, flush: (text: string) => void) {
  let tokens: string[] = [], size = 0;
  function put(token: string) {
    tokens.push(token); size += token.length;
    if (size >= 65536) { flush(tokens.join('')); tokens = []; size = 0; }
  }
  function visit(v: unknown): void {
    if (Array.isArray(v)) {
      put('[');
      for (let i = 0; i < v.length; i++) { if (i) put(','); visit(v[i]); }
      put(']');
    } else if (v !== null && typeof v === 'object') {
      put('{');
      Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .forEach(([k, x], i) => { if (i) put(','); put(JSON.stringify(k)); put(':'); visit(x); });
      put('}');
    } else put(JSON.stringify(v) ?? 'null');
  }
  visit(value); flush(tokens.join(''));
}
export function digest(value: unknown) {
  const hash = createHash('sha256');
  canonicalTokens(value, text => { hash.update(text); });
  return hash.digest('hex');
}
/** Hash each section and the complete canonical JSON in one traversal. */
export function fingerprintParts(data: Record<string, unknown>) {
  const complete = createHash('sha256'), components: Record<string, string> = {};
  complete.update('{');
  Object.entries(data).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).forEach(([key, value], i) => {
    if (i) complete.update(',');
    complete.update(JSON.stringify(key) + ':');
    const section = createHash('sha256');
    canonicalTokens(value, text => { complete.update(text); section.update(text); });
    components[key] = section.digest('hex');
  });
  complete.update('}');
  return { sha256: complete.digest('hex'), components };
}
/** Content hashes have the same result for shared or separately copied subtrees.
 * Cross-call caching is permitted only for recursively frozen objects. */
export function treeHasher() {
  type Hashed = { hash: string; immutable: boolean };
  const frozen = new WeakMap<object, Hashed>(), primitives = new Map<unknown, Hashed>();
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  function visit(value: unknown, current: WeakMap<object, Hashed>): Hashed {
    if (value === null || typeof value !== 'object') {
      let result = primitives.get(value);
      if (!result) { result = { hash: sha('primitive:' + (JSON.stringify(value) ?? 'null')), immutable: true }; primitives.set(value, result); }
      return result;
    }
    const known = frozen.get(value) ?? current.get(value);
    if (known) return known;
    const children = Array.isArray(value) ? Array.from(value, child => ['', visit(child, current)] as const)
      : Object.entries(value).filter(([, child]) => child !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => [key, visit(child, current)] as const);
    const result = { hash: sha(JSON.stringify([Array.isArray(value) ? 'array' : 'object', children.map(([key, child]) => [key, child.hash])])),
      immutable: Object.isFrozen(value) && children.every(([, child]) => child.immutable) };
    current.set(value, result);
    if (result.immutable) frozen.set(value, result);
    return result;
  }
  return (data: Record<string, unknown>) => {
    const current = new WeakMap<object, Hashed>();
    const components = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, visit(value, current).hash]));
    return { sha256: visit(data, current).hash, components };
  };
}

/** A protagonist win after final guessing is deliberately not called loop escape. */
export function outcomeCoverage(history: readonly Observation[]) {
  const failed = new Set<number>();
  const failures = history.filter(o => o.type === 'failure' &&
    ['protagonist-failure', 'protagonist-death'].includes(String(o.data.result)));
  for (const o of failures) failed.add(o.loop);
  const finish = history.filter(o => o.type === 'boundary' && o.phase === 'finished').at(-1);
  const win = history.filter(o => o.type === 'victory').at(-1);
  const terminalWindow = finish?.completion?.phase;
  return {
    escapedLoop: win?.data.winner === 'protagonists' && terminalWindow === 'loop-end' && !failed.has(win.loop),
    failureLoops: [...failed].sort((a, b) => a - b),
    failureAnnouncements: failures.map(o => ({ sequence: o.sequence, loop: o.loop, day: o.day, phase: o.phase, result: o.data.result })),
    finalGuess: terminalWindow === 'final-guess',
    winner: win?.data.winner,
    terminalWindow,
  };
}

function save(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file + '.tmp', JSON.stringify(value, null, 2));
  renameSync(file + '.tmp', file);
}
const escape = (x: unknown) => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export function coverage(folder: string, output: string) {
  const rows: { id: string; script: number; module: string; anniversary: boolean; seed: number; pathSeed: number;
    setup: string; path: string; forward: string; replay: string; outcomes: ReturnType<typeof outcomeCoverage> }[] = [];
  const unreadable: { file: string; error: string }[] = [];
  const phases = new Map<string, number>();
  for (const file of readdirSync(resolve(folder, 'cases')).filter(f => f.endsWith('.json')).sort()) {
    try {
      const c = JSON.parse(readFileSync(resolve(folder, 'cases', file), 'utf8')) as CampaignCase;
      rows.push({ id: c.id, script: c.script, module: c.setup.module, anniversary: c.setup.anniversary,
        seed: c.seed, pathSeed: c.pathSeed, setup: digest(c.setup), path: digest(c.history),
        forward: c.forward, replay: c.replay, outcomes: outcomeCoverage(c.history) });
      for (const o of c.history) {
        const p = o.completion?.phase ?? o.phase;
        phases.set(p, (phases.get(p) ?? 0) + 1);
      }
    } catch (error) { unreadable.push({ file, error: String(error) }); }
  }
  const scripts = [...new Set(rows.map(r => r.script))].map(script => {
    const selected = rows.filter(r => r.script === script);
    return { script, paths: selected.map(r => r.id), setups: new Set(selected.map(r => r.setup)).size,
      distinctHistories: new Set(selected.map(r => r.path)).size,
      distinctPathSeeds: new Set(selected.map(r => r.pathSeed)).size };
  });
  const dimensions = [...new Set(rows.map(r => r.module + (r.anniversary ? '+' : '')))];
  const byModule = dimensions.map(module => {
    const selected = rows.filter(r => r.module + (r.anniversary ? '+' : '') === module);
    return { module, paths: selected.length, escapes: selected.filter(r => r.outcomes.escapedLoop).length,
      failedPaths: selected.filter(r => r.outcomes.failureLoops.length).length,
      failedLoops: selected.reduce((n, r) => n + r.outcomes.failureLoops.length, 0),
      finalGuessPaths: selected.filter(r => r.outcomes.finalGuess).length };
  });
  const result = { at: new Date().toISOString(), campaign: resolve(folder), paths: rows.length,
    scripts: scripts.length, distinctSetups: new Set(rows.map(r => r.setup)).size,
    distinctHistories: new Set(rows.map(r => r.path)).size,
    escapedPaths: rows.filter(r => r.outcomes.escapedLoop).length,
    failurePaths: rows.filter(r => r.outcomes.failureLoops.length).length,
    failedLoops: rows.reduce((n, r) => n + r.outcomes.failureLoops.length, 0),
    finalGuessPaths: rows.filter(r => r.outcomes.finalGuess).length,
    incompleteForward: rows.filter(r => r.forward !== 'complete' || r.replay !== 'replayed').map(r => r.id),
    scriptsWithThreeDistinctPaths: scripts.filter(s => s.setups === 1 && s.distinctHistories >= 3 && s.distinctPathSeeds >= 3).length,
    scriptDetails: scripts, byModule, phases: Object.fromEntries(phases), unreadable, rows,
    caveat: 'Counts inspect generated public records, not solver completion. Replay labels are generator results. Escape requires a protagonist victory immediately after loop-end with no failure in that loop; final guesses are separate. Active scripts may have fewer than three completed paths.' };
  save(output + '.json', result);
  writeFileSync(output + '.html', `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>交叉检验路径覆盖</title><style>body{font:16px/1.6 system-ui;margin:32px;color:#182638}table{border-collapse:collapse}th,td{border:1px solid #bcc8d7;padding:8px}pre{white-space:pre-wrap}</style><h1>随机剧本路径覆盖</h1><p>更新时间 ${escape(result.at)}。生成记录 ${rows.length} 条，独立剧本 ${result.distinctSetups} 个，独立历史 ${result.distinctHistories} 条；同一剧本已具备三条不同路径 ${result.scriptsWithThreeDistinctPaths} 个。</p><p>逃脱轮回 ${result.escapedPaths} 条；含轮回失败 ${result.failurePaths} 条（${result.failedLoops} 个轮回）；最终猜测 ${result.finalGuessPaths} 条。最终猜测获胜不计为逃脱轮回。活动中的剧本可能尚未完成三条路径。本页统计生成并回放的记录，不能作为求解器求解完成数量。</p><table><tr><th>模组</th><th>路径</th><th>逃脱</th><th>有失败路径</th><th>失败轮回</th><th>最终猜测</th></tr>${byModule.map(r => `<tr><td>${escape(r.module)}</td><td>${r.paths}</td><td>${r.escapes}</td><td>${r.failedPaths}</td><td>${r.failedLoops}</td><td>${r.finalGuessPaths}</td></tr>`).join('')}</table><p>读取异常 ${unreadable.length} 条；正向生成/回放未完整 ${result.incompleteForward.length} 条。每条路径的种子、哈希、失败时点和剧本归属见相邻 JSON。</p></html>`);
  console.log(JSON.stringify({ ...result, rows: undefined, scriptDetails: undefined }));
}

const sourceLoader = (source: string) => (file: string) => import(pathToFileURL(resolve(source, file)).href);
async function proof(source: string, file: string, output: string, end?: number, work = 0, mode = 'digest', algorithm = 'canonical') {
  if (!['canonical', 'merkle'].includes(algorithm)) throw Error('Unknown hash algorithm');
  const hashAlgorithm = algorithm === 'merkle' ? 'content-tree-sha256-v1' : 'canonical-json-sha256-v1';
  const hashParts = algorithm === 'merkle' ? treeHasher() : fingerprintParts;
  const event = (x: unknown) => { if (mode === 'timeline') process.stdout.write(JSON.stringify(x) + '\n'); };
  event({ type: 'stage', name: 'imports', through: 0 });
  const load = sourceLoader(source);
  const { compileOfficial } = await load('packages/content/src/official/compile.ts');
  const { Solver4 } = await load('packages/engine/src/solver4/index.ts');
  const { completeObservationGroups } = await load('packages/contracts/src/game.ts');
  const c = JSON.parse(readFileSync(file, 'utf8')) as CampaignCase;
  end ??= c.history.length;
  if (!Number.isSafeInteger(end) || end < 0 || end > c.history.length || !Number.isSafeInteger(work) || work < 0)
    throw Error('Invalid through/native work');
  event({ type: 'stage', name: 'construct', through: 0 });
  const solver = new Solver4(compileOfficial(c.setup.module, c.setup.anniversary), c.opening, 'protagonists', { nativeWorkLimit: 0 });
  function parts() {
    const view = solver.snapshot();
    return { candidates: view.candidates, relations: view.relations, conclusions: view.conclusions,
      supports: view.supports, coverage: view.coverage, assumptions: view.assumptions,
      inferences: solver.inferenceRules(), sourceTrace: solver.sourceTrace(), sourceRules: solver.sourceRules() };
  }
  function fingerprint(through: number, data = parts()) {
    event({ type: 'stage', name: 'fingerprint', through });
    return { through, ...hashParts(data) };
  }
  const checkpoints: ReturnType<typeof fingerprint>[] = [];
  if (mode === 'timeline') checkpoints.push(fingerprint(0));
  let through = 0;
  for (const group of completeObservationGroups(c.history, true) as Observation[][]) {
    if (through + group.length > end) break;
    event({ type: 'stage', name: 'append', through: through + group.length });
    solver.append(group); through += group.length;
    if (work) solver.refine(work);
    if (mode === 'timeline') {
      checkpoints.push(fingerprint(through));
      // Persist every finished fingerprint so a diagnostic timeout does not erase the prefix.
      save(output, { source: resolve(source), case: c.id, caseSha256: digest(c), through, work,
        inputMode: 'complete-groups-incremental', hashAlgorithm, status: 'running', checkpoints });
    }
  }
  if (through !== end) throw Error('through splits an announcement group');
  const view = solver.snapshot();
  const data = parts();
  if (mode === 'inspect') {
    mkdirSync(dirname(output), { recursive: true });
    const fd = openSync(output + '.tmp', 'w');
    try { canonicalTokens({ source: resolve(source), case: c.id, caseSha256: digest(c), through, work, parts: data }, text => { writeSync(fd, text); }); }
    finally { closeSync(fd); }
    renameSync(output + '.tmp', output);
    console.log(JSON.stringify({ inspected: output, through }));
    return;
  }
  const result = { source: resolve(source), case: c.id, caseSha256: digest(c), work,
    inputMode: 'complete-groups-incremental', hashAlgorithm, status: view.status,
    ...fingerprint(through, data), ...(mode === 'timeline' ? { checkpoints } : {}),
    counts: { conclusions: view.conclusions.length, supports: view.supports.length,
      relations: view.relations.length, sourceTrace: data.sourceTrace.length, inferences: data.inferences.length },
    note: 'No truth query was run before these hashes. All proof/source fields included; stats and wall clock excluded. Differences require inspection, not automatic acceptance of either revision.' };
  save(output, result);
  if (mode === 'timeline') event({ type: 'done', through, checkpoints: checkpoints.length, sha256: result.sha256 });
  else console.log(JSON.stringify(result));
}

export function compareFingerprints(before: any, after: any) {
  if (!before.components || !after.components || !before.sha256 || !after.sha256)
    throw Error('Proof fingerprint is incomplete; compare its completed prefix after rerunning that prefix');
  if (before.caseSha256 !== after.caseSha256 || before.through !== after.through || before.work !== after.work || before.inputMode !== after.inputMode)
    throw Error('Proof fingerprints have different input/prefix/work schedules');
  if ((before.hashAlgorithm ?? 'canonical-json-sha256-v1') !== (after.hashAlgorithm ?? 'canonical-json-sha256-v1'))
    throw Error('Proof fingerprints have different hash algorithms');
  const changed = [...new Set([...Object.keys(before.components), ...Object.keys(after.components)])]
    .filter(k => before.components[k] !== after.components[k]);
  const beforeCheckpoints = before.checkpoints ?? [], afterCheckpoints = after.checkpoints ?? [];
  if (digest(beforeCheckpoints.map((c: { through: number }) => c.through)) !== digest(afterCheckpoints.map((c: { through: number }) => c.through)))
    throw Error('Timeline checkpoints differ or one timeline is unfinished');
  const first = beforeCheckpoints.find((c: { through: number; sha256: string }) =>
    c.sha256 !== afterCheckpoints.find((p: { through: number }) => p.through === c.through)?.sha256);
  return { input: before.caseSha256, through: before.through, hashAlgorithm: before.hashAlgorithm ?? 'canonical-json-sha256-v1', identical: before.sha256 === after.sha256 && !first,
    changed, firstDifferentThrough: first?.through,
    firstDifferentComponents: first ? Object.keys(first.components).filter(k => first.components[k] !==
      afterCheckpoints.find((p: { through: number }) => p.through === first.through).components[k]) : [] };
}

async function paired(before: string, after: string, file: string, output: string, budget: number, algorithm = 'merkle') {
  if (!Number.isFinite(budget) || budget <= 0) throw Error('Invalid hard timeout');
  const runs: { version: string; status: string; durationMs: number; error?: string; stage?: unknown }[] = [];
  const end = (JSON.parse(readFileSync(file, 'utf8')) as CampaignCase).history.length;
  for (const [version, source] of [['before', before], ['after', after]]) {
    const result = await runProcess(['--import', 'tsx', fileURLToPath(import.meta.url), 'timeline', resolve(source!), resolve(file), resolve(output, version + '.json'), String(end), '0', algorithm],
      '4', 'independent-proof-timeline', { perStageMs: Math.min(120000, budget), perPathMs: budget }, Date.now() + budget + 5000);
    runs.push({ version: version!, status: result.status, durationMs: result.durationMs, error: result.error, stage: result.stage });
    save(resolve(output, 'runs.json'), runs);
    if (result.status !== 'complete') { console.log(JSON.stringify({ completed: false, runs })); process.exitCode = 1; return; }
  }
  const result = compareFingerprints(JSON.parse(readFileSync(resolve(output, 'before.json'), 'utf8')),
    JSON.parse(readFileSync(resolve(output, 'after.json'), 'utf8')));
  save(resolve(output, 'comparison.json'), result);
  console.log(JSON.stringify({ ...result, runs }));
  if (!result.identical) process.exitCode = 2;
}

async function jointWorker(source: string, file: string, which: string) {
  const emit = (x: unknown) => process.stdout.write(JSON.stringify(x) + '\n');
  const load = sourceLoader(source);
  emit({ type: 'stage', name: 'imports', through: 0 });
  const { compileOfficial } = await load('packages/content/src/official/compile.ts');
  const { completeObservationGroups } = await load('packages/contracts/src/game.ts');
  const c = JSON.parse(readFileSync(file, 'utf8')) as CampaignCase;
  const pack = compileOfficial(c.setup.module, c.setup.anniversary);
  emit({ type: 'stage', name: 'construct', through: 0 });
  const solver = which === '1'
    ? new (await load('packages/engine/src/runtime/knowledge-live.ts')).LiveKnowledge(pack, c.opening, 4000)
    : new (await load('packages/engine/src/solver4/index.ts')).Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 });
  const truth = trueLiterals(c.setup), started = performance.now();
  if (which === '4' && c.setup.module === 'MZ') {
    const { lifecycle } = await load('packages/engine/src/runtime/shared-lifecycle.ts');
    for (const incident of c.setup.incidents)
      truth.push({ key: 'forged:' + incident.day, value: String(incident.name === lifecycle.incident.disguised) });
  }
  let through = 0;
  function check() {
    emit({ type: 'stage', name: 'joint-validation', through });
    const joint = which === '1' ? solver.queryConfiguration(c.setup, false) : solver.compatible(truth);
    const last = c.history[through - 1];
    const checkpoint: Checkpoint = { through, phase: last?.completion?.phase ?? last?.phase ?? c.opening.phase,
      loop: last?.loop ?? 1, day: last?.day ?? 1, elapsedMs: performance.now() - started,
      status: joint, complete: false, candidates: {}, verified: {},
      truthExcluded: joint === 'excluded' ? ['actual-joint-configuration'] : [], reasons: [],
      stats: { observation: last, actualJoint: truth, nativeWorkLimit: 0 }, refined: false };
    emit({ type: 'checkpoint', checkpoint });
    return joint === 'excluded';
  }
  if (!check()) for (const group of completeObservationGroups(c.history, true) as Observation[][]) {
    const end = through + group.length;
    emit({ type: 'stage', name: 'append-local', through: end });
    if (which === '1') solver.append(group, through, end); else solver.append(group);
    through = end;
    if (check()) break;
  }
  emit({ type: 'done' });
}

async function joints(source: string, file: string, output: string, which = 'both', stage = 15000, path = 120000) {
  if (!['1', '4', 'both'].includes(which) || !Number.isFinite(stage) || stage <= 0 || !Number.isFinite(path) || path <= 0)
    throw Error('Invalid solver or budgets');
  const c = JSON.parse(readFileSync(file, 'utf8')) as CampaignCase;
  const runs = [];
  for (const solver of which === 'both' ? ['1', '4'] : [which]) {
    const result = await runProcess(['--import', 'tsx', fileURLToPath(import.meta.url), 'worker-joints', resolve(source), resolve(file), solver],
      solver, 'independent-complete-group-joint-diagnostic', { perStageMs: stage, perPathMs: path }, Date.now() + path + 5000);
    const first = result.checkpoints.find(p => p.truthExcluded.length);
    runs.push({ solver, status: result.status, error: result.error, stoppedAt: result.stage,
      firstJointRejection: first?.through, firstWindow: first ? { loop: first.loop, day: first.day, phase: first.phase } : undefined,
      verifiedThrough: result.checkpoints.at(-1)?.through ?? 0,
      completeHistoryChecked: result.checkpoints.at(-1)?.through === c.history.length,
      checkpoints: result.checkpoints });
    save(output, { source: resolve(source), case: c.id, caseSha256: digest(c), runs,
      note: 'Each complete announcement group is probed in a diagnostic-only session; work=0, truth is not a solver hypothesis. Solver1 queries full setup; solver4 checks its represented joint literals (identities, plots, culprits, and MZ forged flags), not unrepresented secret parameters. Solver1 unknown and solver4 not-ruled-out are not existence proofs. A timeout leaves later prefixes unverified. Native refinement must be diagnosed separately with its exact work schedule.' });
  }
  console.log(JSON.stringify(runs.map(({ checkpoints, ...r }) => r)));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'coverage') coverage(resolve(args[0]!), resolve(args[1]!));
  else if (['digest', 'timeline', 'inspect'].includes(command!)) await proof(args[0]!, args[1]!, args[2]!, args[3] === undefined ? undefined : Number(args[3]), Number(args[4] ?? 0), command, args[5]);
  else if (command === 'joints') await joints(args[0]!, args[1]!, args[2]!, args[3], Number(args[4] ?? 15000), Number(args[5] ?? 120000));
  else if (command === 'worker-joints') await jointWorker(args[0]!, args[1]!, args[2]!);
  else if (command === 'paired') await paired(args[0]!, args[1]!, args[2]!, args[3]!, Number(args[4] ?? 600000), args[5]);
  else if (command === 'compare') {
    const before = JSON.parse(readFileSync(args[0]!, 'utf8')), after = JSON.parse(readFileSync(args[1]!, 'utf8'));
    const result = { ...compareFingerprints(before, after),
      before: resolve(args[0]!), after: resolve(args[1]!) };
    save(args[2]!, result); console.log(JSON.stringify(result));
    if (!result.identical) process.exitCode = 2;
  } else throw Error('Use coverage, digest, joints, or compare (see file header)');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  if (process.argv[2] === 'worker-joints') process.stdout.write(JSON.stringify({ type: 'error', error: String((error as Error).stack ?? error) }) + '\n');
  else console.error(error);
  process.exitCode = 1;
});
