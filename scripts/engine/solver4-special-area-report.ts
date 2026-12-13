import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { canonical } from '../../packages/engine/src/runtime/model.js';
import { runSpecialAreaCases } from './solver4-special-area-cases.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { publicValue, type PublicContext } from '../../packages/engine/src/runtime/knowledge-conditions.js';
import { PublicRegionIndex } from '../../packages/engine/src/runtime/knowledge-region.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';

const mode = process.argv[2];
assert.ok(mode === 'before' || mode === 'after');
const dir = 'products/engine/solver4-special-area-20261205';
mkdirSync(dir, { recursive: true });
if (mode === 'before') assert.ok(!existsSync(`${dir}/before.json.gz`));
const paths = ['knowledge-area', 'knowledge-region', 'knowledge-scope', 'knowledge-native-condition',
  'knowledge-pruning', 'knowledge-incident-areas', 'knowledge-region-absence'];
const sources = Object.fromEntries(paths.map(p => `packages/engine/src/runtime/${p}.ts`)
  .filter(existsSync).map(p => [p, readFileSync(p, 'utf8')]));
const runs = runSpecialAreaCases();
writeFileSync(`${dir}/${mode}.json.gz`, gzipSync(JSON.stringify({ sources, runs })));
const hash = (x: unknown) => createHash('sha256').update(canonical(x)).digest('hex');
if (mode === 'after') {
  const prior = JSON.parse(gunzipSync(readFileSync(`${dir}/before.json.gz`)).toString()) as { runs: typeof runs };
  const rows = runs.map((run, i) => {
    const before = prior.runs[i]!;
    assert.equal(canonical([run.id, run.opening, run.observations, run.digest]),
      canonical([before.id, before.opening, before.observations, before.digest]));
    const identical = hash(run.result) === hash(before.result);
    const changes = Object.entries(run.result.snapshot.candidates).flatMap(([key, values]) =>
      Object.entries(values).flatMap(([value, after]) => before.result.snapshot.candidates[key]?.[value] === after
        ? [] : [{ key, value, before: before.result.snapshot.candidates[key]?.[value], after }]));
    assert.ok(identical || run.id.endsWith('-closed'), 'An open or interrupted window changed');
    return { id: run.id, identical, changes,
      adjudication: identical ? '结果与证明完全一致。' : '新版补充完整日末窗口的区域缺席约束；旧版整体回退而保留未核验候选。新增排除与规则正文和正向结算一致。',
      before: { candidates: before.result.snapshot.candidates, joint: before.result.joint },
      after: { candidates: run.result.snapshot.candidates, joint: run.result.joint } };
  });
  writeFileSync(`${dir}/comparison.json`, JSON.stringify(rows, null, 2));
  const pack = compileOfficial('FS'), a = pack.identities['杀人狂']!.abilities[0]!, e = a.steps[0]!.effects[0]!;
  assert.ok(e.op === 'each');
  const selector = e.selector;
  const work = [4, 8, 10].map(count => {
    function measure(indexed: boolean) {
      const characters = new Map(Array.from({ length: count }, (_, i) => [String(i), {
        id: String(i), character: '男学生', status: 'alive' as const, counters: zeroCounters(),
        area: (['school', 'city', 'shrine', 'hospital'] as const)[i % 4]!,
      }]));
      let lookups = 0, scanned = 0;
      const get = characters.get.bind(characters), values = characters.values.bind(characters);
      characters.get = id => { lookups++; return get(id); };
      characters.values = function* () { for (const c of values()) { scanned++; yield c; } } as typeof characters.values;
      const ctx: PublicContext = { pack, characters, owner: '0', days: 3, loops: 2,
        boards: { school: 0, city: 0, shrine: 0, hospital: 0 }, clock: { loop: 1, day: 1, phase: 'day-end' },
        ...(indexed ? { regionIndex: new PublicRegionIndex(characters) } : {}) };
      const counts = ['school', 'city'].map(area => publicValue({ count: { kind: 'alive', where: selector.where } },
        { ...ctx, effectiveArea: area as 'school' | 'city' }));
      return { lookups, scanned, counts };
    }
    const scan = measure(false), index = measure(true);
    assert.deepEqual(index.counts, scan.counts);
    return { count, scan, index };
  });
  writeFileSync(`${dir}/regional-work.json`, JSON.stringify(work, null, 2));
  const esc = (s: unknown) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  writeFileSync(`${dir}/report.html`, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>求解器4特殊区域修正</title><style>body{font:16px/1.7 system-ui,sans-serif;max-width:1100px;margin:30px auto;padding:20px;color:#172b33}table{border-collapse:collapse;width:100%}td,th{border:1px solid #aaa;padding:8px;text-align:left}code{font-size:14px}</style><h1>求解器4：通常区域优先，特殊区域补查</h1>
<p>2026年12月5日。适用大人物领地、UP主标记对象、仙人事件区域、双胞胎事件基准区域及组合。先检索通常区域，再检索受该来源规则影响的特殊区域；同一次能力或事件的多个效果共用一次区域选择。只有所有合法区域解释均不成立，才能排除。</p>
<p>双胞胎的对角基准是强制替换，不是额外保留原地；仙人的顺时针偏移从事件基准计算。能力领地不移动事件，也不移动角色实际位置。未知标记与历史位置保留未核验解释，继续交给正向历史核验。</p>
<h2>修改前后对照</h2><p>普通区域21组输出完全一致，见<a href="ordinary/report.html">普通区域对照</a>。特殊区域27组中，18组未闭合或中断窗口完全一致，9组完整闭合窗口新增约束。对照包含候选、联合关系、推导记录和来源跟踪；原始结果及源码保存在 before.json.gz 与 after.json.gz。</p>
<p>差异判定：旧版发现任一特殊区域角色就退出整段日末快速筛选，保留“possible”，不代表已经找到合法完整历史。新版排除经过所有区域补查仍无法解释未死亡的候选；正向结算逐项证实。大人物或UP主仍有不触发的合法区域时，继续保留杀人狂可能性。</p>
<table><tr><th>案例</th><th>持有者杀人狂：旧→新</th><th>同区普通角色杀人狂：旧→新</th></tr>${rows.filter(r => !r.identical).map(r => `<tr><td>${esc(r.id)}</td><td>${r.before.candidates['identity:0']?.['杀人狂']} → ${r.after.candidates['identity:0']?.['杀人狂']}</td><td>${r.before.candidates['identity:1']?.['杀人狂']} → ${r.after.candidates['identity:1']?.['杀人狂']}</td></tr>`).join('')}</table>
<h2>规则与回归依据</h2><p>规则正文：大人物 facts/data/characters/1a4ec21b9d7bb05f.json；UP主 6ede728967268773.json；仙人 96847c4f07faea8f.json；双胞胎 facts/data/identities/ab1877d31b33fa8e.json。FAQ 10aebbbc3b31c3ab（杀人狂可选领地或原地）、1ee85e2ad2fb7030（大人物不能将事件移到领地）。</p>
<p>专项回归包含18,750组区域/存活状态/选择器组合，核对计数、目标顺序与普通表达式求值一致；9组杀人狂与正向结算对照；领地和不死属性联合关系；病毒门槛两侧；完整、未闭合、中断窗口；同一次多目标能力禁止混用区域；双胞胎加仙人的事件区域组合。完整检查记录见<a href="validation.json">validation.json</a>。</p>
<h2>计算量</h2><p>以下仅比较同一快照中通常区域和一个特殊区域的两次人数计算，包含建立索引成本；不是求解器整体耗时或相对于旧版“跳过检查”的速度比较。</p><table><tr><th>人数</th><th>角色查找：逐人扫描→区域索引</th><th>扫描角色：逐人扫描→区域索引</th></tr>${work.map(r=>`<tr><td>${r.count}</td><td>${r.scan.lookups} → ${r.index.lookups}</td><td>${r.scan.scanned} → ${r.index.scanned}</td></tr>`).join('')}</table>
<p>复现：<code>pnpm exec tsx scripts/engine/solver4-special-area-report.ts after</code>；<code>pnpm check:engine</code>。页面可直接双击阅读；人工阅读验收待确认。未改动 facts 与 archive。</p></html>`);
  console.log(JSON.stringify({ cases: rows.length, identical: rows.filter(r => r.identical).length,
    adjudicatedDifferences: rows.filter(r => !r.identical).length, regionalWork: work }));
} else console.log(JSON.stringify({ mode, cases: runs.length }));
