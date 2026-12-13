import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
const root = path.resolve(process.argv[2] ?? 'products/engine/solver14-live-20261203');
const out = path.resolve(process.argv[3] ?? 'products/engine/solver14-differences-20261204');
const gz = p => fs.existsSync(p) ? JSON.parse(gunzipSync(fs.readFileSync(p))) : undefined;
const inventory = JSON.parse(fs.readFileSync(path.join(out, 'ablation/inventory.json')));
const rows = [], counts = {};
let checkpoints = 0, occurrences = 0, baselineMismatch = 0;
const conditionalExclusion = p => p?.result === 'excluded' ||
  (p?.historyVerification?.result === 'excluded' && p.historyVerification.coverage.status === 'complete');
const factors = p => [...new Set(p?.proofs.flatMap(b => b.journal.filter(j => !j.consistent).map(j => j.name)) ?? [])];
const findProof = (p, e) => p?.results.find(r => r.literal.key === e.key && r.literal.value === e.value);
function differences(comparison) {
  const result = new Map();
  for (const p of comparison?.discrepancies ?? []) for (const d of p.differences)
    for (const side of ['only1', 'only4']) for (const value of d[side]) {
      const key = side + ':' + d.key + '=' + value;
      if (!result.has(key)) result.set(key, { side, key: d.key, value, first: p.through, refined: p.refined, checkpoints: [] });
      result.get(key).checkpoints.push({ through: p.through, refined: p.refined });
    }
  return [...result.values()];
}
for (const id of inventory.ids) {
  const old = gz(path.join(root, 'results', id + '.json.gz'));
  const audit = gz(path.join(out, 'ablation', id + '.json.gz'));
  const probes = gz(path.join(out, 'probes', id + '.json.gz'));
  const checked = gz(path.join(out, 'recheck', id + '.json.gz'));
  const fixed = gz(path.join(out, 'fixed-probes', id + '.json.gz'));
  const residual = gz(path.join(out, 'residual-probes', id + '.json.gz'));
  const c = JSON.parse(fs.readFileSync(path.join(root, 'cases', id + '.json')));
  const entries = new Map();
  for (const p of old.comparison.discrepancies) {
    checkpoints++;
    for (const diff of p.differences) for (const side of ['only1', 'only4']) for (const value of diff[side]) {
      occurrences++;
      const key = side + ':' + diff.key + '=' + value;
      if (!entries.has(key)) entries.set(key, { side, key: diff.key, value, first: p.through, refined: p.refined, checkpoints: [] });
      entries.get(key).checkpoints.push({ through: p.through, refined: p.refined });
    }
  }
  baselineMismatch += audit?.variants.legacy.checkpoints.filter(p => p.vsOriginalOne.length).length ?? 0;
  for (const e of entries.values()) {
    const cp = audit?.variants.both.checkpoints.find(p => p.through === e.first);
    const proof = probes?.results.find(p => p.literal.key === e.key && p.literal.value === e.value);
    const fixedProof = findProof(fixed, e);
    const now = checked?.four.checkpoints.find(p => p.through === e.first && !!p.refined === e.refined);
    const note = c.history[e.first - 1];
    e.window = note && { loop: note.loop, day: note.day, phase: note.phase, type: note.type, completion: note.completion };
    if (e.side === 'only1' && cp && !cp.candidates[e.key]?.includes(e.value)) {
      const firstRejectedIndex = audit.variants.both.checkpoints.findIndex(p => p.through <= e.first && !p.candidates[e.key]?.includes(e.value));
      const firstRejected = audit.variants.both.checkpoints[firstRejectedIndex];
      const previous = audit.variants.both.checkpoints[firstRejectedIndex - 1]?.through ?? 0;
      const source = audit.variants.both.sources.filter(s => s.observation > previous && s.observation <= firstRejected.through);
      const event = audit.variants.both.events.find(p => p.through === firstRejected.through);
      const origins = event?.factors.map(f => f.origin).filter(Boolean) ?? [];
      const missingEffect = firstRejected.scope?.kind === 'mandatory-absence' || origins.some(o => o.kind === 'native-mandatory-failure-absence');
      e.category = 'native';
      e.reason = missingEffect
        ? '求解器1未启用原生强制能力缺失校验；完整且未中断的公告窗口内缺少预期效果，使该联合分支不成立。'
        : '求解器1原有来源筛选未使用完整原生条件、有效身份或取得能力的关联；启用同一正向规则谓词后排除此值。';
      e.firstRejectedAt = firstRejected.through;
      e.scope = firstRejected.scope;
      e.switchComparison = Object.fromEntries(Object.entries(audit.variants).map(([name, v]) =>
        [name, v.checkpoints.find(p => p.through === e.first)?.candidates[e.key]?.includes(e.value)]));
      e.sourceRules = [...new Set([...source.flatMap(s => s.sourceRules), ...origins.flatMap(o => o.sourceRules ?? [])])];
      e.factors = [...new Set(event?.factors.map(f => f.name) ?? [])];
      e.closure = event?.observation.completion;
      e.verification = '原版本复现及原生条件开关对照';
    } else if (e.side === 'only4' && proof?.result === 'excluded') {
      e.category = 'projection';
      e.reason = '候选表是有限传播后的保守边际。将此值代入既有联合约束即可产生矛盾；求解器1较强的局部传播或末尾续算先排除了它。不能把“未排除”解读为已有合法完整解。';
      e.factors = factors(proof);
      e.verification = proof.direct === 'excluded' ? '独立逐值联合查询及传播反证' : '既有约束上的有界联合搜索反证';
    } else if (e.side === 'only4' && proof?.historyVerification?.result === 'excluded' && proof.historyVerification.coverage.status === 'complete') {
      e.category = 'history-budget';
      e.reason = '旧差异只在末尾续算后出现。限定此候选的独立原生历史延续在10000工作量内已穷尽并反证；原测试求解器4仅续算128工作量，保留了尚未走完的分支。';
      e.verification = '原生历史穷尽，完整条件证明图保存在逐值反证文件';
    } else if (e.side === 'only4' && proof && (conditionalExclusion(fixedProof) || (now && !now.candidates[e.key]?.includes(e.value)))) {
      e.category = 'entry-state';
      e.reason = '求解器4在大小为1的完整结算中提前写入公告后的状态，导致来源校验缺少结算前盘面；延后写入后已排除。首次显示差异可能晚于首次漏加约束。';
      e.verification = '修复前联合查询保留，修复后同一前缀排除；另有3条公开记录的最小回归';
      e.factors = factors(fixedProof);
    } else {
      e.category = 'pending';
      e.reason = '仍待补齐逐值证据，不能据不一致直接判定哪方错误。';
    }
    e.currentOne = checked?.one.checkpoints.find(p => p.through === e.first && !!p.refined === e.refined)?.candidates[e.key]?.includes(e.value);
    e.currentFour = now?.candidates[e.key]?.includes(e.value);
    counts[e.category] = (counts[e.category] ?? 0) + 1;
  }
  const remaining = differences(checked?.comparison).map(e => {
    const p = findProof(residual, e);
    return { ...e, verified: e.side === 'only4' && conditionalExclusion(p),
      category: p?.result === 'excluded' ? 'projection' : conditionalExclusion(p) ? 'history-budget' : 'pending',
      direct: p?.direct, factors: factors(p), throughVerified: p?.through,
      reason: p?.result === 'excluded' ? '现有联合约束已能反证此值；边际候选表尚未传播到同一强度。'
        : conditionalExclusion(p) ? '条件化原生历史已穷尽并反证；默认续算预算未完成。' : '待补齐条件查询证据。' };
  });
  rows.push({ id, ...old.request, observations: c.history.length, first: old.comparison.discrepancies[0].through,
    ablation: !!audit, probes: !!probes, fixedProbes: !!fixed, residualProbes: !!residual, recheck: checked?.row,
    findings: [...entries.values()], truth: checked && [...checked.row.truth1, ...checked.row.truth4],
    remaining,
    speed: checked && { oneMs: checked.one.doneElapsedMs, fourMs: checked.four.doneElapsedMs,
      significant: checked.speed.filter(s => s.significant).length,
      largestGaps: checked.speed.filter(s => s.significant).sort((a, b) => b.deltaMs - a.deltaMs).slice(0, 5) },
    budgets: checked?.four.budgets,
    incomplete: checked && [checked.one, checked.four].filter(r => r.status !== 'complete').map(r => ({ solver: r.solver, status: r.status, stage: r.stage, durationMs: r.durationMs })),
    comparison: checked && { different: checked.comparison.different, witnessedConflict: checked.comparison.witnessedConflict },
  });
}
const summary = { generatedAt: new Date().toISOString(), total: rows.length, checkpoints, occurrences, counts, baselineMismatch,
  ablation: rows.filter(r => r.ablation).length, probes: rows.filter(r => r.probes).length,
  rechecked: rows.filter(r => r.recheck).length, bothComplete: rows.filter(r => r.recheck?.one === 'complete' && r.recheck?.four === 'complete').length,
  incompletePaths: rows.filter(r => r.incomplete?.length).map(r => ({ id: r.id, incomplete: r.incomplete })),
  truthRejections: rows.filter(r => r.truth?.length || r.recheck?.joint1?.result === 'excluded' || r.recheck?.joint4?.result === 'excluded').map(r => r.id),
  residual: { paths: rows.filter(r => r.remaining.length).length, values: rows.flatMap(r => r.remaining).length,
    verified: rows.flatMap(r => r.remaining).filter(e => e.verified).length,
    pending: rows.flatMap(r => r.remaining).filter(e => !e.verified).length,
    only1: rows.flatMap(r => r.remaining).filter(e => e.side === 'only1').length },
  performance: { significantStages: rows.reduce((n, r) => n + (r.speed?.significant ?? 0), 0),
    comparison: '同一路径、同一交付方式、双方交替先后执行；覆盖重放使用两条并行队列，墙钟时间受负载影响。' },
  verification: fs.existsSync(path.join(out, 'verification.json')) ? JSON.parse(fs.readFileSync(path.join(out, 'verification.json'))) : undefined,
  originalRule: '逐条记录原来的全部差异；同一路径同一候选值的重复出现合并展示，保留每个检查点。',
  limits: ['转校生和神灵登场逻辑未修改。', '未排除的候选不等于已验证合法的完整解。', '重放阶段上限90秒、单路径上限300秒；进程完成不代表全部原生历史已经穷尽。', '重放计时有并行负载，只用于诊断，不替代8小时报告的独立性能样本。'],
};
fs.writeFileSync(path.join(out, 'audit.json'), JSON.stringify({ summary, rows }, null, 2));
const data = JSON.stringify({ summary, rows }).replaceAll('<', '\\u003c');
const facts = [['不安定因子：获得能力但身份不变', 'identities/f3453478ef863e73'],
  ['关键人物：死亡必须失败', 'identities/f1c5656abe730cbb'], ['亲友：死亡状态下的轮末失败', 'identities/cf76a8767153fd13'],
  ['复仇的火种：主谋的初始区域', 'rules/1f8cc331344933ed'], ['被封印的邪灵：神社密谋门槛', 'rules/13deb6e5725d7cbf'],
  ['守护此地：学校密谋门槛', 'rules/4cc469da25752c53'], ['MC自杀：当事人死亡', 'incidents/449994c5aea4a055']]
  .map(([title, file]) => `<a href="../../../facts/data/${file}.json">${title}</a>`).join(' · ');
fs.writeFileSync(path.join(out, 'report.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>求解器1 / 4：450条差异逐项核验</title>
<style>body{font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;margin:0;background:#f2f5f8;color:#172a3a}main{max-width:1400px;margin:auto;padding:30px}h1{font-size:26px}h2{font-size:20px}.box,details{background:white;border:1px solid #dce4eb;border-radius:10px;padding:16px;margin:12px 0}.stats{display:flex;flex-wrap:wrap;gap:12px}.stat{background:#e5edf6;padding:12px 20px;border-radius:8px}b{font-weight:650}input,select{padding:9px;border:1px solid #acbdcd;border-radius:6px;font:inherit}summary{cursor:pointer}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid #dde4ed;text-align:left;padding:9px;vertical-align:top}th{background:#f4f7fa}code{overflow-wrap:anywhere}a{color:#145a9a}.muted{color:#536b80}.pending{color:#92520c}.ok{color:#12664d}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:420px;overflow:auto}button{padding:8px;cursor:pointer}</style>
<main><h1>求解器1 / 4：450条差异逐项核验</h1><p>原始范围：2026年12月3日启动的8小时交叉测试。保留原始报告与冻结版本，逐条核对每个候选差异。</p><div id="stats" class="stats"></div>
<section class="box"><h2>回归与规则依据</h2><p>${summary.verification ? `内核类型检查通过；${summary.verification.engine.passed} / ${summary.verification.engine.tests} 项回归通过；${summary.verification.browser.expected} 项浏览器自动检查通过。人工页面验收：待人类验收。` : '验证进行中。'} <a href="verification.json">验证记录</a></p><p>${facts}</p></section>
<section class="box"><h2>核验结论</h2><p>原始450条是路径数，合并重复检查点后共${Object.values(counts).reduce((a,b)=>a+b,0)}项候选差异：原生条件遗漏 ${counts.native ?? 0} 项；结算前状态丢失 ${counts['entry-state'] ?? 0} 项；保守投影 ${counts.projection ?? 0} 项；历史预算 ${counts['history-budget'] ?? 0} 项；待核验 ${counts.pending ?? 0} 项。</p><p>修复后完成 ${summary.bothComplete} / 450 条双求解器重放。已知真实配置误排 ${summary.truthRejections.length} 条。仍有 ${summary.residual.paths} 条路径的候选表不一致，共 ${summary.residual.values} 项；其中 ${summary.residual.verified} 项已有独立联合反证，${summary.residual.pending} 项待补齐证据。候选表不一致与错误排除合法解是不同的问题。</p><p>保留每条路径的速度对比：${summary.performance.significantStages} 处明显阶段差异；计时条件为并行覆盖测试，请用作定位线索。完整计时见各路径重放文件。</p></section>
<section class="box"><h2>修复及差异性质</h2><ul><li><b>求解器1：原生条件与完整窗口。</b>接入与正向内核一致的能力来源、有效身份及强制效果缺失判断；未闭合或中断的窗口不能用于排除。<a href="../../../packages/engine/src/runtime/knowledge-live.ts">实现位置</a></li><li><b>求解器4：单条完整结算的写入顺序。</b>大小为1的完整结算同样先校验、后写盘面，避免死亡校验拿到已经死亡的“前置状态”。<a href="../../../packages/engine/src/solver4/runtime.ts">实现位置</a></li><li><b>保守边际与联合可满足性。</b>一部分差异在逐值联合查询中已能反证，属于局部传播或续算强度不同。页面保留证据，不把它们冒充新的规则错误。</li></ul><p><a href="../../../tests/engine/solver14-difference-fixes.test.ts">最小公开记录及窗口门槛回归</a> · <a href="audit.json">全部逐项JSON证据索引</a> · <a href="source-fingerprint.json">复现源码指纹</a> · <a href="s76-constraints.json">s76-p0首次缺失约束证据</a> · <a href="../solver14-live-20261203/report.html">原8小时报告</a></p><p id="limits" class="muted"></p></section>
<section class="box"><h2>逐路径核验</h2><p><input id="q" placeholder="搜索路径、候选、规则或原因" size="38"> <select id="module"><option value="">全部模组</option><option>FS</option><option>BTX</option><option>MC</option><option>MZ</option></select> <select id="kind"><option value="">全部原因</option><option value="native">原生条件遗漏</option><option value="entry-state">结算前状态丢失</option><option value="projection">保守投影差异</option><option value="history-budget">有限历史预算</option><option value="pending">待核验</option></select></p><p id="total" class="muted"></p><div id="rows"></div></section></main>
<script>const D=${data};const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const labels={native:'原生条件遗漏',projection:'保守投影差异','entry-state':'结算前状态丢失',pending:'待核验','history-budget':'有限历史预算'};const s=D.summary;document.querySelector('#stats').innerHTML=[['原始差异路径',s.total],['原始差异检查点',s.checkpoints],['候选差异出现次数',s.occurrences],['开关对照完成',s.ablation],['修复后重放完成',s.bothComplete],['待核验候选',s.counts.pending||0]].map(([k,v])=>'<div class="stat">'+esc(k)+'<br><b>'+v+'</b></div>').join('');document.querySelector('#limits').textContent=s.limits.join(' ')+' 更新时间：'+new Date(s.generatedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
function supplement(r){
  const evidence = (r.fixedProbes ? '<a href="fixed-probes/'+r.id+'.json.gz">修复前后逐值查询</a> · ' : '') + (r.residualProbes ? '<a href="residual-probes/'+r.id+'.json.gz">当前剩余差异的联合反证</a>' : '');
  const native = r.findings.filter(f=>f.category==='native');
  const switches = native.length ? '<details><summary>原生条件开关与首次排除位置</summary><table><tr><th>候选</th><th>首次排除前缀</th><th>旧 / 仅闭合窗口 / 仅原生条件 / 两者</th></tr>'+native.map(f=>'<tr><td>'+esc(f.key+' = '+f.value)+'</td><td>#'+f.firstRejectedAt+'</td><td>'+['legacy','closure','native','both'].map(k=>f.switchComparison[k]?'保留':'排除').join(' / ')+'</td></tr>').join('')+'</table></details>' : '';
  const remaining = r.remaining.length ? '<h3>修复后仍有的候选表差异</h3><table><tr><th>候选</th><th>首次前缀</th><th>逐值结论</th><th>产生矛盾的约束</th></tr>'+r.remaining.map(e=>'<tr><td>'+esc(e.key+' = '+e.value)+'</td><td>#'+e.first+(e.refined?'R':'')+'</td><td>'+esc(e.reason)+'</td><td>'+esc(e.factors.join('；'))+'</td></tr>').join('')+'</table>' : '<p>修复后候选表：'+(r.recheck?'所有对齐检查点一致。':'待重放。')+'</p>';
  const incomplete = r.incomplete?.length ? '<p class="pending">重放未完成：'+esc(JSON.stringify(r.incomplete))+'</p>' : '';
  const speed = r.speed ? '<details><summary>速度差异（并行负载，仅作诊断）</summary><p>求解器1：'+(r.speed.oneMs/1000).toFixed(2)+'秒；求解器4：'+(r.speed.fourMs/1000).toFixed(2)+'秒。明显差异 '+r.speed.significant+' 处。</p><pre>'+esc(JSON.stringify(r.speed.largestGaps,null,2))+'</pre></details>' : '';
  return '<p>'+evidence+'</p>'+switches+remaining+incomplete+speed;
}
function draw(){const q=document.querySelector('#q').value.trim().toLowerCase(),m=document.querySelector('#module').value,k=document.querySelector('#kind').value;const rows=D.rows.filter(r=>(!m||r.module===m)&&(!k||r.findings.some(f=>f.category===k))&&(!q||JSON.stringify(r).toLowerCase().includes(q)));document.querySelector('#total').textContent=rows.length+' / '+D.rows.length+' 条路径；展开可查看每个候选及全部原始检查点。';document.querySelector('#rows').innerHTML=rows.map(r=>{const categories=[...new Set(r.findings.map(f=>f.category))];return '<details><summary><b>'+esc(r.id)+'</b> · '+r.module+(r.anniversary?' 周年':'')+' · 首次 #'+r.first+' · '+r.findings.length+' 个候选差异 · '+categories.map(k=>labels[k]).join(' / ')+' · 重放 '+esc(r.recheck?r.recheck.one+'/'+r.recheck.four:'待完成')+'</summary><p><a href="../solver14-live-20261203/cases/'+r.id+'.json">完整可复现用例</a> · <a href="ablation/'+r.id+'.json.gz">四种开关对照</a>'+ (r.probes?' · <a href="probes/'+r.id+'.json.gz">逐值联合反证</a>':'')+(r.recheck?' · <a href="recheck/'+r.id+'.json.gz">修复后双求解器重放</a>':'')+'</p><table><tr><th>候选</th><th>首次差异及窗口</th><th>原因和验证</th><th>修复后保留状态</th></tr>'+r.findings.map(f=>'<tr><td><code>'+esc(f.key+' = '+f.value)+'</code><br>'+(f.side==='only1'?'原来仅求解器1保留':'原来仅求解器4保留')+'</td><td>#'+f.first+(f.refined?'（续算后）':'')+'<br>'+esc(f.window?'第'+f.window.loop+'轮第'+f.window.day+'日 '+f.window.phase:'')+'<details><summary>'+f.checkpoints.length+' 个检查点</summary>'+f.checkpoints.map(p=>'#'+p.through+(p.refined?'R':'')).join('、')+'</details></td><td class="'+(f.category==='pending'?'pending':'')+'"><b>'+labels[f.category]+'</b><br>'+esc(f.reason)+'<br><small>'+esc(f.verification||'')+'</small>'+((f.factors?.length||f.sourceRules?.length)?'<details><summary>具体约束 / 机器规则</summary><pre>'+esc(JSON.stringify({rules:f.sourceRules,constraints:f.factors,closure:f.closure},null,2))+'</pre></details>':'')+'</td><td>1：'+(f.currentOne===undefined?'待重放':f.currentOne?'未排除':'已排除')+'<br>4：'+(f.currentFour===undefined?'待重放':f.currentFour?'未排除':'已排除')+'</td></tr>').join('')+'</table>'+supplement(r)+'</details>';}).join('')};for(const id of ['q','module','kind'])document.getElementById(id).addEventListener('input',draw);draw();</script></html>`);
console.log(JSON.stringify(summary));
