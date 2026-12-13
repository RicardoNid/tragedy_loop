import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { compileSetup, executeSetup, Solver4 } from '../../packages/engine/src/solver4/index.js';
import { canonical } from '../../packages/engine/src/runtime/model.js';
import { serializeBranch } from '../../packages/engine/src/solver4/compiler.js';
import { setupCases, setupEvidence } from './solver4-setup-cases.js';

const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const directory = resolve(process.argv[3] ?? 'products/engine/solver4-precompiled-20261205');
const mode = process.argv[2] ?? 'compare';
assert.ok(['capture', 'compare'].includes(mode));
mkdirSync(directory, { recursive: true });
const rows: { id: string; input: string; structure: string; active: string; milliseconds: number }[] = [];
const sessions: { id: string; candidates: string; relations: string; proofs: string }[] = [];
for (const { id, view } of setupCases()) {
  const pack = compileOfficial(view.module, view.anniversary);
  // Some modules do not contain this event. Use one supported ordinary incident.
  if (view.incidents[0]) view.incidents[0].name = Object.values(pack.incidents).find(i => i.supported && i.crowdThreshold === undefined)!.name;
  if (view.incidents[1] && !pack.incidents[view.incidents[1].name]) view.incidents[1].name = view.incidents[0]!.name;
  const start = performance.now();
  const setup = compileSetup(pack, view);
  const milliseconds = performance.now() - start;
  rows.push({ id, input: digest([pack, view]), structure: digest(setup),
    active: digest(executeSetup(setup).filter(p => p.active).map(serializeBranch)), milliseconds });
  if (!['FS', 'BTX'].includes(view.module) || view.characters.length !== 6) continue;
  const s = new Solver4(pack, view);
  const record = (stage: string) => {
    const v = s.snapshot();
    sessions.push({ id: `${id}/${stage}`, candidates: digest(v.candidates), relations: digest(v.relations),
      proofs: digest([v.conclusions, v.supports, v.coverage, s.inferenceRules(), s.sourceTrace()]) });
  };
  record('opening');
  for (const o of setupEvidence()) { s.append([o]); record(`record-${o.sequence}`); }
  s.setHypotheses([{ key: 'identity:c0', value: '传谣人' }]); record('hypothesis');
  s.setHypotheses([]); record('restore');
}
const result = { rows, sessions };
const baselinePath = resolve(directory, 'baseline.json');
if (mode === 'capture') {
  assert.throws(() => readFileSync(baselinePath), 'Do not overwrite the pre-change baseline');
  writeFileSync(baselinePath, JSON.stringify(result, null, 2));
  console.log(`Captured ${rows.length} setups and ${sessions.length} solver snapshots.`);
} else {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as typeof result;
  assert.deepEqual(rows.map(({ milliseconds, ...r }) => r), baseline.rows.map(({ milliseconds, ...r }) => r));
  assert.deepEqual(sessions, baseline.sessions);
  writeFileSync(resolve(directory, 'comparison.json'), JSON.stringify({ ...result, identical: true }, null, 2));
  const total = (rs: typeof rows) => rs.reduce((n, r) => n + r.milliseconds, 0).toFixed(1);
  const validationPath = resolve(directory, 'validation.json');
  const validation: { command: string; result: string }[] = existsSync(validationPath)
    ? JSON.parse(readFileSync(validationPath, 'utf8')) : [];
  writeFileSync(resolve(directory, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>求解器4初始约束预编译验证</title><style>body{font:16px/1.7 system-ui;max-width:980px;margin:40px auto;padding:0 20px}table{border-collapse:collapse;width:100%}td,th{padding:7px;border-bottom:1px solid #ddd;text-align:left}</style><h1>求解器4初始约束预编译验证</h1><p>${rows.length}组相同输入的制作约束结构和有效联合分支完全一致；${sessions.length}个求解快照的候选、联合关系、结论及推导依据完全一致。</p><p>单次采样的绑定总耗时：修改前 ${total(baseline.rows)} ms，修改后 ${total(rows)} ms。仅计 compileSetup 调用，包含首次模板绑定，不含进程启动、JSON 模块解析、约束传播和后续求解；单次采样不能代表整局加速比。</p><p>模组固定模板由正向 RulePack 派生；开局仍需绑定名单、事件和参数并进行约束传播。规则变更后重新生成本地资产。</p><table><tr><th>输入</th><th>修改前 ms</th><th>修改后 ms</th><th>结果</th></tr>${rows.map((r, i) => `<tr><td>${r.id}</td><td>${baseline.rows[i]!.milliseconds.toFixed(2)}</td><td>${r.milliseconds.toFixed(2)}</td><td>一致</td></tr>`).join('')}</table><h2>验证结果</h2><ul>${validation.map(v => `<li><code>${v.command}</code>：${v.result}</li>`).join('')}</ul><p>人工验收：待人类验收。自动检查不代替人工确认。</p></html>`);
  console.log(`Identical: ${rows.length} setups, ${sessions.length} solver snapshots. Binding sample: ${total(baseline.rows)} -> ${total(rows)} ms.`);
}
