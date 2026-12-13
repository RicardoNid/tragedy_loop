/** Read-only timing of actual Solver4 constructors. Prototype wrappers exist
 * only in isolated diagnostic processes and are restored before output checks. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { GameSetup, PlayerView } from '../../packages/contracts/src/game.js';

type Clock = Record<string, { ms: number; calls: number }>;
type Sample = { total: number; stages: Clock; details: Clock };
type Result = {
  id: string; importMs: number; officialCompileMs: number; characters: number; incidents: number;
  branches: number; activeBranches: number; factors: number; executions: number; conclusions: number; supports: number;
  first: Sample; samples: Sample[]; uninstrumented: number[]; sameResult: boolean;
  setupParts: Record<string, number[]>;
};
const repeats = 21;
const ids = ['FS', 'FS+', 'BTX', 'BTX+', 'FS-large', 'BTX-large'];
const root = fileURLToPath(new URL('../../', import.meta.url));
const outputIndex = process.argv.indexOf('--output');
const directory = resolve(root, outputIndex >= 0 ? process.argv[outputIndex + 1]!
  : 'products/engine/solver4-initialization-profile-20261205');
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const timed = <T>(fn: () => T) => { const start = performance.now(); const value = fn(); return { value, ms: performance.now() - start }; };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function worker(id: string): Promise<Result> {
  const importStart = performance.now();
  const { Solver4 } = await import('../../packages/engine/src/solver4/session.js');
  const { compileOfficial } = await import('../../packages/content/src/official/compile.js');
  const { ConstraintStore } = await import('../../packages/engine/src/runtime/knowledge-constraints.js');
  const { ConclusionStore } = await import('../../packages/engine/src/solver4/proof-store.js');
  const { DeductionRuntime } = await import('../../packages/engine/src/solver4/runtime.js');
  const { compileSetup } = await import('../../packages/engine/src/solver4/compiler.js');
  const { loadModuleSetup } = await import('../../packages/engine/src/solver4/setup-assets.js');
  const { immutableData } = await import('../../packages/engine/src/runtime/immutable-data.js');
  const importMs = performance.now() - importStart;
  const module = id.startsWith('BTX') ? 'BTX' : 'FS', anniversary = id.includes('+');
  const compiled = timed(() => compileOfficial(module, anniversary)), pack = compiled.value;
  let opening: PlayerView;
  if (id.includes('large')) {
    const { setupCases } = await import('./solver4-setup-cases.js');
    opening = setupCases().find(c => c.view.module === module && !c.view.anniversary && c.view.characters.length === 10)!.view;
  } else {
    const fixture = JSON.parse(readFileSync(new URL(`../../apps/server/src/fixtures/${module.toLowerCase()}-01g.json`, import.meta.url), 'utf8')) as { setup: GameSetup };
    fixture.setup.anniversary = anniversary;
    if (anniversary) fixture.setup.anniversaryFragment = fixture.setup.characters.find(c => c.identity === '平民')!.id;
    const { initializeDiscussion } = await import('../../packages/engine/src/runtime/engine.js');
    const { initialPlacementView } = await import('../../packages/engine/src/runtime/ports.js');
    const initialized = initializeDiscussion(pack, fixture.setup);
    assert.ok(initialized.state, JSON.stringify(initialized.diagnostics));
    opening = initialPlacementView(initialized.state);
  }
  opening.observations = [];
  assert.equal(opening.phase, 'discussion');
  let stages: Clock = {}, details: Clock = {};
  const stack: { started: number; children: number }[] = [];
  const restores: (() => void)[] = [];
  const add = (clock: Clock, key: string, ms: number) => {
    const entry = clock[key] ??= { ms: 0, calls: 0 }; entry.ms += ms; entry.calls++;
  };
  function wrap(prototype: object, name: string, label: string, stage = false) {
    const object = prototype as Record<string, (...args: any[]) => any>;
    const original = object[name]!;
    assert.equal(typeof original, 'function', name);
    object[name] = function(this: unknown, ...args: any[]) {
      const frame = { started: performance.now(), children: 0 };
      if (stage) stack.push(frame);
      try { return Reflect.apply(original, this, args); }
      finally {
        const ms = performance.now() - frame.started;
        if (stage) {
          stack.pop();
          if (stack.length) stack.at(-1)!.children += ms;
          add(stages, label, ms - frame.children);
        } else add(details, label, ms);
      }
    };
    restores.push(() => { object[name] = original; });
  }
  wrap(Solver4.prototype, 'configure', 'rules', true);
  wrap(Solver4.prototype, 'reset', 'binding', true);
  wrap(Solver4.prototype, 'selectRuntime', 'runtime', true);
  wrap(Solver4.prototype, 'publish', 'publish', true);
  if ('initializeBaseline' in Solver4.prototype) wrap(Solver4.prototype, 'initializeBaseline', 'baseline', true);
  wrap(Solver4.prototype, 'consume', 'consume', true);
  wrap(Solver4.prototype, 'remember', 'remember');
  wrap(Solver4.prototype, 'validate', 'validate');
  for (const name of ['branches', 'deductions', 'sourceReferences']) wrap(DeductionRuntime.prototype, name, name);
  for (const name of ['define', 'support', 'ground', 'setMany']) wrap(ConclusionStore.prototype, name, `graph.${name}`);
  wrap(ConstraintStore.prototype, 'propagate', 'propagate');
  // Record constraint-kind time including its evidence input/output journal.
  const proto = ConstraintStore.prototype as unknown as Record<string, (...args: any[]) => any>;
  const execute = proto.execute!;
  proto.execute = function(this: InstanceType<typeof ConstraintStore>, index: number) {
    const start = performance.now();
    try { return Reflect.apply(execute, this, [index]); }
    finally { add(details, `constraint.${this.constraints[index]!.program?.kind ?? 'native'}`, performance.now() - start); }
  };
  restores.push(() => { proto.execute = execute; });
  const construct = () => new Solver4(pack, opening, 'protagonists', { nativeWorkLimit: 0 });
  const measure = () => {
    stages = {}; details = {};
    const run = timed(construct);
    add(stages, 'preparation', run.ms - Object.values(stages).reduce((sum, v) => sum + v.ms, 0));
    return { solver: run.value, sample: { total: run.ms, stages, details } };
  };
  const first = measure();
  const resultDigest = (s: InstanceType<typeof Solver4>) => digest([s.snapshot(), s.inferenceRules(), s.sourceTrace()]);
  const expected = resultDigest(first.solver);
  const runtime = (first.solver as unknown as { current: InstanceType<typeof DeductionRuntime> }).current;
  const snapshot = first.solver.snapshot();
  const counts = { branches: runtime.profiles.length, activeBranches: runtime.profiles.filter(p => p.active).length,
    factors: runtime.profiles.reduce((n, p) => n + p.store.constraints.length, 0), executions: runtime.executions.length,
    conclusions: snapshot.conclusions.length, supports: snapshot.supports.length };
  for (let i = 0; i < 4; i++) measure();
  const samples: Sample[] = [];
  for (let i = 0; i < repeats; i++) samples.push(measure().sample);
  for (const sample of [first.sample, ...samples]) assert.ok(Math.abs(sample.total -
    Object.values(sample.stages).reduce((sum, entry) => sum + entry.ms, 0)) < 0.001,
    'Exclusive stage timings must sum to exactly one constructor');
  for (const restore of restores.reverse()) restore();
  assert.equal(resultDigest(construct()), expected, 'Timing wrappers must preserve candidates, joint relations and proof data');
  const uninstrumented: number[] = [];
  for (let i = 0; i < repeats; i++) uninstrumented.push(timed(construct).ms);
  // Independent decomposition of the binding stage; these are not added to the
  // constructor table, and their combined medians need not equal that stage.
  const setupParts: Record<string, number[]> = { loadTemplate: [], compileSetup: [], freezeSetup: [] };
  for (let i = 0; i < repeats; i++) {
    setupParts.loadTemplate!.push(timed(() => loadModuleSetup(pack)).ms);
    const setup = timed(() => compileSetup(pack, opening));
    setupParts.compileSetup!.push(setup.ms);
    setupParts.freezeSetup!.push(timed(() => immutableData(setup.value)).ms);
  }
  return { id, importMs, officialCompileMs: compiled.ms, characters: opening.roster?.length ?? opening.characters.length,
    incidents: opening.incidents.length, ...counts, first: first.sample, samples, uninstrumented, sameResult: true, setupParts };
}

if (process.argv[2] === '--worker') {
  console.log(JSON.stringify(await worker(process.argv[3]!)));
} else {
  mkdirSync(directory, { recursive: true });
  const results: Result[] = [];
  for (const id of ids) {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', fileURLToPath(import.meta.url), '--worker', id],
      { cwd: root, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
    const result = JSON.parse(stdout) as Result;
    results.push(result);
    console.log(JSON.stringify({ id, firstMs: result.first.total, medianMs: median(result.samples.map(s => s.total)),
      stageMedians: Object.fromEntries(Object.keys(result.first.stages).map(k => [k, median(result.samples.map(s => s.stages[k]?.ms ?? 0))])) }));
  }
  const files = ['packages/engine/src/solver4/session.ts', 'packages/engine/src/solver4/compiler.ts',
    'packages/engine/src/solver4/runtime.ts', 'packages/engine/src/solver4/proof-store.ts',
    'packages/engine/src/solver4/setup-assets.ts', 'packages/engine/src/runtime/knowledge-domain.ts',
    'packages/engine/src/runtime/module-setup.ts', 'packages/content/src/generated/module-setup.json'];
  writeFileSync(resolve(directory, 'measurements.json'), JSON.stringify({ node: process.version, cpu: cpus()[0]?.model,
    repeats, files: Object.fromEntries(files.map(f => [f, createHash('sha256').update(readFileSync(resolve(root, f))).digest('hex')])), results }, null, 2));
  const names: Record<string, string> = { rules: '规则来源与依赖计划', binding: '开局绑定、冻结与公共域', runtime: '约束存储、传播与因果环境', publish: '游戏证据的证明与候选登记', baseline: '开局基线与候选', consume: '空历史入口', preparation: '输入复制与构造准备' };
  const ms = (n: number) => n.toFixed(2);
  const body = results.map(r => {
    const representative = [...r.samples].sort((a, b) => a.total - b.total)[Math.floor(repeats / 2)]!;
    return `<h2>${r.id}：${r.characters} 角色，${r.incidents} 事件</h2><p>首次构造 ${ms(r.first.total)} ms；重复构造中位数 ${ms(representative.total)} ms；无计时包装中位数 ${ms(median(r.uninstrumented))} ms。${r.branches} 个分支，${r.activeBranches} 个有效分支，${r.executions} 条保留的逐次执行记录，${r.conclusions} 个结论，${r.supports} 条证明。</p><table><tr><th>阶段</th><th>首次 ms</th><th>中位总耗时样本 ms</th><th>占比</th></tr>${Object.entries(representative.stages).sort((a,b)=>b[1].ms-a[1].ms).map(([k,v])=>`<tr><td>${names[k]}</td><td>${ms(r.first.stages[k]?.ms ?? 0)}</td><td>${ms(v.ms)}</td><td>${(100*v.ms/representative.total).toFixed(1)}%</td></tr>`).join('')}</table><details><summary>子步骤（包含式计时，不能相加）</summary><table><tr><th>方法</th><th>中位耗时 ms</th><th>首次调用次数</th></tr>${Object.keys(r.first.details).map(k=>({k,ms:median(r.samples.map(s=>s.details[k]?.ms??0))})).sort((a,b)=>b.ms-a.ms).map(v=>`<tr><td>${v.k}</td><td>${ms(v.ms)}</td><td>${r.first.details[v.k]!.calls}</td></tr>`).join('')}</table><p>独立测量：模板读取 ${ms(median(r.setupParts.loadTemplate!))} ms；compileSetup ${ms(median(r.setupParts.compileSetup!))} ms；冻结 ${ms(median(r.setupParts.freezeSetup!))} ms。</p></details>`;
  }).join('');
  writeFileSync(resolve(directory, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>求解器4初始化耗时</title><style>body{font:16px/1.65 system-ui;max-width:1040px;margin:40px auto;padding:0 20px;color:#17263a}table{border-collapse:collapse;width:100%;margin:16px 0}th,td{padding:8px;border-bottom:1px solid #dde3ea;text-align:left}h2{margin-top:36px}summary{cursor:pointer}</style><h1>求解器4初始化分阶段耗时</h1><p>当前代码，Node ${process.version}，${cpus()[0]?.model}。每种输入使用独立进程；首次构造另记，预热 4 次后测量 ${repeats} 次。表内采用总耗时中位数对应的同一次样本，各阶段互不重叠、占比之和为100%。原始测量保存在 measurements.json。</p><p>范围为 new Solver4 的完整构造，不含引擎开局、首批历史消费、界面传输与渲染。模块导入与 compileOfficial 不计入构造表。Node 源码导入含 tsx 加载，不等同于离线 HTML 冷启动。所有案例均核对计时包装前后候选、联合关系及证明完全一致；计时工具不改写求解逻辑。</p>${body}</html>`);
}
