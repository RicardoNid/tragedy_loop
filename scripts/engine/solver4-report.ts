import { writeFileSync } from 'node:fs';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { dependencyPlans } from '../../packages/engine/src/solver4/compiler.js';
import { absenceProgramIndex } from '../../packages/engine/src/absence/programs.js';

// Writes only the named self-contained delivery document; does not run tests.
const escape = (s: unknown) =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const packs = (['FS', 'BTX'] as const).flatMap((module) =>
  [false, true].map((anniversary) => {
    const pack = compileOfficial(module, anniversary);
    return {
      pack,
      label: `${module} ${anniversary ? '周年版' : '标准版'}`,
      plans: dependencyPlans(pack),
      programs: absenceProgramIndex(pack).programs,
    };
  }),
);
const legalCharacters = packs.reduce(
  (n, { pack }) =>
    n + Object.values(pack.characters).filter((c) => !c.construction?.replacementOnly).length,
  0,
);
const incidentCases = packs.reduce(
  (n, { pack }) =>
    n +
    Object.values(pack.characters).filter((c) => !c.construction?.replacementOnly).length *
      Object.keys(pack.incidents).length *
      2,
  0,
);
const bodyCases = packs.reduce((n, p) => n + p.programs.length, 0);
const counts = packs
  .map(
    ({ pack, label, programs }) => `<tr><td>${label}</td>
  <td>${Object.keys(pack.characters).length}</td><td>${Object.keys(pack.identities).length}</td>
  <td>${Object.values(pack.plots).filter((p) => p.type === 'X').length} / ${Object.values(pack.plots).filter((p) => p.type === 'Y').length}</td>
  <td>${Object.keys(pack.incidents).length}</td><td>${programs.length}</td></tr>`,
  )
  .join('');
const kinds = {
  setup: '制作规则',
  character: '角色',
  identity: '身份',
  plot: '规则',
  incident: '事件',
  module: '模组',
};
const rows = packs
  .flatMap(({ label, plans }) =>
    [...plans.values()].map((p) => {
      const route = p.program
        ? '原生延续 → 局部投影表 → 历史析取关联 → 结论支持'
        : '原生制作／常驻声明 → 候选名额、状态绑定或正向结算';
      const verification = p.program
        ? '程序目录对齐、程序体回归；完整性按本次前缀计算'
        : p.reference.kind === 'character'
          ? '角色制作、角色×事件矩阵（替身随临时工）'
          : p.reference.kind === 'incident'
            ? '角色×事件触发两侧矩阵'
            : '制作／原生能力及针对性场景回归';
      return `<tr class="entry"><td>${label}</td><td>${kinds[p.reference.kind]} · ${escape(p.reference.owner)}<br><code>${escape(p.reference.path)}</code></td>
    <td>${p.program ? escape(p.program.timing) + '<br>' + { mandatory: '强制', optional: '任意', incident: '事件结算' }[p.program.activation] : '制作／常驻属性'}</td>
    <td>${route}<details><summary>查看原生结构及可复用效果前提</summary><pre>${escape(
      JSON.stringify(
        {
          reference: p.reference,
          native: p.program ?? p.native,
          inferenceRules: p.inferenceRules,
          dependencies: p.needs,
        },
        null,
        2,
      ),
    )}</pre></details></td><td>${verification}</td></tr>`;
    }),
  )
  .join('\n');
const file = (path: string, label = path.split('/').at(-1)!) =>
  `<a href="../../${path}">${label}</a>`;
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>求解器4 · FS／BTX 结构化推导与依赖验收</title>
<style>body{margin:0;background:#f3f6f2;color:#23392d;font:16px/1.8 system-ui,"Microsoft YaHei",sans-serif}main{max-width:1200px;margin:24px auto;padding:32px;background:white}h1{font-size:28px}h2{font-size:22px;margin-top:30px}a{color:#28684d}table{width:100%;border-collapse:collapse;font-size:14px}td,th{border:1px solid #ccdace;padding:10px;vertical-align:top;text-align:left;overflow-wrap:anywhere}th{background:#edf4ee}code,pre{font-family:Consolas,monospace}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#edf4ee;padding:14px;font-size:13px;max-height:480px;overflow:auto}.note{padding:16px;border-left:4px solid #28684d;background:#f0f6ee}.small{font-size:14px;color:#536456}input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #aebfb0;font:inherit;margin:8px 0 16px}summary{cursor:pointer;color:#28684d}details{max-width:500px}li{margin:5px 0}@media(max-width:700px){main{margin:0;padding:16px}table{font-size:12px}td,th{padding:5px}}@media print{main{margin:0;padding:0}tr{break-inside:avoid}input{display:none}}</style></head>
<body><main><p class="small">2026年12月1日 · 当前实现与正式回归 · 本页自包含，可直接双击</p>
<h1>求解器4：FS／BTX 结构化推导与结论依赖</h1>
<p>依据<a href="solver4-implementation-plan.html">实施流程</a>和六条解空间定义重建。候选对象为配置身份、规则 X/Y、事件当事人；保存条件、互斥和组合关系。原始历史与推导结论分离，不枚举完整剧本组合。</p>
<div class="note">FS、BTX 的标准版和周年版全部使用同一正向规则模型及原生解释器。特性、常驻变化、选择、次数、代行、替换、保护和反应保留在原生历史状态中。实际筛选依据是可序列化的局部关系表及历史析取结构，结论保存这些结构和有效依赖。</div>
<h2>接入范围</h2><table><thead><tr><th>内容包</th><th>角色定义</th><th>身份</th><th>规则 X / Y</th><th>事件</th><th>原生程序</th></tr></thead><tbody>${counts}</tbody></table>
<p>37 个角色定义包括临时工替身；每个内容包有 36 个可独立配置角色。周年版追加内容单独检查。规则归属、时点、条件、选择和效果保留 RuleProgram / Ability / Step / Condition / Value / Selector / Effect；制作及 traits 使用 RulePack 的既有字段。</p>
<p>FS「暴徒」的 0–2 个普通配置名额归属于副线「最黑暗的剧本」，由原生 setupRules 可选名额和该副线身份配置共同表达。${file('packages/engine/src/runtime/setup.ts', '剧本制作校验')}执行数量检查，${file('packages/engine/src/runtime/knowledge-domain.ts', '候选域编译')}保留 0／1／2 三种名额关系。暴徒身份的阶段能力列表为空，不会移除这条制作约束。</p>
<h2>实际执行路径</h2><table><tr><th>代码</th><th>职责与产生的结构</th></tr>
<tr><td>${file('packages/engine/src/solver4/compiler.ts')}</td><td>制作声明编译为域、名额、复制与配对关系；事件本体及 afterIncidentSteps 均有原生程序引用。编译结果交给通用解释器。</td></tr>
<tr><td>${file('packages/engine/src/solver4/native-values.ts')}</td><td>字段保持符号值；实际读取时把原生投影编译成局部关系表。分支按投影结果区分，未读取的身份保持候选集合。</td></tr>
<tr><td>${file('packages/engine/src/solver4/native-continuation.ts')}</td><td>推进同一条历史解释，保留隐藏标记、共享选择、资源、待结算反应和跨轮回状态。只核验已交付记录。导出局部域与程序组成历史析取关联；没有完整剧本生成入口。</td></tr>
<tr><td>${file('packages/engine/src/runtime/knowledge-program.ts')}</td><td>候选代数：析取表、名额匹配、数量上下限、条件数量、复制、历史延续的析取。这里表达候选关系，不复制游戏语义。</td></tr>
<tr><td>${file('packages/engine/src/runtime/knowledge-native-condition.ts')}<br>${file('packages/engine/src/runtime/knowledge-obligations.ts')}</td><td>未从首个商议边界开始的片段，按原生条件构造小型关系电路。强制失败缺失绑定真实入口快照、有效身份、已发生事件及闭合窗口；未知保留。</td></tr>
<tr><td>${file('packages/engine/src/solver4/runtime.ts')}</td><td>完整历史走原生延续；片段走保守证据推导。统一分配更新预算，记录每个执行因子的结构、输入、输出和完整性。</td></tr>
<tr><td>${file('packages/engine/src/solver4/proof-store.ts')}<br>${file('packages/engine/src/solver4/session.ts')}</td><td>支持内 AND、支持间 OR；反向失效与有根闭包。只更新当前假设分量，切换时补齐缓存历史。登场／规则变化使相关依据失效，从基础域重算；独立支持继续有效。</td></tr>
<tr><td>${file('packages/contracts/src/solver4.ts')}</td><td>三态候选、分支因子、联合关系、证据、支持和本次覆盖状态。分支结论不提升为无条件结论。</td></tr></table>
<h2>结构的中文阅读视图</h2><pre>原生条件投影（示意）：
  identity:甲 ∈ {平民, …} → 本次“是否有击杀能力” = false
  identity:甲 ∈ {杀人狂}  → 本次“是否有击杀能力” = true
  与其他原生条件、目标选择及有效身份变化一起构造局部关系表。

历史析取 alternatives：
  延续甲：角色域 + 已执行投影表 + 名额与共享选择关系
  或 延续乙：角色域 + 已执行投影表 + 名额与共享选择关系
  或 未完成延续：保留当前候选与关系
  每条延续持有同一历史状态，不得在记录之间更换解释。

结论支持：原始前缀 AND 规则版本 AND 基础域 AND 名单／计算假设
          AND 完整性依据 AND 上游因子结论
同一结论的独立支持按 OR 合并。

依据失效 → 撤销该支持 → 检查其他支持 → 无支持的结论失效
         → 相关分量从基础域重算，允许候选恢复。</pre>
<p>单项候选并集不变时，关联收紧也保存为结论。关系经 JSON 序列化后仍可执行；原生回调不是导出关系的运行依赖。证据保守包含本分量已发生前缀及原生规则，不声称是最小证明。</p>
<h2>完整性、未决与参数</h2><ul>
<li><code>coverage.status=complete</code>、<code>exhaustiveSources=true</code>仅指本次已发生前缀的原生延续全部核验完成，不保证未排除候选都有完整剧本见证，也不检查未来。</li>
<li>预算未完成返回 <code>partial</code>，保留未完成分支，可用 <code>refine()</code> 继续。片段输入不声明全部来源穷尽。</li>
<li>仙人的 X 按本前缀事件阈值及公开友好差值划分区间，末区间没有人为上限；新增证据细分区间时重放原始历史。百万量级效果有回归。</li>
<li>神灵、转校生未确认时按不登场计算；出现后撤销名单假设支持并重放所有轮回历史。神灵第二轮回、转校生首日登场均有端到端回归。</li>
<li><code>compatible() = not-ruled-out</code>表示尚未排除；无分支单独报告 contradiction。MZ 保留伪造事件候选；本次完整原生接入范围为 FS／BTX。</li></ul>
<h2>调用</h2><pre>import { Solver4 } from './packages/engine/src/solver4/index.js';
const solver = new Solver4(pack, firstDiscussionView, 'p0', { nativeWorkLimit: 4096 });
solver.append(visibleRecords);       // 可重复交付前缀，不能改写历史
solver.update(currentPlayerView);   // 从该玩家可见登场补充名单
solver.refine(10000);               // 继续核验已发生的前缀
solver.setHypotheses([{ key: 'identity:a', value: '平民' }]);
solver.setHypotheses([]);           // 恢复候选，保留原始历史
const { candidates, conclusions, supports, coverage } = solver.snapshot();
const structures = solver.inferenceRules();
const records = solver.evidence();
const comparison = solver.reconstruct();</pre>
<h2>正式回归与结果</h2><table><tr><th>回归</th><th>验证内容</th></tr>
<tr><td>${file('tests/engine/solver4-fs-btx.test.ts')}</td><td>4 个内容包逐项对齐原生程序目录；${legalCharacters} 个合法制作配置；${incidentCases} 个角色×事件×门槛两侧用例，合计 ${legalCharacters + incidentCases} 个矩阵用例。替身随临时工测试。</td></tr>
<tr><td>${file('tests/engine/solver4-native-continuation.test.ts')}</td><td>${bodyCases} 个程序体执行及关系 JSON 回放；无关身份保持符号域；来源准入门槛；从者先前保护、不死身份和预算中断。程序体测试隔离已准入能力，不冒充全部触发组合的独立穷举。</td></tr>
<tr><td>${file('tests/engine/solver4-native-history.test.ts')}</td><td>仙人 X、百万量级复活友好、跨轮回、非法结果、整日记录、继续计算证明、两种延迟登场、神灵跨轮回重算、增量与重建对照。</td></tr>
<tr><td>${file('tests/engine/solver4-fs-mob-setup.test.ts')}</td><td>FS 标准版与周年版：最黑暗的剧本允许普通暴徒名额 0／1／2、拒绝 3；未选择该副线不能使用该普通名额；传谣人及亲友保持必需。原生制作检查与序列化名额关系一致，两个暴徒假设排除第三个，撤销假设后恢复。</td></tr>
<tr><td>${file('tests/engine/solver4-native.test.ts')}<br>${file('tests/engine/solver4.test.ts')}</td><td>强制效果出现／闭合缺失、未闭合／中断、已有失败遮蔽、初始区域、事件历史、病毒门槛两侧、复制身份完整披露、关联缩减、资源和实际区、AND/OR、循环失效、独立证据及假设恢复。</td></tr></table>
<p class="note" id="verification">${escape(process.argv[2] ?? '仅刷新目录；尚未提供本轮检查结果。')}</p>
<p>完整接入依据是复用全部现行原生程序及声明的执行路径；回归给出固定矩阵和针对性场景，不宣称穷尽无限历史与所有组合。本次记录是否计算完成由 coverage 单独给出。</p>
<h2>逐项结构索引</h2><p>区分原生声明、实际结构入口和测试类型。本次推导的实际绑定、候选域与前缀依据通过 <code>inferenceRules()</code> 和 <code>supports</code> 查询。</p>
<label for="query">筛选模组、归属、时点或结构内容</label><input id="query" type="search" placeholder="例如：BTX 周年版、仙人、incident-completed"><p class="small" id="count"></p>
<table><thead><tr><th>内容包</th><th>归属／节点</th><th>时点／性质</th><th>结构入口</th><th>验证类别</th></tr></thead><tbody>${rows}</tbody></table>
<h2>交付边界与复现</h2><p>本次交付代码、正式回归与本页；未替换 Web UI 或服务入口。HTML 阅读交互待人类验收。未写入 facts/、archive/，未新增依赖。报告生成器与正式回归保留用于复现，无本任务一次性脚本、日志或截图需要保留。</p>
<pre>pnpm check:engine
pnpm check:rules
pnpm exec tsx --test tests/engine/solver4*.test.ts
pnpm exec tsx scripts/engine/solver4-report.ts "本轮实际检查结果"</pre>
<details><summary>内容包指纹</summary><pre>${escape(packs.map(({ label, pack }) => label + ': ' + pack.digest).join('\n'))}</pre></details>
</main><script>const input=document.getElementById('query'),rows=[...document.querySelectorAll('.entry')];function filter(){const q=input.value.trim().toLowerCase();let n=0;for(const row of rows){row.hidden=!row.textContent.toLowerCase().includes(q);if(!row.hidden)n++;}document.getElementById('count').textContent=n+' / '+rows.length+' 个结构节点';}input.addEventListener('input',filter);filter();</script></body></html>`;
writeFileSync(
  new URL('../../docs/architecture/solver4-dependency-implementation.html', import.meta.url),
  html,
  'utf8',
);
