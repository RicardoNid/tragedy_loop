/** Summarize preserved bounded diagnostics without rerunning a solver. */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const root = resolve(process.argv[2]);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const escape = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function cpuSummary(profile) {
  const nodes = new Map(profile.nodes.map(n => [n.id, n])), parents = new Map();
  for (const n of profile.nodes) for (const child of n.children ?? []) parents.set(child, n.id);
  const self = new Map(), inclusive = new Map(); let totalUs = 0;
  const key = id => { const f = nodes.get(id).callFrame; return JSON.stringify([f.functionName, f.url]); };
  for (let i = 0; i < profile.samples.length; i++) {
    let id = profile.samples[i]; const us = profile.timeDeltas[i] ?? 0; totalUs += us;
    const own = key(id); self.set(own, (self.get(own) ?? 0) + us);
    const seen = new Set();
    while (id !== undefined) { const k = key(id); if (!seen.has(k)) { inclusive.set(k, (inclusive.get(k) ?? 0) + us); seen.add(k); } id = parents.get(id); }
  }
  const ranked = map => [...map].sort((a, b) => b[1] - a[1]).slice(0, 35).map(([key, us]) => {
    const [name, file] = JSON.parse(key); return { name, file, ms: us / 1000, percent: us / totalUs * 100 };
  });
  return { sampledMs: totalUs / 1000, sampleCount: profile.samples.length, self: ranked(self), inclusive: ranked(inclusive),
    note: 'Function/file grouping merges recursive samples once per stack. Inclusive rows overlap. V8/tsx attribution is diagnostic, not a minified production benchmark.' };
}
const runs = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && existsSync(join(root, d.name, 'summary.json'))).map(d => {
  const path = join(root, d.name), summary = read(join(path, 'summary.json')), plan = read(join(path, 'plan.json'));
  const methods = existsSync(join(path, 'methods.json')) ? read(join(path, 'methods.json')) : undefined;
  const cpu = existsSync(join(path, 'cpu-profile.json')) ? cpuSummary(read(join(path, 'cpu-profile.json'))) : undefined;
  if (cpu) writeFileSync(join(path, 'cpu-summary.json'), JSON.stringify(cpu, null, 2));
  const progress = readFileSync(join(path, 'progress.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const domains = {};
  for (const when of ['before', 'after']) {
    if (!existsSync(join(path, 'domains-' + when + '.json'))) continue;
    const profiles = read(join(path, 'domains-' + when + '.json'));
    domains[when] = { profiles: profiles.length, values: profiles.reduce((n, p) => n + p.domainValues, 0), constraints: profiles.reduce((n, p) => n + p.constraints, 0) };
  }
  return { directory: d.name, case: summary.case, solver: summary.config.solver ?? '4', mode: summary.config.mode,
    from: summary.from, through: summary.through, status: summary.status, error: summary.error,
    originalTarget: summary.originalTarget, forward: plan.forward, originalOne: plan.originalOne, originalFour: plan.originalFour,
    target: summary.measurements.find(m => m.name === 'append-local' && m.through === summary.through),
    evidenceMs: summary.measurements.filter(m => m.name === 'evidence-digest').reduce((n, m) => n + m.ms, 0),
    snapshotMs: summary.measurements.filter(m => m.name === 'snapshot').reduce((n, m) => n + m.ms, 0),
    methods, cpu, domains, joint: summary.joint, checkpoints: summary.checkpoints,
    observationTimes: progress.filter(p => p.type === 'observation-finished'),
    lastProgress: progress.at(-1), durationMs: summary.durationMs };
});
const comparisons = [];
for (const cpu of runs.filter(r => r.solver === '4' && r.mode === 'cpu')) {
  const method = runs.find(r => r.solver === '4' && r.mode === 'methods' && r.case === cpu.case && r.through === cpu.through);
  if (!method) continue;
  const points = method.checkpoints.filter(p => p.stats.digests).map(p => ({ through: p.through,
    exact: JSON.stringify(p.stats.digests) === JSON.stringify(cpu.checkpoints.find(q => q.through === p.through)?.stats.digests) }));
  comparisons.push({ before: method.directory, after: cpu.directory, points, exact: points.every(p => p.exact) });
  assert.ok(points.every(p => p.exact), 'Instrumentation changed full evidence');
}
const findings = existsSync(join(root, 'findings.json')) ? read(join(root, 'findings.json')) : [];
writeFileSync(join(root, 'summary.json'), JSON.stringify({ createdAt: new Date().toISOString(), findings, comparisons, runs }, null, 2));
const ms = n => n === undefined ? '未完成' : (n / 1000).toFixed(3) + ' s';
const table = (headers, rows) => `<table><thead><tr>${headers.map(x => '<th>' + escape(x) + '</th>').join('')}</tr></thead><tbody>${rows.map(row => '<tr>' + row.map(x => '<td>' + escape(x) + '</td>').join('') + '</tr>').join('')}</tbody></table>`;
const report = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>非登场慢点只读诊断</title><style>body{font:16px/1.55 system-ui;margin:32px auto;max-width:1180px;padding:0 20px;color:#203047}h1,h2{color:#123b59}table{border-collapse:collapse;width:100%;margin:14px 0;font-size:14px}td,th{border:1px solid #c8d5e0;padding:7px;text-align:left;vertical-align:top}th{background:#e9f1f8}details{margin:18px 0;padding:12px;background:#f6f8fa}a{color:#005b9c}code{overflow-wrap:anywhere}.note{background:#fff3d9;padding:14px}li{margin:8px 0}</style><h1>非登场慢点只读诊断</h1><p>冻结 v5，原保存输入与原批次；本次未修改求解器、规则或 facts。未启动长测、GUI 或生产重基准。</p><p class="note">这是 core 诊断，不是页面延迟。未完成原窗口仍标记为未完成；放宽硬限后得到的新结果另列。nativeWorkLimit=0 仅禁止原生历史续算，局部来源推理和约束传播仍会执行。方法包裹及 CPU 采样有开销，不能据此声明版本提速百分比。</p><h2>确认结果</h2><ul>${findings.map(f => '<li><b>' + escape(f.title) + '</b> ' + escape(f.detail) + '</li>').join('')}</ul><h2>本次测量</h2>${table(['路径 / 求解器','方式','原窗口','原目标','追加','全进程','状态'], runs.map(r => [r.case + ' / ' + r.solver,r.mode,`(${r.from},${r.through}]`,r.originalTarget,ms(r.target?.ms),ms(r.durationMs),r.status]))}<p>全进程包含前缀、加载、snapshot、摘要和最终联合查询；不能当作目标求解耗时。各路径阶段上限 180 秒、总路径 300 秒。完整摘要与其计时单列。</p><h2>摘要一致性</h2>${table(['方法轮','CPU轮','检查点','完整摘要'], comparisons.map(c => [c.before,c.after,c.points.map(p => p.through).join(', '),c.exact?'候选 / 联合关系 / 完整依据 / coverage 全部一致':'不同']))}${runs.map(r => `<details><summary>${escape(r.directory)} — ${ms(r.target?.ms)}</summary><p><a href="${encodeURI(r.directory)}/plan.json">输入、原批次和命令返回映射</a> · <a href="${encodeURI(r.directory)}/summary.json">完整测量摘要</a> · <a href="${encodeURI(r.directory)}/run-config.json">命令参数及工具指纹</a> · <a href="${encodeURI(r.directory)}/progress.jsonl">逐步 / 超时现场</a></p><p>摘要 ${ms(r.evidenceMs)}；所有 snapshot ${ms(r.snapshotMs)}。最终联合：${escape(r.joint?.result ?? '未达到')}。原命令返回边界：${r.forward.exactCommandReturn?'是':'否；仅原压力批次'}。已完成检查点均保留真实单格候选：${r.checkpoints.every(p=>!p.truthExcluded?.length)?'是':'否'}。partial 不表示已证明全部候选可行。</p>${r.methods?table(['方法','次数','含子调用','排他'],r.methods.methods.slice(0,16).map(m=>[m.name,m.calls,ms(m.inclusiveMs),ms(m.exclusiveMs)])):''}${r.methods?table(['约束程序','次数','含子调用'],Object.entries(r.methods.executed).map(([k,v])=>[k,v.calls,ms(v.ms)])):''}${r.cpu?table(['CPU函数自耗时','时间','比例'],r.cpu.self.slice(0,12).map(c=>[c.name||'(anonymous)',ms(c.ms),c.percent.toFixed(2)+'%'])):''}${r.observationTimes.length?table(['公告','阶段','consumeStep'],r.observationTimes.map(o=>[o.observations.map(x=>x.sequence).join(','),o.observations.map(x=>x.phase).join(','),ms(o.ms)])):''}<p>方法包含时间可重复计算嵌套和递归，禁止相加。Constraint.execute 包含程序执行和推理日志；CPU 自耗时用于进一步区分。</p></details>`).join('')}<p><a href="summary.json">机器可读汇总</a>；本页所有图表和样式均内嵌，可双击浏览；原始证据文件链接需要同目录保留。</p></html>`;
writeFileSync(join(root, 'report.html'), report);
console.log(JSON.stringify({ root, runs: runs.length, comparisons: comparisons.length, exact: comparisons.every(c => c.exact) }));
