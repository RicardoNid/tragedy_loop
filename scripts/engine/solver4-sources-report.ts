import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { compileSourceRules } from '../../packages/engine/src/runtime/source-rules.js';

// A reusable reading view of the same native objects used by Solver4.
const packs = (['FS', 'BTX', 'MC', 'MZ', 'HSA', 'WM', 'AHR', 'LL'] as const).flatMap(module => [false, true].map(anniversary => {
  const pack = compileOfficial(module, anniversary);
  return { name: `${module} ${anniversary ? '周年版' : '标准版'}`, digest: pack.digest,
    rules: [...compileSourceRules(pack).values()] };
}));
const json = JSON.stringify(packs).replaceAll('<', '\\u003c');
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>求解器4 · 来源追溯与登场影响</title><style>
body{margin:0;background:#f4f6f3;color:#23382d;font:16px/1.7 system-ui,"Microsoft YaHei",sans-serif}main{max-width:1200px;margin:auto;padding:32px}h1{font-size:28px}h2{font-size:21px}section{background:white;padding:20px;margin:18px 0;border:1px solid #d5dfd7;border-radius:8px}input,select,button{font:inherit;padding:8px;max-width:100%;box-sizing:border-box}input{width:360px}table{width:100%;border-collapse:collapse}td,th{padding:10px;border-bottom:1px solid #d5dfd7;text-align:left;vertical-align:top}th{background:#edf2ee}details{margin:6px 0}summary{cursor:pointer}pre{background:#f1f4f1;padding:12px;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.7 Consolas,monospace;max-height:450px;overflow:auto}small{color:#516359}a{color:#216346}.scroll{overflow:auto}.badge{background:#e8efe9;padding:2px 7px;border-radius:4px}li{margin:8px 0}@media(max-width:700px){main{padding:12px}td,th{padding:6px;font-size:14px}}
</style></head><body><main>
<h1>求解器4：来源追溯与登场影响</h1><p>2026年12月3日 · 可直接双击 · 数据来自当前原生规则模型 · 目录完整不表示求解已穷尽</p>
<section><h2>固定身份、替身与能力区域</h2><p>临时工的有效身份由 fixedIdentity 固定为平民；临时工？由 construction.replacement 生成，沿用原剧本身份槽。已知登场状态无需新增身份变量；未登场替身仍属于 cards 选择器，不能发动要求存活的能力。</p><p>大人物的 abilityArea 只改变能力的作用区域，事件本身和当事人的位置仍为实际区域。预言家的 sameAreaIncidentSuppression 使用原生 Condition；它可经大人物的同一 ChoiceSpec 选择实际所在地或领地，影响事件是否发生。该项来源对神灵、转校生分别标注存活且已登场的要求。</p></section>
<section><h2>信息如何更新</h2><ol>
<li>读取公开信息，保留原始记录、同时结算批次和完整窗口凭证。</li>
<li>从原生能力、身份、角色特性、制作约束和生命周期声明建立来源目录；每项保留规则路径及依据。</li>
<li>按时点与效果找来源，绑定发动者、目标、有效身份、选择和次数；假条件排除，未知条件保留。</li>
<li>联合核对各记录的来源：每条信息至少有一种解释，同一联合分支中的身份名额、隐藏选择和使用次数必须相容。</li>
<li>新记录唤醒相关约束。已保留的来源若被身份公开、次数或其他记录否定，记录排除理由；规则版本或公开名单改变时撤回相关结论并重算。</li>
<li>局部条件不足以确认的历史继续交给同一正向规则引擎验证。预算未完成不视为不可能，缺失效果须有完整且未中断的窗口。</li>
</ol><p>规则本体沿用 RulePack、RuleProgram、Ability、Step、ChoiceSpec、Condition、Value、Selector、Effect。下列登场标签描述依赖，不构成第二套游戏规则；程序与特性仍由原生解释器执行。</p></section>
<section><h2>神灵与转校生的区别</h2><table><thead><tr><th>读取内容</th><th>登场影响</th><th>规则依据</th></tr></thead><tbody>
<tr><td>发动者、存活目标、存活人数、预定事件触发</td><td>须核对该次时点的参与状态。未登场不等于死亡。</td><td><a href="../../facts/data/faq/9dfdf7c12cee49bc.json">未登场神灵的能力</a></td></tr>
<tr><td>剧本身份、属性、身份配额、事件当事人</td><td>未登场不删除这些信息。已公开名单中的角色持续保留。</td><td><a href="../../facts/data/faq/10bf5e91fadf3046.json">转校生的早期事件配置</a></td></tr>
<tr><td>巨大定时炸弹的魔女及初始区域</td><td>读取所有剧本卡牌；未登场神灵也可能满足。</td><td><a href="../../facts/data/faq/e8b11713ad9a2f67.json">炸弹 FAQ</a></td></tr>
<tr><td>神灵公开当事人</td><td>神灵作为发动者须能发动；被公开的转校生可以尚未登场。</td><td><a href="../../facts/data/faq/b87b00159409caf3.json">公开当事人 FAQ</a></td></tr>
<tr><td>轮回开始效果</td><td>神灵从指定轮回开始参与。转校生每轮在指定日的回合开始登场，第1日登场也赶不上轮回开始。</td><td><a href="../../facts/data/faq/aa029c7a644c1d94.json">因果线</a>、<a href="../../facts/data/faq/11de6a23bf93ccd2.json">因果残片</a></td></tr>
</tbody></table><p>“需核对”表示存在参与状态或历史依赖，具体条件仍以该项原生结构为准。“登场不限制”不表示可以忽略隐藏角色，其剧本身份仍可能影响规则。</p></section>
<section><h2>逐条规则及来源</h2><label>内容包 <select id="pack"></select></label> <label>筛选 <input id="query" placeholder="身份、特性、规则名称或路径"></label> <label>登场依赖 <select id="impact"><option value="all">全部</option><option value="deity">神灵需核对</option><option value="transferStudent">转校生需核对</option><option value="independent">两者均不限制</option></select></label><p id="count"></p><div class="scroll"><table><thead><tr><th>归属／规则</th><th>神灵</th><th>转校生</th><th>本体与依据</th></tr></thead><tbody id="rows"></tbody></table></div><button id="more">继续显示</button></section>
<section><h2>执行与验收入口</h2><p><a href="../../tragedy-test-ui.html">本地测试页面</a>中求解器4提供“信息来源追溯”，按记录、分支与保留／排除／待定状态查看。API 的 sourceRules() 返回目录，sourceTrace() 返回实际来源判断；身份及规则结论仍通过 supports 与 inferenceRules() 追溯执行过的约束。</p>
<p>名单未完整公开时，结论以已公开角色为条件；未公开神灵或转校生真正登场后重建名单及相关来源。这个条件会在测试界面中显示，不将其称为完整名单下的穷尽结论。</p>
<p>目录生成器覆盖所有原生字段。新增回归覆盖公开但未登场角色、正向与负向炸弹证据、窗口未闭合、存活目标、来源撤回、JSON 序列化与重建一致性。检查命令：<code>pnpm check:engine</code>、<code>pnpm check:rules</code>、<code>pnpm check:review</code>。GUI 人类验收：待人类验收。</p>
</section></main><script type="application/json" id="data">${json}</script><script>
const packs=JSON.parse(document.getElementById('data').textContent), byId=id=>document.getElementById(id);
const kind={identity:'身份',character:'角色',plot:'规则',module:'模组',incident:'事件',setup:'制作'};
const form={declaration:'整体声明',ability:'能力／效果',trait:'特性',setup:'制作约束',lifecycle:'生命周期'};
const words={owner:'归属',source:'正文来源',timing:'时点',mandatory:'强制',threshold:'门槛',loopLimit:'每轮限次',condition:'条件',steps:'步骤',choices:'选择',effects:'效果',options:'候选',actor:'选择者',target:'目标',counter:'指示物',amount:'数量',selector:'选择器',where:'筛选条件',kind:'种类',op:'操作',all:'全部成立',any:'任一成立',not:'否定',cmp:'比较',left:'左值',right:'右值',field:'字段',ref:'引用',game:'游戏值',count:'计数',sum:'求和',attributes:'属性',construction:'制作声明',arrival:'登场',parameter:'参数',maximum:'上界',absentAtPreparation:'准备时未登场'};
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function chinese(n){if(Array.isArray(n))return n.map(chinese);if(!n||typeof n!=='object')return n;return Object.fromEntries(Object.entries(n).map(([k,v])=>[(words[k]?words[k]+' / ':'')+k,chinese(v)]))}
function links(paths){return paths.map(p=>'<a href="../../'+encodeURI(p.split('#')[0])+'">'+esc(p)+'</a>').join('<br>')}
function impact(a){return '<span class="badge">'+(a.affected?'需核对':'登场不限制')+'</span><details><summary>依赖与来源</summary><p>'+esc(a.construction.parameter)+' · '+esc(a.construction.timing)+'</p>'+a.reads.map(r=>'<p>'+esc(r.reason)+'<br><small>'+esc(r.path)+'</small><br>'+links(r.evidence)+'</p>').join('')+links(a.evidence)+'</details>'}
let limit=40;packs.forEach((p,i)=>{const o=document.createElement('option');o.value=i;o.textContent=p.name;byId('pack').append(o)});
function render(){const p=packs[Number(byId('pack').value)],q=byId('query').value.trim(),m=byId('impact').value;const rs=p.rules.filter(r=>(!q||JSON.stringify([r.reference,r.native]).includes(q))&&(m==='all'||m==='independent'?!((m==='independent')&&(r.arrival.deity.affected||r.arrival.transferStudent.affected)):r.arrival[m].affected));byId('count').textContent='共 '+rs.length+' 项，显示 '+Math.min(rs.length,limit)+' 项。规则摘要：'+p.digest.slice(0,16);byId('rows').innerHTML=rs.slice(0,limit).map(r=>'<tr><td>'+kind[r.reference.kind]+' · '+esc(r.reference.owner)+'<p>'+form[r.form]+'</p><small>'+esc(r.reference.path)+'</small></td><td>'+impact(r.arrival.deity)+'</td><td>'+impact(r.arrival.transferStudent)+'</td><td>'+links(r.evidence)+'<details><summary>原生结构的中文阅读视图</summary><pre>'+esc(JSON.stringify(chinese(r.native),null,2))+'</pre></details></td></tr>').join('');byId('more').hidden=limit>=rs.length}
for(const id of ['pack','query','impact'])byId(id).addEventListener('input',()=>{limit=40;render()});byId('more').onclick=()=>{limit+=40;render()};render();
</script></body></html>`;
const destination = fileURLToPath(new URL('../../docs/architecture/solver4-source-tracing.html', import.meta.url));
writeFileSync(destination, html);
console.log(JSON.stringify({ destination, packs: packs.map(p => ({ name: p.name, rules: p.rules.length })) }));
