import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import { completeObservationGroups } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { initializeDiscussion, advance } from '../../packages/engine/src/runtime/engine.js';
import { currentIdentity } from '../../packages/engine/src/runtime/expressions.js';
import type { CampaignCase } from './solver14-cases.js';
import type { Run } from './solver14-campaign.js';
import { compare } from './solver14-campaign.js';

const dir = resolve(process.argv[2] ?? 'products/engine/solver14-cross-20261202');
const read = (path: string) => JSON.parse(readFileSync(join(dir, path), 'utf8'));
const h = (x: unknown) => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const manifest = read('manifest.json');
type Row = { c: CampaignCase; one: Run; four: Run; comparison: ReturnType<typeof compare>; common: number; retried: boolean; initialFour: string };
const rows: Row[] = manifest.entries.filter((e: { id: string }) => existsSync(join(dir, 'results', e.id + '.json'))).map((e: { id: string; file: string }) => {
  const c = read(e.file) as CampaignCase, initial = read('results/' + e.id + '.json') as { one: Run; four: Run };
  const retry = existsSync(join(dir, 'retries', e.id + '.json')) ? read('retries/' + e.id + '.json') as typeof initial : undefined;
  const retried = !!retry && (retry.four.checkpoints.at(-1)?.through ?? 0) >= (initial.four.checkpoints.at(-1)?.through ?? 0);
  const result = retried ? retry! : initial;
  return { c, ...result, retried, initialFour: initial.four.status, comparison: compare(result.one, result.four), common: Math.min(result.one.checkpoints.at(-1)?.through ?? 0, result.four.checkpoints.at(-1)?.through ?? 0) };
});
const coverage = new Map<string, { generated: number; included: number; examples: string[] }>();
function covered(name: string, row: Row, through: number, count = 1) {
  const item = coverage.get(name) ?? { generated: 0, included: 0, examples: [] };
  item.generated += count;
  if (row.common >= through) { item.included += count; if (!item.examples.includes(row.c.id) && item.examples.length < 4) item.examples.push(row.c.id); }
  coverage.set(name, item);
}
for (const row of rows) {
  const { c } = row;
  for (const g of completeObservationGroups(c.history, true)) {
    const end = g.at(-1)!.sequence;
    if (g.length > 1) covered('同时公告组', row, end);
    if (g.filter(o => o.type === 'character' && o.data.status === 'dead').length > 1) covered('同组多人死亡', row, end);
    for (const o of g) {
      if (o.type === 'incident') covered(o.data.occurred ? '事件发生' : '事件未发生', row, end);
      if (o.type === 'failure') covered('轮回失败公告', row, end);
      if (o.type === 'no-effect') covered('无效果公告', row, end);
      if (o.type === 'refused') covered('拒绝友好能力', row, end);
      if (o.type === 'victory') covered(o.data.winner === 'mastermind' ? '剧作家胜利' : '主角方胜利', row, end);
    }
  }
  const pack = compileOfficial(c.setup.module, c.setup.anniversary);
  let state = initializeDiscussion(pack, c.setup, 100000).state!;
  for (const [index, recorded] of c.choices.entries()) {
    const before = new Map(Object.values(state.characters).map(x => [x.id, { status: x.status, role: currentIdentity(state, x.id) }]));
    const result = advance(pack, state, recorded.actor, { id: 'coverage-' + index, expectedRevision: state.revision, decisionId: state.pending!.id, choice: recorded.choice }, 100000);
    if (result.status === 'rejected') throw Error(`Coverage replay rejected ${c.id}/${index}`);
    state = result.state;
    const through = state.observations.protagonists.length;
    if (recorded.choice.kind === 'select' && ['actual', 'territory'].includes(String(recorded.choice.value)))
      covered(recorded.choice.value === 'actual' ? '大人物选择实际位置' : '大人物选择势力范围', row, through);
    for (const x of Object.values(state.characters)) {
      if (before.get(x.id)?.status === 'absent' && x.status === 'alive' && ['神灵', '转校生', '临时工？'].includes(x.character)) covered(x.character + '登场', row, through);
      if (before.get(x.id)?.role !== currentIdentity(state, x.id)) covered('有效身份发生变化', row, through);
    }
  }
}
const sum = (f: (r: Row) => number) => rows.reduce((n, r) => n + f(r), 0);
const stats = { scripts: new Set(rows.map(r => r.c.script)).size, paths: rows.length,
  uniqueSetups: new Set(rows.map(r => JSON.stringify(r.c.setup))).size,
  uniquePaths: new Set(rows.map(r => JSON.stringify(r.c.history))).size,
  nativeReplays: rows.filter(r => r.c.replay === 'replayed' && r.c.forward === 'complete').length,
  protagonistsWins: rows.filter(r => r.c.winner === 'protagonists').length, mastermindWins: rows.filter(r => r.c.winner === 'mastermind').length,
  compared: sum(r => r.comparison.equal + r.comparison.different), equal: sum(r => r.comparison.equal), different: sum(r => r.comparison.different),
  bothExact: sum(r => r.comparison.bothExact), witnessedConflicts: sum(r => r.comparison.witnessedConflict),
  terminalCompared: rows.filter(r => r.common === r.c.history.length).length,
  processed1: rows.filter(r => r.one.status === 'complete').length, processed4: rows.filter(r => r.four.status === 'complete').length,
  timeouts1: rows.filter(r => r.one.status === 'timeout').length, timeouts4: rows.filter(r => r.four.status === 'timeout').length,
  initialTimeouts4: rows.filter(r => r.initialFour === 'timeout').length, retried: rows.filter(r => r.retried).map(r => r.c.id),
  errors: rows.filter(r => r.one.status === 'error' || r.four.status === 'error').length,
  trueRejected1: rows.filter(r => r.comparison.firstTruthExclusion1).map(r => r.c.id), trueRejected4: rows.filter(r => r.comparison.firstTruthExclusion4).map(r => r.c.id) };
const skipped = rows.flatMap(r => [r.one, r.four].filter(s => s.status !== 'complete').map(s => ({ id: r.c.id, solver: s.solver, status: s.status, stage: s.stage,
  durationMs: s.durationMs, lastCheckpoint: s.checkpoints.at(-1)?.through ?? 0, evidenceLength: r.c.history.length, reason: s.error,
  phase: r.c.history[(s.stage?.through ?? 1) - 1]?.phase,
  largestCompletedStages: [...(s.stages ?? [])].sort((a, b) => b.ms - a.ms).slice(0, 3) })));
const pilot = existsSync(join(dir, 'incremental-results')) ? readdirSync(join(dir, 'incremental-results')).filter(n => n.endsWith('.json')).map(n => read('incremental-results/' + n)) : [];
const findings = [{ status: 'confirmed-unfixed', id: 's2-p2', through: 77,
  expected: 'The original valid joint configuration remains admissible after the native replay emits loop-end failure.',
  actual: 'Solver4.compatible(trueLiterals) changes from not-ruled-out at 76 to excluded at 77; all original unary role values remain present.',
  root: 'Forward setup creates absent c0_replacement with configured brain identity; the native cards selector includes it. Local CausalScope.characters omits that reserved absent card, and NativeConditionCompiler.select only enumerates this map. The failure source therefore cannot bind the only effective brain at city with two intrigue.',
  affected: 'FS revenge-plot failure with a temporary worker assigned brain before its replacement appears; other all-card quantifiers over unannounced replacement cards require audit.',
  rules: ['facts/data/rules/1f8cc331344933ed.json', 'facts/data/characters/91ce8e3332c20b48.json', 'facts/data/characters/65616fb9bc763887.json'],
  code: ['packages/engine/src/runtime/setup.ts', 'packages/engine/src/runtime/knowledge-scope.ts', 'packages/engine/src/runtime/knowledge-native-condition.ts'],
  evidence: 'first-divergence-s2-p2.json', caveat: 'Confirmed mismatch against the current shared executable rule model; no production rule or solver repair was made in this test task.' },
 { status: 'confirmed-unfixed', id: 's22-p2', through: 54,
   expected: 'A prophet Boss can use the chosen school territory to suppress another character incident there; false occurrence retains the actual scholar culprit.',
   actual: 'Solver1 queryConfiguration(originalSetup) returns excluded at the false-incident observation. Solver4 also rejects it in the explicitly fixed-plot diagnostic; its full-module campaign timed out before this point.',
   root: 'CausalScope.moduleIncident constructs nearby from actor.area equality only. It omits the Boss native incident-trigger-area alternative, whereas engine.occur compares triggerArea for prophet suppression.',
   affected: 'Both solvers share moduleIncident. Full-domain Solver1 and conditional Solver4 reproduction are confirmed; full-domain Solver4 projection at this checkpoint remains unverified due to timeout.',
   rules: ['facts/data/identities/15bc81986082afe6.json', 'facts/data/faq/16107c714438f8e8.json'],
   code: ['packages/engine/src/runtime/knowledge-scope.ts:1667', 'packages/engine/src/runtime/engine.ts:1867'],
   evidence: ['first-divergence-s22-p2.json', 'conditional-s22-p2.json'] },
 { status: 'confirmed-performance', evidence: 'performance-diagnosis.json', root: 'FS incremental sample: proof-store snapshot structuredClone about 8.47 s of 17.41 s CPU samples, publish about 4.71 s inclusive, GC about 2.46 s. Other timeout cases are classified by last stage; no claim that all share the same CPU profile.' }];
const summary = { stats, budgets: { stageMs: 8000, pathMs: 25000, retries: rows.filter(r => r.retried).map(r => ({ id: r.c.id, ...r.four.budgets })), finalSolver1Search: '150 ms soft / 2000 work', finalSolver4Search: '128 native work', hardKill: true },
  coverage: Object.fromEntries(coverage), skipped, pilot: { paths: pilot.length, compared: pilot.reduce((n, r) => n + r.comparison.equal + r.comparison.different, 0), timeouts4: pilot.filter(r => r.four.status === 'timeout').length }, findings,
  limits: ['All modules use a complete public character-name roster, including future deity/transfer arrivals. Hidden-roster mode is outside this campaign.',
    'Full module plot domains; no hidden real identities supplied as solver assumptions. The true joint configuration is only a read-only external consistency probe.',
    'Window delivery compares all multi-record simultaneous groups, incident occurrence, failure, victory, refusal, identity disclosures and selected closed windows. Not every single-record intermediate state is a checkpoint.',
    'No complete joint solution-set enumeration. Process completion and candidate equality do not mean exhaustive solving.',
    'Wall-time limits on this host, with at most two path runners during part of the campaign. An additional concurrent broad regression attempt was stopped for memory pressure and is not counted as passing.',
    'The nine incremental pilot paths and full-window campaign overlap; pilot observations are reported separately, never added as extra random paths.'],
  validation: { types: 'passed', comparisonRegressions: '3 passed', forwardReplays: stats.nativeReplays, seedReproducibility: existsSync(join(dir, 'reproducibility.json')) ? read('reproducibility.json') : undefined, GUI: '待人类验收' } };
writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
writeFileSync(join(dir, 'findings.json'), JSON.stringify(findings, null, 2));
function walk(folder: string): string[] { return readdirSync(folder).flatMap(n => { const p = join(folder, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []; }); }
const files = ['packages/engine/src', 'packages/content/src', 'packages/contracts/src'].flatMap(walk).concat(readdirSync('scripts/engine').filter(f => f.startsWith('solver14-')).map(f => join('scripts/engine', f)));
writeFileSync(join(dir, 'source-fingerprint.json'), JSON.stringify({ when: 'report-generation; generation-time harness hashes are retained in manifest.json', files: files.map(file => ({ path: relative(process.cwd(), resolve(file)).replaceAll('\\', '/'), sha256: createHash('sha256').update(readFileSync(file)).digest('hex') })) }, null, 2));
const table = rows.map(r => `<tr><td><a href="cases/${r.c.id}.json">${r.c.id}</a></td><td>${r.c.setup.module}${r.c.setup.anniversary ? ' 周年' : ''}</td><td>${h(r.c.setup.y)}<br>${h(r.c.setup.x.join(' / '))}</td><td>${r.c.winner === 'mastermind' ? '剧作家' : '主角方'}</td><td>${r.one.status} / ${r.four.status}${r.retried ? '（补测）' : ''}</td><td>${r.common} / ${r.c.history.length}</td><td>${r.comparison.equal} / ${r.comparison.different}</td><td>${r.comparison.firstTruthExclusion1?.through ?? '—'} / ${r.comparison.firstTruthExclusion4?.through ?? '—'}</td><td><a href="${r.retried ? 'retries' : 'results'}/${r.c.id}.json">记录</a></td></tr>`).join('');
const retryNote = rows.filter(r => r.retried).map(r => `<p>失败终局补测：${r.c.id} 单阶段上限15秒、路径上限60秒，实际 ${(r.four.durationMs / 1000).toFixed(2)} 秒，比较至 ${r.common}/${r.c.history.length}。首轮49次超时完整保存在 results；本页汇总采用更完整的补测结果，同一随机路径只计一次。</p>`).join('');
const covTable = [...coverage].map(([name, n]) => `<tr><td>${h(name)}</td><td>${n.generated}</td><td>${n.included}</td><td>${n.examples.map(id => `<a href="cases/${id}.json">${id}</a>`).join('、')}</td></tr>`).join('');
const skipTable = skipped.map(s => `<tr><td>${s.id} / 求解器${s.solver}</td><td>${h(s.stage?.name)} @ ${s.stage?.through ?? 0}<br>${h(s.phase ?? '初始化')}</td><td>${(s.durationMs / 1000).toFixed(2)} 秒</td><td>${s.lastCheckpoint} / ${s.evidenceLength}</td><td>${h(s.reason)}</td></tr>`).join('');
writeFileSync(join(dir, 'report.html'), `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>求解器1与4交叉测试 · 2026-12-02</title><style>body{font:16px/1.7 system-ui;margin:32px auto;padding:0 22px;max-width:1450px;color:#1d2a3b;background:#f5f7fa}h1{font-size:30px}h2{margin-top:36px}.card{background:white;border:1px solid #d9e0eb;border-radius:10px;padding:18px;margin:16px 0}.alert{border-left:6px solid #bb4039}table{border-collapse:collapse;width:100%;font-size:14px;background:white}td,th{padding:7px;border:1px solid #d8e0eb;text-align:left;vertical-align:top}th{background:#e9eff7}a{color:#1558a4}code{overflow-wrap:anywhere}details{margin:18px 0}input{padding:8px;width:min(500px,90%)}.scroll{overflow:auto}.sub{color:#53667c}</style><h1>求解器1与4随机交叉测试</h1><p class="sub">2026-12-02 · 固定种子 ${manifest.base} · 可双击直接查看 · GUI 待人类验收</p>
<div class="card alert"><strong>结论：双方结果不完全一致，发现 2 类已复现的联合候选误排。</strong><p>共 ${stats.scripts} 个不同剧本、${stats.paths} 条不同路径，正向回放 ${stats.nativeReplays} 条通过。主角方胜利 ${stats.protagonistsWins} 条、剧作家胜利 ${stats.mastermindWins} 条。双方比较 ${stats.compared} 个检查点：候选投影一致 ${stats.equal} 个、不同 ${stats.different} 个；${stats.terminalCompared} 条路径比较到最终公告。</p><p>求解器1流程完成 ${stats.processed1} 条、超时 ${stats.timeouts1} 条；求解器4流程完成 ${stats.processed4} 条、超时 ${stats.timeouts4} 条。这里的“流程完成”包含有限预算细化，不代表全部解已穷尽。双方均穷尽的检查点为 ${stats.bothExact}，因此不宣称完整联合解集等价。</p></div>
<h2>已确认、待处理的问题</h2><div class="card"><p><strong>联合来源漏项：临时工＋复仇的火种。</strong>用例 <a href="cases/s2-p2.json">s2-p2</a>，剧本种子 20277040，路径种子 20577049。第1轮第3天，都市有2密谋；临时工配置主谋、实际为平民，预建的“临时工？”替代卡尚未登场、身份为主谋。正向 <code>cards</code> 选择器包含替代卡并产生失败公告；求解器4的局部条件仅遍历公开角色状态，遗漏该替代卡。</p><p>第76条公开记录仍接受真实联合候选，第77条轮回结束失败公告后 <code>compatible</code> 返回 <code>excluded</code>。单格身份仍都显示可选，因此只比较身份列表会漏报。见<a href="first-divergence-s2-p2.json">最短首次偏离前缀与双方快照</a>。误排发生在局部来源条件编译；UI 不是首个出错环节。本次测试没有修改生产规则或求解器；与当前可执行规则模型的不一致已确认，纸面规则对这张未登场替代卡的最终语义仍应单独审定。</p><p>其他候选差异包含神灵／转校生未登场来源的更严格排除，及双方历史搜索尚未穷尽。没有合法见证冲突时，不将这些差异自动判为规则错误。</p></div>
<div class="card"><p><strong>事件抑制漏项：大人物＋预言家。</strong>用例 <a href="cases/s22-p2.json">s22-p2</a>，第1轮第2天第54条“医院事故未发生”。大人物实际在都市、势力范围在学校；学者在学校，不安2达到限度，但预言家大人物选择势力范围抑制事件。正向合法回放确认该公告。</p><p>求解器1仅按实际区域计算邻近预言家，排除了“魔爪渐进＋爱与恨的螺旋＋灭亡讴歌，学者＝邪教徒且为第2天当事人”的真实组合，<code>queryConfiguration</code> 确认返回 excluded。求解器4完整域批次在此之前已超时；在明确限定主／副规则的定向测试中，同一公共筛选逻辑也于第54条误排，不能把该定向测试冒充完整域核验。见<a href="first-divergence-s22-p2.json">求解器1完整域复现</a>、<a href="conditional-s22-p2.json">双方固定规则定向复现</a>。首个错误位于 <code>knowledge-scope.ts / moduleIncident</code>，尚未修复。</p></div>
<h2>超时原因与跳过记录</h2><p>单阶段8秒、单求解器每路径25秒，超时终止独立进程，保留已完成前缀并继续下一路径。逐公告输入试跑 ${pilot.length} 条，求解器4全部达到上限；之后按关键结算窗口批量输入，以覆盖更深的路径。试跑与主批次分别统计。</p><p>CPU 样本显示：证明图快照的深复制约占采样时间49%，证明发布约27%（含其子调用），垃圾回收约14%。批量提交能减少重复发布，但未解决根本开销。见<a href="performance-diagnosis.json">采样摘要</a>。其他超时按实际阶段记录，不能一概认定为同一原因。耗时是本机限制结果，部分运行存在并发资源竞争，不是跨机器基准。</p><details><summary>展开 ${skipped.length} 条跳过明细</summary><div class="scroll"><table><tr><th>路径／求解器</th><th>最后阶段与记录号</th><th>耗时</th><th>已比较至／全部记录</th><th>限制</th></tr>${skipTable}</table></div></details>
${retryNote}<p>MZ 初始化单独采样约5.79秒，构造求解器约4.05秒，其中发布证明约3.35秒；并发时达到8秒上限的记录也受本机资源压力影响。具体采样同样保存在性能摘要中。</p>
<h2>复杂交互实际覆盖</h2><p>“进入双方比较”表示相应公告已经包含在双方共同处理的前缀中；不等于所有候选都完成精确历史核验。以下统计实际执行，不以角色出现在剧本中代替触发覆盖。神灵实际登场后的双方比较未完成，明确保留为覆盖缺口。</p><table><tr><th>交互</th><th>正向发生次数</th><th>进入双方比较</th><th>示例路径</th></tr>${covTable}</table>
<h2>测试口径与限制</h2><div class="card"><ul><li>同一主角方公开开局和记录；FS、BTX、MC、MZ及周年版本。完整模组规则域。双方都明确知道角色名名单（包含尚未登场者），不提供身份和登场日期；未公开完整名单的模式未覆盖。</li><li>每剧本3条独立随机路径，随机行动、事件当事人加不安倾向、能力／友好倾向；不修改运行状态制造结果。每条路径保存完整合法操作、公开记录并重新回放核对。</li><li>主批次在同时公告组、事件公告、身份揭示、拒绝／无效果、失败／胜利和关键闭合窗口后比较；同一同时结算组不拆开输入。逐公告试跑另存 <code>incremental-results/</code>。</li><li>核验身份、主／副规则、当事人投影，并检查真实完整联合候选。双方仅“尚未排除”的值不能证明为合法解；没有进行全部隐藏行动和完整联合配置的穷举。</li><li>末端额外细化：求解器1为150毫秒软预算／2000步，求解器4为128步原生历史预算；超时／未穷尽均不计作通过。</li><li>TypeScript检查通过；比较器3项回归通过；${stats.nativeReplays}条正向回放通过。额外广泛回归因内存压力中止，未计作通过。未做GUI自动验收。</li></ul></div>
<h2>全部路径</h2><input id="filter" placeholder="筛选路径、模组、规则或 timeout"><div class="scroll"><table id="paths"><thead><tr><th>路径</th><th>模组</th><th>主／副规则</th><th>胜方</th><th>流程 1 / 4</th><th>共同前缀 / 全部</th><th>一致 / 差异</th><th>首次真实联合误排 1 / 4</th><th>证据</th></tr></thead><tbody>${table}</tbody></table></div>
<h2>复现</h2><p><code>pnpm exec tsx scripts/engine/solver14-campaign.ts generate 新输出目录 24 3 20261202</code><br><code>pnpm exec tsx scripts/engine/solver14-campaign.ts run 新输出目录 24 3 20261202</code><br><code>pnpm exec tsx scripts/engine/solver14-diagnose.ts products/engine/solver14-cross-20261202/cases/s2-p2.json 77 诊断输出.json</code></p><p>限制可由 <code>SOLVER14_STAGE_MS</code>／<code>SOLVER14_PATH_MS</code> 设置；逐条模式用 <code>SOLVER14_MODE=incremental</code>。已有结果会跳过，重测请使用新目录。<a href="summary.json">机器汇总</a> · <a href="manifest.json">种子清单</a> · <a href="source-fingerprint.json">交付时源码指纹</a> · <a href="findings.json">问题清单</a></p><script>document.querySelector('#filter').oninput=e=>{const q=e.target.value.toLowerCase();document.querySelectorAll('#paths tbody tr').forEach(r=>r.hidden=!r.textContent.toLowerCase().includes(q))}</script></html>`);
const reportPath = join(dir, 'report.html');
const fixedReport = '../solver14-fixes-20261202/report.html';
if (existsSync(resolve(dir, fixedReport))) writeFileSync(reportPath, readFileSync(reportPath, 'utf8').replace('<h1>',
  `<aside class="card"><b>修复前基线，保留用于复现。</b> 后续处理状态与回归见 <a href="${fixedReport}">结构化规则修复报告</a>。以下结论描述当时版本。</aside><h1>`));
const rendered = readFileSync(reportPath, 'utf8');
const links = [...rendered.matchAll(/href="([^"]+)"/g)].map(m => m[1]!);
const missingLinks = links.filter(link => !link.startsWith('#') && !link.includes('://') && !existsSync(resolve(dir, link)));
if (missingLinks.length) throw Error('Missing report links: ' + missingLinks.join(', '));
for (const script of rendered.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Script(script[1]!);
writeFileSync(join(dir, 'artifact-verification.json'), JSON.stringify({ localLinks: links.length, missingLinks,
  inlineScriptSyntax: 'passed', selfContainedDisplay: true, humanGuiAcceptance: 'pending' }, null, 2));
console.log(JSON.stringify({ ...stats, verifiedReportLinks: links.length }));
