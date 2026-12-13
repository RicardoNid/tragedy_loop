/** Read-only comparison of saved scale runs. This does not rerun either solver
 * and cannot substitute for the separate full proof/joint Merkle audit. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { MeasuredRun } from './solver14-soak.js';

const canonical = (value: unknown): string => {
  if (value === undefined) return 'undefined';
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) =>
    JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}';
};
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const read = (file: string): any => JSON.parse(readFileSync(file, 'utf8'));
const key = (p: { through?: number; refined?: boolean }) => `${p.through ?? 0}:${!!p.refined}`;
const domains = (value: unknown) => Object.fromEntries(
  Object.entries((value ?? {}) as Record<string, unknown>).map(([k, v]) =>
    [k, Array.isArray(v) ? v.map(canonical).sort() : v]),
);

export function compareSavedScaleRuns(before: MeasuredRun, after: MeasuredRun) {
  assert.equal(before.mode, after.mode, 'Input batching mode changed');
  assert.equal(canonical(before.budgets), canonical(after.budgets), 'Budgets changed');
  const prior = new Map(before.checkpoints.map((c) => [key(c), c]));
  const current = new Map(after.checkpoints.map((c) => [key(c), c]));
  assert.equal(prior.size, before.checkpoints.length, 'Duplicate baseline checkpoint');
  assert.equal(current.size, after.checkpoints.length, 'Duplicate candidate checkpoint');
  const shared = [...prior.keys()].filter((k) => current.has(k));
  const differences = shared.flatMap((k) => {
    const a = prior.get(k)!, b = current.get(k)!;
    const fields: string[] = [];
    for (const field of ['candidates', 'verified'] as const)
      if (canonical(domains(a[field])) !== canonical(domains(b[field]))) fields.push(field);
    for (const field of ['status', 'complete', 'reasons', 'truthExcluded'] as const)
      if (canonical(a[field]) !== canonical(b[field])) fields.push(field);
    return fields.length ? [{ through: a.through, refined: !!a.refined, fields,
      candidateChanges: Object.keys({ ...a.candidates, ...b.candidates }).flatMap((name) => {
        const av = a.candidates[name] ?? [], bv = b.candidates[name] ?? [];
        return canonical([...av].sort()) === canonical([...bv].sort()) ? [] : [{
          key: name, onlyBefore: av.filter((v) => !bv.includes(v)),
          onlyAfter: bv.filter((v) => !av.includes(v)),
        }];
      }) }] : [];
  });
  const measurements = new Map((before.measurements ?? []).map((m) => [m.name + ':' + key(m), m]));
  const sharedSet = new Set(shared);
  const pairedSteps = (after.measurements ?? []).flatMap((b) => {
    const a = measurements.get(b.name + ':' + key(b));
    // An append followed by an interrupted snapshot is not a shared completed
    // checkpoint. It is deliberately not mixed into paired-step performance.
    if (!a || !sharedSet.has(key(b))) return [];
    return [{ name: b.name, through: b.through, refined: !!b.refined,
      beforeMs: a.ms, afterMs: b.ms, beforeCpuMs: a.cpuMs, afterCpuMs: b.cpuMs,
      ratio: a.ms > 0 ? b.ms / a.ms : null, deltaMs: b.ms - a.ms }];
  });
  const bothComplete = before.status === 'complete' && after.status === 'complete';
  const jointBefore = before.joint?.result ?? 'not-reached';
  const jointAfter = after.joint?.result ?? 'not-reached';
  return {
    beforeStatus: before.status, afterStatus: after.status,
    sharedCheckpoints: shared.length, equalSavedSnapshots: shared.length - differences.length,
    differences, beforeOnlyCheckpoints: prior.size - shared.length,
    afterOnlyCheckpoints: current.size - shared.length,
    trueJoint: { before: jointBefore, after: jointAfter,
      comparable: jointBefore !== 'not-reached' && jointAfter !== 'not-reached',
      equal: jointBefore !== 'not-reached' && jointAfter !== 'not-reached' ? jointBefore === jointAfter : null },
    completedPathTiming: bothComplete ? { beforeMs: before.durationMs,
      afterMs: after.durationMs, ratio: after.durationMs / before.durationMs } : null,
    measuredSharedSteps: pairedSteps.length,
    sharedStepBeforeMs: pairedSteps.reduce((n, s) => n + s.beforeMs, 0),
    sharedStepAfterMs: pairedSteps.reduce((n, s) => n + s.afterMs, 0),
    pairedSteps,
  };
}

export function generateScaleVersionReport(beforeDirectory: string, afterDirectory: string, output?: string) {
  const beforeDir = resolve(beforeDirectory), afterDir = resolve(afterDirectory);
  const out = resolve(output ?? join(afterDir, 'version-comparison'));
  const a = read(join(beforeDir, 'manifest.json')), b = read(join(afterDir, 'manifest.json'));
  const cases = new Map<string, any>(b.entries.map((entry: any) => [entry.id, entry]));
  assert.equal(cases.size, b.entries.length, 'Duplicate candidate case id');
  assert.equal(a.entries.length, b.entries.length, 'Input case counts differ');
  const rows: any[] = [];
  for (const entry of a.entries) {
    const candidate = cases.get(entry.id);
    assert.ok(candidate, 'Candidate input missing: ' + entry.id);
    assert.equal(entry.mode, candidate.mode, 'Input mode changed: ' + entry.id);
    assert.equal(entry.sha256, candidate.sha256, 'Input hash changed: ' + entry.id);
    assert.equal(hash(readFileSync(join(beforeDir, entry.file))), entry.sha256);
    assert.equal(hash(readFileSync(join(afterDir, candidate.file))), entry.sha256);
    const files = [join(beforeDir, 'results', entry.id + '.json.gz'),
      join(afterDir, 'results', entry.id + '.json.gz')];
    if (!files.every(existsSync)) {
      rows.push({ id: entry.id, status: 'not-yet-paired', inputSha256: entry.sha256 });
      continue;
    }
    const [x, y] = files.map((file) => JSON.parse(gunzipSync(readFileSync(file)).toString()));
    assert.equal(x.request.source.sha256, a.solveSource.sha256, 'Mixed baseline revision');
    assert.equal(y.request.source.sha256, b.solveSource.sha256, 'Mixed candidate revision');
    assert.equal(x.request.mode, y.request.mode, 'Recorded input mode changed');
    rows.push({ id: entry.id, status: 'paired', inputSha256: entry.sha256,
      one: compareSavedScaleRuns(x.one, y.one), four: compareSavedScaleRuns(x.four, y.four) });
  }
  const paired = rows.filter((r) => r.status === 'paired');
  const summary = (solver: 'one' | 'four') => ({
    paths: paired.length,
    sharedCheckpoints: paired.reduce((n, r) => n + r[solver].sharedCheckpoints, 0),
    savedSnapshotDifferences: paired.reduce((n, r) => n + r[solver].differences.length, 0),
    trueJointDifferences: paired.filter((r) => r[solver].trueJoint.equal === false).length,
    completionGains: paired.filter((r) => r[solver].beforeStatus !== 'complete' && r[solver].afterStatus === 'complete').length,
    completionLosses: paired.filter((r) => r[solver].beforeStatus === 'complete' && r[solver].afterStatus !== 'complete').length,
    bothComplete: paired.filter((r) => r[solver].completedPathTiming).length,
  });
  const report = { generatedAt: new Date().toISOString(), before: a.solveSource,
    after: b.solveSource ?? null, expectedPaths: rows.length, pairedPaths: paired.length,
    pendingPaths: rows.length - paired.length, one: summary('one'), four: summary('four'),
    scope: ['Same input byte hashes, batching modes and budgets required.',
      'Saved candidate domains, verified domains, status, complete, reasons and truthExcluded compared at shared checkpoints.',
      'Reasons are only the saved snapshot summaries: this is not a complete proof graph or all-joint equivalence audit.',
      'Full-path time only compared if both runs completed; timeout step durations are never substituted with zero.',
      'Steps paired only when both measurements and a shared completed checkpoint exist.',
      'Candidate-only suffixes after a baseline timeout are additional coverage, not a semantic mismatch.'], rows };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'comparison.json'), JSON.stringify(report, null, 2));
  const esc = (v: unknown) => String(v ?? '—').replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const table = rows.map((r) => r.status !== 'paired'
    ? `<tr><td>${esc(r.id)}</td><td colspan="6">尚未成对落盘</td></tr>`
    : `<tr><td>${esc(r.id)}</td><td>${r.four.beforeStatus} → ${r.four.afterStatus}</td><td>${r.four.sharedCheckpoints}</td><td>${r.four.differences.length}</td><td>${r.four.trueJoint.equal === null ? '未成对到达' : r.four.trueJoint.equal ? '一致' : '不同'}</td><td>${r.four.completedPathTiming ? r.four.completedPathTiming.ratio.toFixed(3) : '不比较未完成全程'}</td><td>${r.one.differences.length}</td></tr>`).join('');
  writeFileSync(join(out, 'comparison.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>规模测试版本对照</title><style>body{font:15px/1.7 system-ui;margin:28px;background:#f3f6fa;color:#173047}main{max-width:1300px;margin:auto}section{background:white;padding:22px;margin:20px 0;overflow:auto}table{width:100%;border-collapse:collapse}td,th{padding:8px;border:1px solid #cbd6e0;text-align:left}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><main><h1>规模测试：固定输入版本对照</h1><section><p>已成对${paired.length}/${rows.length}条，尚未成对${report.pendingPaths}条。每条输入字节SHA、模式、预算均核对。前后版本分别固定来源，不混合工作区变更。</p><p>这里只比较已有结果，不运行求解器。快照原因字段是保存的摘要，不能替代独立完整联合/proof Merkle审计。新增完成后缀不算语义差异；未完成全程不计算加速倍数。</p><pre>${esc(JSON.stringify({ one: report.one, four: report.four }, null, 2))}</pre></section><section><table><tr><th>路径</th><th>4号前→后</th><th>4号共有检查点</th><th>4号快照字段差异</th><th>真实联合</th><th>完整路径后/前耗时</th><th>1号快照字段差异</th></tr>${table}</table></section><section><p>详情含所有配对步骤耗时和字段差异：<a href="comparison.json">comparison.json</a>。尚未GUI人工验收。</p><pre>${esc(JSON.stringify({ before: report.before, after: report.after, scope: report.scope }, null, 2))}</pre></section></main></html>`);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [before, after, output] = process.argv.slice(2);
  assert.ok(before && after, 'Use <baseline-directory> <candidate-directory> [output-directory]');
  const report = generateScaleVersionReport(before, after, output);
  console.log(JSON.stringify({ paired: report.pairedPaths, pending: report.pendingPaths,
    one: report.one, four: report.four }));
}
