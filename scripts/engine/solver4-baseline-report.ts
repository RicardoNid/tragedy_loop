import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { Solver4, compileSetup, executeSetup } from '../../packages/engine/src/solver4/index.js';
import { serializeBranch } from '../../packages/engine/src/solver4/compiler.js';
import { canonical } from '../../packages/engine/src/runtime/model.js';
import { setupCases, setupEvidence } from './solver4-setup-cases.js';

const directory = resolve('products/engine/solver4-initial-baseline-20261205');
const mode = process.argv[2] ?? 'compare';
if (mode === 'report') { renderReport(); process.exit(0); }
assert.ok(['capture', 'compare'].includes(mode));
mkdirSync(directory, { recursive: true });
const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const unique = (values: unknown[]) => [...new Set(values.map(canonical))].sort();
const setups: { id: string; structure: string; joint: string }[] = [];
const snapshots: { id: string; candidates: string; relations: string; basis: string; queries: string;
  conclusions: number; setupFactors: number; retainedExecutions: number }[] = [];
const expected = mode === 'compare' ? JSON.parse(readFileSync(resolve(directory, 'baseline.json'), 'utf8')) as
  { setups: typeof setups; snapshots: typeof snapshots } : undefined;
for (const { id, view } of setupCases()) {
  const pack = compileOfficial(view.module, view.anniversary);
  if (view.incidents[0]) view.incidents[0].name = Object.values(pack.incidents).find(i => i.supported && i.crowdThreshold === undefined)!.name;
  if (view.incidents[1] && !pack.incidents[view.incidents[1].name]) view.incidents[1].name = view.incidents[0]!.name;
  const setup = compileSetup(pack, view);
  setups.push({ id, structure: digest(setup), joint: digest(executeSetup(setup).filter(p => p.active).map(serializeBranch)) });
  if (!['FS', 'BTX'].includes(view.module)) continue;
  const solver = new Solver4(pack, view, 'protagonists', { nativeWorkLimit: 0 });
  const record = (stage: string) => {
    const s = solver.snapshot();
    const factors = s.conclusions.filter(c => c.active && c.proposition.kind === 'factor');
    const supports = new Map(s.supports.map(p => [p.id, p]));
    const inferences = new Map(solver.inferenceRules().map(p => [p.id, p]));
    // Compare native programs, their actual inputs/outputs, records and external
    // premises, not incidental proof IDs or per-execution setup bookkeeping.
    const postFactors = factors.flatMap(c => c.supports.flatMap(id => {
      const p = supports.get(id)!;
      if (!p.valid || !p.binding.through) return [];
      return [{ proposition: c.proposition, binding: p.binding, rules: p.rules,
        external: p.dependencies.filter(d => d.kind !== 'conclusion' && d.kind !== 'coverage'),
        native: (p.inferences ?? []).map(id => inferences.get(id)!.rule) }];
    }));
    const basis = { setup: [...inferences.values()].filter(i => i.rule.kind === 'setup').map(i => i.rule),
      postFactors: unique(postFactors), records: solver.evidence(), assumptions: s.assumptions,
      coverage: s.coverage, sourceTrace: solver.sourceTrace() };
    snapshots.push({ id: `${id}/${stage}`, candidates: digest([s.status, s.candidates]),
      relations: digest(s.relations.at(-1)?.proposition), basis: digest(basis),
      queries: digest([
        solver.compatible([{ key: 'identity:c0', value: '传谣人' }, { key: 'identity:c1', value: '传谣人' }]),
        solver.compatible([{ key: 'identity:c0', value: '关键人物' }, { key: 'identity:c1', value: '杀手' }]),
      ]), conclusions: s.conclusions.filter(c => c.active).length,
      setupFactors: factors.filter(c => c.supports.some(id => supports.get(id)!.binding.through === 0)).length,
      retainedExecutions: (solver as unknown as { current: { executions: unknown[] } }).current.executions.length });
    // Compare structured evidence independently of the compact proof graph.
    if (mode === 'compare') {
      const prior = expected!.snapshots.find(r => r.id === `${id}/${stage}`)!;
      if (prior.basis !== snapshots.at(-1)!.basis) {
        writeFileSync(resolve(directory, 'basis-mismatch.json'), JSON.stringify({ id: `${id}/${stage}`, expectedHash: prior.basis, after: basis }, null, 2));
        throw Error(`Conclusion basis mismatch: ${id}/${stage}`);
      }
    }
  };
  record('opening');
  for (const o of setupEvidence()) { solver.append([o]); record(`record-${o.sequence}`); }
  solver.setHypotheses([{ key: 'identity:c0', value: '传谣人' }]); record('hypothesis');
  solver.setHypotheses([]); record('restore');
  solver.replaceRules(structuredClone(pack)); record('replace-rules');
  if (view.characters.length === 6) {
    const native = new Solver4(pack, view, 'protagonists', { nativeWorkLimit: 0 });
    native.append([{ sequence: 1, loop: 1, day: 1, phase: 'discussion', type: 'boundary', data: {} }]);
    native.refine(128);
    const v = native.snapshot();
    snapshots.push({ id: `${id}/native-prefix`, candidates: digest([v.status, v.candidates]),
      relations: digest(v.relations.at(-1)?.proposition), basis: digest([v.coverage, native.sourceTrace(), native.evidence()]),
      queries: digest(native.compatible([{ key: 'identity:c0', value: '传谣人' }])),
      conclusions: v.conclusions.filter(c => c.active).length, setupFactors: 0, retainedExecutions: 0 });
  }
}
const result = { setups, snapshots };
function previous() { return JSON.parse(readFileSync(resolve(directory, 'baseline.json'), 'utf8')) as typeof result; }
function logical(r: typeof snapshots[number]) { const { conclusions, setupFactors, retainedExecutions, ...value } = r; return value; }
if (mode === 'capture') {
  if (existsSync(resolve(directory, 'baseline.json'))) assert.deepEqual(result, previous());
  writeFileSync(resolve(directory, 'baseline.json'), JSON.stringify(result, null, 2));
} else {
  assert.deepEqual(setups, previous().setups);
  assert.deepEqual(snapshots.map(logical), previous().snapshots.map(logical));
  writeFileSync(resolve(directory, 'comparison.json'), JSON.stringify({ ...result, identicalLogicalResults: true }, null, 2));
}
console.log(`${mode}: ${setups.length} setup structures, ${snapshots.length} candidate/joint/basis checkpoints.`);

function renderReport() {
  const read = (name: string) => JSON.parse(readFileSync(resolve(directory, name), 'utf8'));
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
  type Measurement = { id: string; uninstrumented: number[]; conclusions: number; executions: number; factors: number };
  const before = read('timing-before.json'), after = read('timing-after/measurements.json');
  const comparison = read('comparison.json'), validation = read('validation.json');
  const rows = (after.results as Measurement[]).map(b => {
    const a = (before.results as Measurement[]).find(v => v.id === b.id)!;
    const x = median(a.uninstrumented), y = median(b.uninstrumented);
    return `<tr><td>${b.id}</td><td>${x.toFixed(2)}</td><td>${y.toFixed(2)}</td><td>${((1-y/x)*100).toFixed(1)}%</td><td>${a.conclusions} → ${b.conclusions}</td><td>${a.executions} → ${b.executions}</td><td>${a.factors} → ${b.factors}</td></tr>`;
  }).join('');
  writeFileSync(resolve(directory, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>求解器4开局基线验证</title>
<style>body{font:16px/1.7 system-ui;max-width:1100px;margin:40px auto;padding:0 20px;color:#17263a}table{border-collapse:collapse;width:100%;margin:20px 0}th,td{padding:8px;border-bottom:1px solid #dde3ea;text-align:left}h2{margin-top:32px}code{background:#f1f5f9;padding:2px 5px}a{color:#125ba0}</style>
<h1>求解器4：初始化只建立解空间和必要关系</h1><p>2026-12-05。本次将开局从完整证明登记流程中分离。初始化保存候选域、原生联合约束及其基线依赖；真实游戏记录进入后才创建因果环境、采集逐次执行证明。未改变规则或可行解定义。</p>
<h2>初始化现在执行什么</h2><ol><li>读取本地预编译模组制作模板，绑定本局名单、事件、天数和轮回参数。</li><li>建立每个合法规则组合的候选域和原生约束，完成制作约束的局部传播，保留身份配额、犯人限制和联合关系。</li><li>保存一份基线，关联公开开局、规则版本、名单、候选全集和当前假设。候选表由联合关系投影得到。</li></ol>
<p>开局不再生成每次传播的输入/输出快照、逐条证明节点、逐条来源引用；不创建因果环境、事件来源搜索或历史分支。完整规则说明依赖目录只在请求来源解释时生成；界面无来源记录时不会提前请求它。制作约束本身保留在联合关系里，不会因移除执行日志而丢失。</p>
<h2>构造耗时与存储</h2><p>同一机器 ${after.cpu}，Node ${after.node}。每案例独立进程，预热后 21 次重复构造。表中采用不带计时包装的中位数，单位 ms；不含模块导入、正向开局、首批实际历史、界面传输与渲染，因此不能当作整局或页面加载时间。源码版本指纹与原始样本均已保存。</p>
<table><tr><th>案例</th><th>修改前 ms</th><th>修改后 ms</th><th>减少</th><th>结论数</th><th>保留执行记录</th><th>原生约束数</th></tr>${rows}</table>
<p>减少的逐次开局记录不会在首条信息到来时补做。后续执行直接读取已保存的候选域和约束；首次真实证据才发生的因果环境初始化是延后工作。每局仍需绑定参数、进行必要的制作约束传播及候选投影，尚未实现规则组合空间的完全共享或按需实例化。</p>
<h2>求解结果和依据对照</h2><p>${comparison.setups.length} 组制作结构与联合约束、${comparison.snapshots.length} 个候选/联合关系/依据检查点全部一致。覆盖 8 模组、标准与周年、3/6/10 人名单的制作结构；FS/BTX 覆盖开局、规则公告、闭合回合结束窗口、假设加入/撤销、规则替换，以及原生历史的预算续算。</p>
<p>对照比较候选判断、联合候选、联合查询、制作规则声明、实际记录执行的程序与输入/输出、记录和外部依赖、覆盖状态与来源追溯。证明图形状有意改变：开局 step 和数百条 factor 执行节点合并为 baseline；节点编号和逐次开局轨迹不要求相同。实际记录的执行依据按结构对照一致。</p>
<p>规则依据：本地规则正文 <code>facts/sources/lunhui/tragedy_loop_game_rules(3)(1).md</code> 的剧本制作校验要求规则组合、身份数量及特殊制作限制。本次保留同一正向模型和可执行约束；新增回归重新执行原生制作结构核对基线，并验证单格候选不能代替身份配额的联合判断。没有修改规则资料。</p>
<h2>验证</h2><ul>${Object.entries(validation).map(([k,v]) => `<li>${k}：${String(v)}</li>`).join('')}</ul>
<p>复现命令：<code>pnpm exec tsx scripts/engine/solver4-baseline-report.ts compare</code>；耗时复测：<code>pnpm exec tsx scripts/engine/solver4-initialization-profile.ts --output products/engine/solver4-initial-baseline-20261205/timing-after</code>；汇总生成：<code>pnpm exec tsx scripts/engine/solver4-baseline-report.ts report</code>。</p>
<p><a href="comparison.json">结构对照结果</a> · <a href="baseline.json">修改前指纹</a> · <a href="timing-before.json">修改前耗时</a> · <a href="timing-after/index.html">修改后分阶段耗时</a> · <a href="validation.json">验证记录</a> · <a href="../../../tragedy-test-ui.html">双击运行的本地测试页</a></p></html>`);
}
