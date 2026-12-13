/** Supervised campaign heartbeat and HTML overview. Does not change solvers. */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { generateStageReport } from './solver14-stage-report.js';
import { coverage } from './solver14-reliability-audit.js';

const folder = resolve(process.argv[2]!);
const read = (name: string, fallback: any = null): any => existsSync(join(folder, name))
  ? JSON.parse(readFileSync(join(folder, name), 'utf8')) : fallback;
const save = (name: string, value: unknown) => {
  writeFileSync(join(folder, name + '.tmp'), JSON.stringify(value, null, 2));
  renameSync(join(folder, name + '.tmp'), join(folder, name));
};
const esc = (x: unknown) => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const time = (x: string) => new Date(x).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
let previous = read('speed-watch.json', { paths: 0 });
function pass() {
  const s = read('summary.json'), h = read('heartbeat.json');
  let alive = true;
  try { process.kill(s.pid, 0); } catch { alive = false; }
  const age = h ? Date.now() - Date.parse(h.at) : null;
  const rows = s.pathsSummary ?? [];
  const added = rows.slice(previous.paths ?? 0);
  const attention = s.status === 'running' && (!alive || age === null || age > 20000);
  const report = generateStageReport(folder);
  coverage(folder, join(folder, 'coverage'));
  const record = { at: new Date().toISOString(), status: s.status, elapsedHours: s.elapsedMs / 3600000,
    paths: s.paths, completed1: s.completed1, completed4: s.completed4, timeouts1: s.timeouts1, timeouts4: s.timeouts4,
    rejected: s.witnessRejections, generationFailures: s.generationFailures,
    alive, heartbeatAgeMs: age, needsAttention: attention, active: s.active, version: s.versions.at(-1)?.version,
    newIssues: added.filter((r: any) => r.truth1 !== undefined || r.truth4 !== undefined || r.witnessed ||
      ['error', 'timeout'].includes(r.one) || ['error', 'timeout'].includes(r.four)),
    stages: report };
  appendFileSync(join(folder, 'speed-watch-events.jsonl'), JSON.stringify(record) + '\n');
  save('speed-watch.json', record);
  const review = read('review.json', { findings: [], decisions: [], validation: [] });
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>求解器1与4持续性能优化</title><style>body{font:16px/1.7 system-ui;background:#f3f6fa;color:#182a3b;margin:28px}main{max-width:1200px;margin:auto}section{background:white;padding:22px;margin:20px 0;border-radius:8px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #d2dce6;padding:10px;text-align:left;vertical-align:top}a{color:#1760a0}code{overflow-wrap:anywhere}</style><main><h1>求解器1与4：持续交叉检验与速度优化</h1><section><b>${esc(s.status)} · 当前版本 ${esc(record.version)}</b><p>开始：${time(s.startedAt)}；计划完成：${time(s.plannedEndAt)}（北京时间）。已运行 ${record.elapsedHours.toFixed(3)} 小时；要求至少8小时。监控更新：${time(record.at)}。心跳${attention ? '异常，需要检查' : '正常'}。</p><p>已落盘 ${s.paths} 条路径；求解器1完成 ${s.completed1}、4完成 ${s.completed4}。超时 ${s.timeouts1}/${s.timeouts4}；真实剧本误排告警 ${s.witnessRejections}；生成失败 ${s.generationFailures}。当前工作：${esc(JSON.stringify(s.active))}。</p><p>已读取结果中，自然逃脱 ${report.escaped} 条，含轮回失败 ${report.loopFailurePaths} 条，两者可重叠。当前未完成剧本的其余路径会继续执行；最终报告需核对每个完整剧本的不同路径数。</p></section><section><h2>报告入口</h2><ul><li><a href="stage-performance.html">七阶段耗时、慢步骤、相对1号差距与超时</a></li><li><a href="coverage.html">随机剧本、多路径、逃脱和失败覆盖</a></li><li><a href="report.html">冻结版本逐路径交叉结果</a></li><li><a href="review.json">核查、修复、待裁决和验证记录</a></li></ul><p>四模组主测试：FS、BTX、MC、MZ标准及周年，每剧本三条独立路径，正向执行并重放后交叉检验。页面原生续算另用FS/BTX专项探针，不把局部追加耗时当成页面完整求解耗时。候选差异、未穷尽和超时均不能单独证明规则错误。</p><p>用户补充边界（2026-12-05）：转校生或神灵后续登场造成的重算问题统一保留复现输入、窗口、预算和影响，标为待后续修改，暂不继续专项优化。其余性能与可靠性异常继续核查。已验证的通用优化继续长测；任何新修改仍须对照同输入候选、联合关系、完整证明及来源，再运行回归，不默认旧版或新版正确。</p></section><section><h2>已核查与处理</h2><table><tr><th>问题/状态</th><th>原因与影响</th><th>措施与证据</th></tr>${review.findings.map((f: any) => `<tr><td>${esc(f.id)}<br>${esc(f.status)}</td><td>${esc(f.cause)}<br>${esc(f.impact)}</td><td>${esc(f.action)}${(f.evidence ?? []).map((p: string) => `<br><a href="${esc(p)}">${esc(p)}</a>`).join('')}</td></tr>`).join('')}</table></section><section><h2>需要用户裁决</h2>${review.decisions.length ? '<ul>' + review.decisions.map((d: any) => `<li>${esc(d.id)}：${esc(d.question)}<br>${esc(d.evidence)}</li>`).join('') + '</ul>' : '<p>目前没有已确认必须由用户裁决的事项；尚待核验的问题不表示已确认可靠。</p>'}</section><section><h2>验证与限制</h2><ul>${review.validation.map((v: string) => `<li>${esc(v)}</li>`).join('')}</ul><p>性能定位期间可能有回归、证明校验等并行负载；优化收益须以相同样本交替复测为准。不同版本分组报告，不能由随机样本均值推断优化收益。HTML可直接双击；刷新查看已落盘更新。GUI人工验收：待人类验收。</p></section></main></html>`;
  writeFileSync(join(folder, 'index.html.tmp'), html);
  renameSync(join(folder, 'index.html.tmp'), join(folder, 'index.html'));
  previous = record;
  console.log(JSON.stringify(record));
  return s.status !== 'running' || attention;
}
do {
  if (pass() || process.argv.includes('--once')) break;
  await new Promise(r => setTimeout(r, 50000));
} while (true);
