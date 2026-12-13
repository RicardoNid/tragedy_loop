/** Reproducible, read-only comparison of the retained baseline and fixed runs. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { completeObservationGroups } from '../../packages/contracts/src/game.js';
import type { CampaignCase } from './solver14-cases.js';
import type { Run } from './solver14-campaign.js';
import { compare } from './solver14-campaign.js';

const root = process.cwd(), dir = resolve(process.argv[2] ?? 'products/engine/solver14-fixes-20261202');
const baseline = resolve(process.argv[3] ?? 'products/engine/solver14-cross-20261202');
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const h = (value: unknown) => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
type Result = { id: string; one: Run; four: Run; comparison: ReturnType<typeof compare> };
const manifest = read(join(dir, 'manifest.json')) as { scriptCount: number; pathCount: number; base: number; entries: { id: string; file: string }[] };
const rows = manifest.entries.map(e => {
  const first = read(join(dir, 'results', e.id + '.json')) as Result;
  const retryFile = join(dir, 'retries', e.id + '.json');
  const retry = existsSync(retryFile) ? read(retryFile) as Result : undefined;
  const retried = !!retry && (retry.four.status === 'complete' ||
    (retry.four.checkpoints.at(-1)?.through ?? 0) >= (first.four.checkpoints.at(-1)?.through ?? 0));
  return { e, c: read(join(dir, e.file)) as CampaignCase, first, retried,
    old: read(join(baseline, 'results', e.id + '.json')) as Result, now: retried ? retry! : first };
});
const totals = (which: 'old' | 'now') => ({
  paths: rows.length,
  complete1: rows.filter(r => r[which].one.status === 'complete').length,
  complete4: rows.filter(r => r[which].four.status === 'complete').length,
  timeouts1: rows.filter(r => r[which].one.status === 'timeout').length,
  timeouts4: rows.filter(r => r[which].four.status === 'timeout').length,
  errors: rows.filter(r => [r[which].one, r[which].four].some(s => s.status === 'error')).length,
  equal: rows.reduce((n, r) => n + r[which].comparison.equal, 0),
  different: rows.reduce((n, r) => n + r[which].comparison.different, 0),
  bothExact: rows.reduce((n, r) => n + r[which].comparison.bothExact, 0),
  truthExcluded1: rows.filter(r => r[which].comparison.firstTruthExclusion1).map(r => r.e.id),
  truthExcluded4: rows.filter(r => r[which].comparison.firstTruthExclusion4).map(r => r.e.id),
});
const before = totals('old'), after = totals('now');
const firstBatch = { timeouts4: rows.filter(r => r.first.four.status === 'timeout').length,
  complete4: rows.filter(r => r.first.four.status === 'complete').length,
  retriesAdopted: rows.filter(r => r.retried).length };
const retryEquivalence = rows.filter(r => r.retried).map(r => ({ case: r.e.id,
  changedAt: r.first.four.checkpoints.flatMap(a => {
    const b = r.now.four.checkpoints.find(b => b.through === a.through && b.refined === a.refined);
    return b && JSON.stringify([a.candidates, a.truthExcluded]) !== JSON.stringify([b.candidates, b.truthExcluded]) ? [a.through] : [];
  }) }));
const verification = existsSync(join(dir, 'verification.json')) ? read(join(dir, 'verification.json')) : { status: '未完成' };
const median = (values: number[]) => values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : null;
const paired = rows.filter(r => r.old.four.status === 'complete' && r.now.four.status === 'complete');
const timing = { pairedCompletePaths: paired.length,
  medianBeforeMs: median(paired.map(r => r.old.four.durationMs)), medianAfterMs: median(paired.map(r => r.now.four.durationMs)),
  note: '墙钟耗时含进程启动；本轮同时运行内核回归，不作为隔离硬件基准。基线主批次使用相同 8 秒阶段 / 25 秒路径限制。' };
const skipped = rows.flatMap(r => [r.now.one, r.now.four].filter(s => s.status !== 'complete')
  .map(s => ({ case: r.e.id, solver: s.solver, status: s.status, stage: s.stage, reason: s.error, durationMs: s.durationMs })));
const coverage: Record<string, { generated: number; compared: number }> = {};
for (const { c, now } of rows) {
  const through = Math.min(now.one.checkpoints.at(-1)?.through ?? 0, now.four.checkpoints.at(-1)?.through ?? 0);
  for (const group of completeObservationGroups(c.history, true)) {
    const keys = group.flatMap(o => o.type === 'incident' ? [o.data.occurred ? '事件发生' : '事件不发生'] :
      o.type === 'failure' ? ['轮回失败'] : o.type === 'no-effect' ? ['无效果'] : o.type === 'identity' ? ['身份公开'] : []);
    if (group.length > 1) keys.push('同时公告组');
    if (group.filter(o => o.type === 'character' && o.data.status === 'dead').length > 1) keys.push('同组多人死亡');
    for (const key of keys) {
      const item = coverage[key] ??= { generated: 0, compared: 0 };
      item.generated++; if (through >= group.at(-1)!.sequence) item.compared++;
    }
  }
}
const files = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(join(path, e.name)) : [join(path, e.name)]);
const inputs = ['packages/engine/src', 'packages/content/src', 'packages/contracts/src', 'scripts/engine']
  .flatMap(p => files(join(root, p))).filter(p => p.endsWith('.ts')).sort().map(p => ({
    path: relative(root, p).replaceAll('\\', '/'), sha256: createHash('sha256').update(readFileSync(p)).digest('hex'),
  }));
const performance = ['mz', 'btx'].map(name => ({ name,
  ...read(join(dir, `performance-${name}.json`)) }));
const report = { date: '2026-12-03', seed: manifest.base, scripts: manifest.scriptCount, before, firstBatch, after,
  retryEquivalence, timing, coverage, skipped, performance, verification, inputs, humanAcceptance: '待人类验收',
  limits: ['比较候选投影及真实剧本联合探针；不等于穷尽全部联合解空间。',
    '候选差异继续保留原始证据；只有真实合法路径被排除或穷尽见证冲突才直接判为错误。'] };
writeFileSync(join(dir, 'fixes-summary.json'), JSON.stringify(report, null, 2));
const pack = compileOfficial('MZ');
const native = { character: { owner: '大人物', abilityArea: pack.characters['大人物']!.abilityArea },
  identity: { owner: '预言家', sameAreaIncidentSuppression: pack.identities['预言家']!.sameAreaIncidentSuppression },
  parttimer: { fixedIdentity: pack.characters['临时工']!.fixedIdentity, replacement: pack.characters['临时工']!.construction?.replacement } };
const table = rows.map(({ e, c, old, now, retried }) => `<tr><td><a href="${h(e.file)}">${h(e.id)}</a></td><td>${h(c.setup.module)}${c.setup.anniversary ? ' 周年' : ''}</td><td>${h(c.winner)}</td><td>${old.four.status} → ${now.four.status}${retried ? '（同预算补测）' : ''}</td><td>${now.one.status}</td><td>${now.comparison.equal} / ${now.comparison.different}</td><td>${now.comparison.firstTruthExclusion1?.through ?? '—'} / ${now.comparison.firstTruthExclusion4?.through ?? '—'}</td><td><a href="${retried ? 'retries' : 'results'}/${h(e.id)}.json">记录</a></td></tr>`).join('');
const checks = Object.entries(verification).map(([key, value]) => `<li><b>${h(key)}</b>：${h(typeof value === 'object' ? JSON.stringify(value) : value)}</li>`).join('');
writeFileSync(join(dir, 'report.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>求解器1与4：结构化规则修复及交叉回归</title><style>
body{font:16px/1.75 system-ui,'Microsoft YaHei',sans-serif;background:#f4f6f9;color:#1c2b40;max-width:1280px;margin:32px auto;padding:0 22px}section{background:white;border:1px solid #d6dfe9;border-radius:10px;margin:18px 0;padding:20px}h1{font-size:29px}h2{font-size:21px}a{color:#1659aa}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f1f4f8;padding:15px;border-radius:6px}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;border:1px solid #cbd5e1;padding:7px}summary{cursor:pointer;font-weight:600}.scroll{overflow:auto}.notice{border-left:5px solid #d68b25;padding-left:15px}
</style><h1>求解器1与4：结构化规则修复及交叉回归</h1><p>2026-12-03 · 随机种子 ${manifest.base} · ${manifest.scriptCount} 个不同剧本，每个 ${manifest.pathCount} 条路径 · FS / BTX / MC / MZ 普通及周年</p>
<section><h2>本次修复</h2><ul>
<li><b>临时工与临时工？</b>：按原生 fixedIdentity 和 construction.replacement 绑定。临时工的有效身份按平民结算；替身的存在、状态和继承关系来自已知结构，复用原剧本身份槽，不新增身份变量。cards 选择器仍读取未登场的替身；alive 选择器排除未登场卡牌。</li>
<li><b>大人物与预言家</b>：事件区域、当事人的实际位置不变；身份能力可经 abilityArea 选择实际所在地或领地。预言家阻止同区其他角色触发事件，使用同一原生 Condition；同一窗口的多个读取共享一个 ChoiceSpec，不能同时按两个区域解释。</li>
<li><b>来源排除</b>：最后一个来源被原生条件证伪时，空来源集合也作为矛盾传播；完整窗口内强制效果缺失与效果出现使用同一原生条件。未闭合窗口不提前排除。</li>
<li><b>证明图性能</b>：内部已拥有的不可变规则与证明内容共享；快照只复制可变有效性及索引，规范化摘要只缓存内部不可变对象。历史证明和来源保留，外部可变输入仍隔离。</li>
<li><b>求解器1兼容</b>：原生表达式的中间变量参与约束，不作为待验证的剧本字段；已暂停的枚举继续收紧原有输入，新增中间变量不破坏恢复。</li></ul>
<details><summary>可执行原生结构</summary><pre>${h(JSON.stringify(native, null, 2))}</pre><p>沿用正向模型的 Condition、ChoiceSpec 和 traits；绑定后执行普通关系表。来源目录保留 /sameAreaIncidentSuppression、/abilityArea、/fixedIdentity 与 /construction/replacement 引用，并分别列出神灵、转校生的登场依赖。</p></details></section>
<section><h2>原始误排回归</h2><table><tr><th>记录</th><th>首次偏离</th><th>根因与修复后结果</th></tr>
<tr><td><a href="replacement.json">s2-p2 · FS</a></td><td>第1轮第3日轮末 #77 败北公告</td><td>主谋配置在临时工槽，替身未登场却仍属于 cards 选择器。原求解器4漏建替身状态；现已纳入同一槽，第75、76、77条前缀均保留真实联合候选。</td></tr>
<tr><td><a href="territory.json">s22-p2 · MZ 周年</a></td><td>第1轮第2日事件 #54 未发生公告</td><td>大人物预言家实际在都市，选择学校领地阻止当事人事件。原局部判断只看实际同区；现按原生区域选择绑定，两求解器均保留真实配置。</td></tr></table></section>
<section><h2>72条相同路径的前后比较</h2><p>本轮完成：求解器1 ${after.complete1}/${after.paths}，求解器4 ${after.complete4}/${after.paths}。求解器4主批次超时 ${before.timeouts4} → ${after.timeouts4}。本轮真实剧本误排路径：1 为 ${after.truthExcluded1.length}，4 为 ${after.truthExcluded4.length}。</p>
<p>匹配检查点候选一致 ${after.equal}，存在差异 ${after.different}；双方均报告穷尽的检查点 ${after.bothExact}。<b>不能据此宣称完整联合解集一致。</b>差异明细保存在每条路径记录中。</p>
<p>修复后首批完成 ${firstBatch.complete4} 条、超时 ${firstBatch.timeouts4} 条。进一步缓存内部不可变开局与记录、复用依赖排序摘要后，对超时路径按原预算补测；本表采用 ${firstBatch.retriesAdopted} 条更完整补测，原主批次保留。共有前缀的候选与真实剧本判断变化：${retryEquivalence.reduce((n, r) => n + r.changedAt.length, 0)} 处。</p>
<p>${h(timing.note)}两轮均完成的 ${timing.pairedCompletePaths} 条路径，求解器4耗时中位数 ${timing.medianBeforeMs} → ${timing.medianAfterMs} ms。基线额外放宽预算的重试单列于旧报告，本表比较原主批次。</p>
<details><summary>完整汇总与覆盖</summary><pre>${h(JSON.stringify({ before, after, coverage, skipped }, null, 2))}</pre></details><div class="scroll"><table><thead><tr><th>路径</th><th>模组</th><th>胜方</th><th>求解器4 前→后</th><th>求解器1</th><th>一致 / 差异</th><th>误排首条 1 / 4</th><th>证据</th></tr></thead><tbody>${table}</tbody></table></div></section>
<section><h2>剩余超时原因</h2><p>两个代表性路径的 CPU 采样表明，移除深复制瓶颈后，耗时主要转为证明图发布及摘要规范化。MZ s10-p2 至第51条约29.9秒，publish 采样约24.3秒、canonical 约17.6秒；BTX 周年 s15-p2 至第72条约14.7秒，publish 约11.4秒、依赖重算 ground 约5.4秒。函数累计耗时存在包含关系，不能相加。随后已减少排序摘要及固定公开记录的重复编码；大量联合来源与历史支持仍有发布成本。没有将超时视为无解，也没有删除来源来绕过预算。</p><p><a href="performance-mz.json">MZ 采样</a> · <a href="performance-btx.json">BTX 采样</a>。两次采样发生在第二次摘要缓存优化之前；其余路径仅确认实际停止阶段及预算类型，不一概归因于同一函数。上方完整汇总列出全部未完成路径。</p></section>
<section><h2>验证与交付</h2><ul>${checks}</ul><p class="notice">人工界面验收：待人类验收。<a href="../../../tragedy-test-ui.html">双击运行的本地测试入口</a>。</p>
<p>复现：<code>pnpm exec tsx scripts/engine/solver14-campaign.ts verify products/engine/solver14-fixes-20261202</code>；单条重试：将 verify 改为 retry，并追加路径 ID。完整重新运行应使用新输出目录，避免复用已完成结果。汇总：<code>pnpm exec tsx scripts/engine/solver14-fixes-report.ts</code>。</p>
<p>保留基线案例以复现修复前偏差；本轮清单直接引用相同案例，避免重复产物。<a href="fixes-summary.json">结果及源码指纹</a> · <a href="../solver14-cross-20261202/report.html">修复前基线报告</a>。未修改 facts/ 与 archive/。</p></section></html>`);
console.log(JSON.stringify({ before, after, timing, skipped }));
