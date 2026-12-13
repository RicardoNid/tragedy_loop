// Run with pnpm exec tsx scripts/engine/compare-faq.mjs.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { run as runTests } from 'node:test';
import { checkSources, faq } from '../comprehensive/source-check.ts';
import { disposition, inherited, limits, sourceConflicts, statusLabels } from '../../tests/comprehensive/faq-policy.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sources = path.join(root, 'tests/comprehensive');
const units = ['cases', 'setup-cases', 'more', 'interactions', 'remaining', 'final-cases'];
const load = (dir, name) => import(pathToFileURL(path.join(dir, name + '.ts')).href);
async function run(dir) {
  for (const name of units) await load(dir, name);
  const { cases } = await load(dir, 'cases');
  return cases.map(({ id, title, faq, run }) => {
    try {
      run();
      return { id, title, faq, status: '通过' };
    } catch (error) {
      return { id, title, faq, status: String(error.message) };
    }
  });
}
const esc = (v) => String(v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
async function checkCatalogs() {
  const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const modules = ['First Steps', 'Basic Tragedy X'];
  const items = json(path.join(root, 'facts/data/catalog.json')).items.filter((e) =>
    e.kind === 'characters' || (e.kind === 'modules' && modules.includes(e.title)) ||
    (modules.includes(e.scope) && ['rules', 'identities', 'incidents'].includes(e.kind)));
  const official = items.filter((e) => !e.tags.includes('民间'));
  const drafts = [];
  {
    const dir = root;
    const entries = json(path.join(dir, 'packages/content/src/official/source-catalog.json')).entries;
    for (const item of official) {
      const src = json(path.join(root, 'facts', item.path));
      const published = entries.find((e) => e.id === item.id);
      assert.deepEqual(published?.fields, src.fields, item.title + ' 字段不一致');
      if (dir === root) for (const [key, p] of Object.entries(src.provenance))
        if (p.status === 'draft_needs_human_review') drafts.push(item.title + ' / ' + key);
    }
    const { createCards } = await load(path.join(dir, 'packages/engine/src/runtime'), 'setup');
    const cards = createCards().filter((c) => c.owner === 'mastermind');
    const id = { move_vertical: 'vertical', move_horizontal: 'horizontal', move_diagonal: 'diagonal',
      paranoia_plus_1: 'paranoia+1', paranoia_minus_1: 'paranoia-1', forbid_paranoia: 'block-paranoia',
      forbid_goodwill: 'block-goodwill', intrigue_plus_1: 'intrigue+1', intrigue_plus_2: 'intrigue+2' };
    const hand = entries.find((e) => e.module === 'FS' && e.kind === 'modules').fields.mastermind_hand;
    assert.deepEqual(cards.map((c) => c.kind + '/' + c.once).sort(),
      hand.cards.flatMap((c) => Array(c.count).fill(id[c.id] + '/' + !!c.once_per_loop)).sort());
  }
  return '统一规则内容包与本地资料逐字段核对了 ' + official.length + ' 个官方条目。另有 ' +
    items.filter((e) => e.tags.includes('民间')).length + ' 张民间角色卡。资料中标为草稿的字段为 ' +
    drafts.join('、') + '。FS 剧作家手牌已逐张比较数量及每轮限次。';
}
async function runInherited() {
  const names = new Set(inherited.map(t => t.test));
  const outcomes = new Map();
  // These files own the inherited contracts. A missing, moved or skipped assertion fails the audit.
  const files = ['runtime', 'advanced', 'evidence'].map(f => path.join(root, 'tests/engine', f + '.test.ts'));
  const patterns = [...names].map(name => new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'));
  for await (const {type, data} of runTests({files, testNamePatterns: patterns, execArgv: ['--import', 'tsx']})) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (!names.has(data.name)) {
      if (type === 'test:fail') throw data.details.error;
      continue;
    }
    assert.ok(!outcomes.has(data.name), 'Duplicate inherited test: ' + data.name);
    outcomes.set(data.name, type === 'test:fail' ? String(data.details.error) :
      data.skip || data.todo ? '跳过或待办' : '通过');
  }
  return inherited.map(t => ({id: t.test, title: t.test, faq: t.faq,
    status: outcomes.get(t.test) ?? '本轮未执行'}));
}
const source = checkSources();
const catalog = await checkCatalogs();
const results = await run(sources);
const baseline = await runInherited();
const checks = [...results, ...baseline];
assert.equal(new Set(checks.map(c => c.id)).size, checks.length, 'Duplicate assertion ID');
assert.equal(new Set(faq.map(q => q.id)).size, source.count, 'Duplicate FAQ ID');
for (const c of checks) for (const n of c.faq) assert.ok(Number.isInteger(n) && faq[n], c.id + ' index ' + n);
assert.deepEqual(checkSources(), source, 'FAQ sources changed during audit');
const rows = faq.map((q, i) => {
  const evidence = checks.filter(c => c.faq.includes(i));
  const status = disposition(i, evidence.length > 0, evidence.some(c => c.status !== '通过'));
  const note = sourceConflicts[i] ?? limits[i] ?? ({
    nonruntime: '按原文保留桌面约定、出版资料或趣味问答，本项没有可比的盘面结算。',
    unsupported: '公开特规文字可以展示，正向内核没有执行这类任意文字变体的入口。',
    missing: '缺少本次可执行的关联断言。',
  })[status];
  return {q, i, evidence, status, note};
});
const counts = Object.fromEntries(Object.keys(statusLabels).map(s => [s, rows.filter(r => r.status === s).length]));
const summary = (list) => list.filter(c => c.status === '通过').length + '/' + list.length;
const body = rows.map(({q, i, evidence, status, note}) =>
  `<tr id="faq-${i}" data-status="${status}"><td><a href="#faq-${i}">FAQ ${i}</a><br><strong>${esc(statusLabels[status])}</strong></td>
  <td><b>${esc(q.question)}</b><p>${esc(q.answer)}</p><small>${esc(q.authority)} · ${esc(q.scope)}<br><a href="../../facts/${esc(q.path)}">${esc(q.id)}</a></small></td>
  <td>${note ? '<p>' + esc(note) + '</p>' : ''}${evidence.map(c => '<div>' + esc(c.title) + ' · ' + esc(c.status) +
    (c.id === c.title ? '' : '<br><small>' + esc(c.id) + '</small>') + '</div>').join('')}</td></tr>`).join('\n');
const filters = Object.entries(counts).filter(([,n]) => n).map(([s,n]) =>
  '<option value="' + s + '">' + esc(statusLabels[s]) + '（' + n + '）</option>').join('');
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>正向求解器逐条 FAQ 对照</title>
<style>body{font:16px/1.55 system-ui,sans-serif;margin:2em auto;padding:0 1em;max-width:84em;color:#21312a}table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;border-bottom:1px solid #ccd6cf;padding:.7em;overflow-wrap:anywhere}th{background:#edf5f0}td:first-child{min-width:7em}td p{margin:.4em 0;white-space:pre-line}td div+div{margin-top:.6em}small{color:#54675d}nav{position:sticky;top:0;background:white;padding:.7em 0;display:flex;gap:.7em;flex-wrap:wrap}input,select{font:inherit;padding:.35em}a{color:#15573c}tr{scroll-margin-top:4em}tr:target{background:#fff6dc}</style>
<main><h1>正向求解器逐条 FAQ 对照</h1><p>本地问答 ${rows.length} 条，定向盘面 ${summary(results)}，既有内核回归 ${summary(baseline)}。同题的表格与纸本保留各自编号。每行列出原文、实际运行的断言及已知差异。</p>
<p>范围为剧本制作、正向对局结算及主人公公开投影。通过项的证据限于该行所列断言；反向候选剪枝与人工桌面体验另行验收。</p>
<details><summary>来源与复现</summary><p>${esc(catalog)}</p><p>来源索引 SHA-256 <code>${source.catalog}</code>。在仓库根目录运行 <code>pnpm exec tsx scripts/engine/compare-faq.mjs</code>。</p></details>
<nav><input id="search" type="search" aria-label="搜索问答" placeholder="搜索问题、裁定、用例或 ID"><select id="status" aria-label="筛选结论"><option value="">全部结论</option>${filters}</select><output id="count">${rows.length} 条</output></nav>
<table><thead><tr><th>编号与结论</th><th>FAQ 原文与出处</th><th>正向结算与证据</th></tr></thead><tbody>${body}</tbody></table></main>
<script>const input=document.querySelector('#search'),statusFilter=document.querySelector('#status'),rows=[...document.querySelectorAll('tbody tr')];function filter(){const term=input.value.trim().toLowerCase();let n=0;for(const row of rows){row.hidden=!!(statusFilter.value&&row.dataset.status!==statusFilter.value)||!row.textContent.toLowerCase().includes(term);if(!row.hidden)n++}document.querySelector('#count').textContent=n+' 条'}input.oninput=statusFilter.onchange=filter;</script></html>`;
writeFileSync(path.join(root, 'products/engine/faq-engine-comparison.html'), html);
console.log(JSON.stringify({faq: source.count, targeted: summary(results), inherited: summary(baseline), counts}));
for (const c of checks.filter(c => c.status !== '通过')) console.error(c.id, c.status);
if (counts.missing || checks.some(c => c.status !== '通过')) process.exitCode = 1;
