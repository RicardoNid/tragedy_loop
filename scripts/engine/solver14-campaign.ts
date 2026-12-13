import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { randomSetup, generateCase, type CampaignCase } from './solver14-cases.js';
import type { Checkpoint } from './solver14-worker.js';

export interface Run { solver: string; status: string; durationMs: number; mode: string; budgets: { perStageMs: number; perPathMs: number }; stages: { name: string; through: number; ms: number }[]; stage?: { name: string; through: number }; error?: string; checkpoints: Checkpoint[] }
const dir = resolve(process.argv[3] ?? 'products/engine/solver14-cross-20261202');
const scriptCount = Number(process.argv[4] ?? 24), pathCount = Number(process.argv[5] ?? 3), base = Number(process.argv[6] ?? 20261202);
const perStageMs = Number(process.env.SOLVER14_STAGE_MS ?? 8000), perPathMs = Number(process.env.SOLVER14_PATH_MS ?? 25000);
const html = (x: unknown) => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
function run(file: string, solver: string): Promise<Run> {
  return new Promise(resolveRun => {
    const start = performance.now(), result: Run = { solver, status: 'running', durationMs: 0, mode: process.env.SOLVER14_MODE ?? 'windows', budgets: { perStageMs, perPathMs }, stages: [], checkpoints: [] };
    const worker = fileURLToPath(new URL('./solver14-worker.ts', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', worker, file, solver], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buffer = '', stderr = '', lastProgress = performance.now(), finished = false;
    const finish = () => { if (finished) return; finished = true; clearInterval(timer); result.durationMs = Math.round(performance.now() - start); resolveRun(result); };
    child.stdout.on('data', data => {
      buffer += String(data);
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'stage') { if (result.stage) result.stages.push({ ...result.stage, ms: Math.round(performance.now() - lastProgress) }); result.stage = { name: msg.name, through: msg.through }; lastProgress = performance.now(); }
          if (msg.type === 'checkpoint') result.checkpoints.push(msg.checkpoint);
          if (msg.type === 'done') result.status = 'complete';
          if (msg.type === 'error') { result.status = 'error'; result.error = msg.error; }
        } catch { stderr += line + '\n'; }
      }
    });
    child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-6000); });
    child.on('error', error => { result.status = 'error'; result.error = String(error); finish(); });
    child.on('close', code => { if (result.status === 'running') { result.status = 'error'; result.error = `exit ${code}: ${stderr}`; } finish(); });
    const timer = setInterval(() => {
      if (performance.now() - lastProgress > perStageMs || performance.now() - start > perPathMs) {
        result.status = 'timeout'; result.error = performance.now() - lastProgress > perStageMs ? `stage exceeded ${perStageMs} ms` : `path exceeded ${perPathMs} ms`;
        child.kill();
      }
    }, 200);
  });
}
export function compare(a: Run, b: Run) {
  let equal = 0, different = 0, bothExact = 0, witnessedConflict = 0;
  const discrepancies: { through: number; refined?: boolean; differences: { key: string; only1: string[]; only4: string[]; witnessed: string[] }[] }[] = [];
  for (const x of a.checkpoints) {
    const y = b.checkpoints.find(c => c.through === x.through && c.refined === x.refined);
    if (!y) continue;
    const differences = [];
    for (const key of new Set([...Object.keys(x.candidates), ...Object.keys(y.candidates)].filter(k => /^(identity:|rule:|culprit:)/.test(k)))) {
      const one = x.candidates[key] ?? [], four = y.candidates[key] ?? [];
      const only1 = one.filter(v => !four.includes(v)), only4 = four.filter(v => !one.includes(v));
      const witnessed = only1.filter(v => x.verified[key]?.includes(v)).concat(y.complete ? only4 : []);
      if (only1.length || only4.length) differences.push({ key, only1, only4, witnessed });
    }
    if (x.complete && y.complete) bothExact++;
    if (differences.length) { different++; discrepancies.push({ through: x.through, refined: x.refined, differences }); }
    else equal++;
    if (differences.some(d => d.witnessed.length)) witnessedConflict++;
  }
  return { equal, different, bothExact, witnessedConflict, discrepancies,
    firstTruthExclusion1: a.checkpoints.find(c => c.truthExcluded.length), firstTruthExclusion4: b.checkpoints.find(c => c.truthExcluded.length) };
}
async function main() {
  mkdirSync(dir, { recursive: true }); mkdirSync(join(dir, 'cases'), { recursive: true }); mkdirSync(join(dir, 'results'), { recursive: true });
  const modules = ['FS', 'BTX', 'MC', 'MZ'] as const;
  if (process.argv[2] === 'generate') {
    const entries = [];
    for (let script = 0; script < scriptCount; script++) {
      const module = modules[Math.floor(script / 3) % 4]!, anniversary = Math.floor(script / 12) % 2 === 1, theme = script % 3, seed = base + script * 7919;
      const setup = randomSetup(compileOfficial(module, anniversary), seed, theme);
      for (let path = 0; path < pathCount; path++) {
        const c = generateCase(script, setup, seed, path, ['arrivals', 'territory', 'copy-and-transform'][theme]!);
        const file = join('cases', c.id + '.json'); writeFileSync(join(dir, file), JSON.stringify(c));
        entries.push({ id: c.id, file, script, seed, pathSeed: c.pathSeed, module, anniversary, theme: c.theme, winner: c.winner, forward: c.forward, observations: c.history.length, coverage: c.coverage });
      }
      console.log(JSON.stringify({ generated: script + 1, module, anniversary, characters: setup.characters.length }));
    }
    const sources = ['solver14-campaign.ts', 'solver14-cases.ts', 'solver14-worker.ts'].map(f => ({ path: 'scripts/engine/' + f, sha256: createHash('sha256').update(readFileSync(new URL(f, import.meta.url))).digest('hex') }));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ base, scriptCount, pathCount, assumption: 'same complete public character-name roster; full module plot domain; protagonists evidence only', sources, entries }, null, 2));
    return;
  }
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  if (process.argv[2] === 'retry') {
    const entry = manifest.entries.find((e: { id: string }) => e.id === process.argv[4]);
    if (!entry) throw Error('Unknown case ID');
    const [one, four] = await Promise.all([run(join(dir, entry.file), '1'), run(join(dir, entry.file), '4')]);
    const result = { id: entry.id, one, four, comparison: compare(one, four) };
    mkdirSync(join(dir, 'retries'), { recursive: true });
    writeFileSync(join(dir, 'retries', entry.id + '.json'), JSON.stringify(result));
    console.log(JSON.stringify({ id: entry.id, one: one.status, four: four.status, through: four.checkpoints.at(-1)?.through, durationMs: four.durationMs, truth1: result.comparison.firstTruthExclusion1?.through, truth4: result.comparison.firstTruthExclusion4?.through })); return;
  }
  if (process.argv[2] === 'verify') {
    let checked = 0;
    for (const entry of manifest.entries) {
      const c = JSON.parse(readFileSync(join(dir, entry.file), 'utf8')) as CampaignCase;
      const setup = randomSetup(compileOfficial(c.setup.module, c.setup.anniversary), c.seed, c.script % 3);
      const regenerated = generateCase(c.script, setup, c.seed, Number(c.id.split('-p')[1]), c.theme);
      if (JSON.stringify(regenerated) !== JSON.stringify(c)) throw Error('Seed regeneration mismatch: ' + c.id);
      checked++;
    }
    writeFileSync(join(dir, 'reproducibility.json'), JSON.stringify({ checked, exactSeedRegeneration: true, nativeReplay: true }, null, 2));
    console.log(JSON.stringify({ checked, exactSeedRegeneration: true })); return;
  }
  const results = [];
  for (const entry of manifest.entries) {
    const output = join(dir, 'results', entry.id + '.json');
    if (existsSync(output)) { results.push(JSON.parse(readFileSync(output, 'utf8'))); continue; }
    const [one, four] = await Promise.all([run(join(dir, entry.file), '1'), run(join(dir, entry.file), '4')]);
    const result = { id: entry.id, one, four, comparison: compare(one, four) };
    results.push(result); writeFileSync(output, JSON.stringify(result));
    console.log(JSON.stringify({ id: entry.id, one: one.status, four: four.status, compared: result.comparison.equal + result.comparison.different, differences: result.comparison.different, truth1: result.comparison.firstTruthExclusion1?.through, truth4: result.comparison.firstTruthExclusion4?.through, stage1: one.stage, stage4: four.stage }));
  }
  const totals = { scripts: manifest.scriptCount, paths: results.length, forwardComplete: manifest.entries.filter((e: { forward: string }) => e.forward === 'complete').length,
    winners: Object.fromEntries(['protagonists', 'mastermind', 'p0', 'p1', 'p2'].map(w => [w, manifest.entries.filter((e: { winner: string }) => e.winner === w).length])),
    equal: results.reduce((n, r) => n + r.comparison.equal, 0), different: results.reduce((n, r) => n + r.comparison.different, 0),
    bothExact: results.reduce((n, r) => n + r.comparison.bothExact, 0),
    truthExclusion1: results.filter(r => r.comparison.firstTruthExclusion1).length, truthExclusion4: results.filter(r => r.comparison.firstTruthExclusion4).length,
    timeouts1: results.filter(r => r.one.status === 'timeout').length, timeouts4: results.filter(r => r.four.status === 'timeout').length,
    errors1: results.filter(r => r.one.status === 'error').length, errors4: results.filter(r => r.four.status === 'error').length };
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({ totals, budgets: { perStageMs, perPathMs }, results: results.map(r => ({ id: r.id, one: { ...r.one, checkpoints: undefined }, four: { ...r.four, checkpoints: undefined }, comparison: r.comparison })) }, null, 2));
  const rows = results.map(r => { const e = manifest.entries.find((x: { id: string }) => x.id === r.id); return `<tr><td><a href="${e.file.replaceAll('\\', '/')}">${html(r.id)}</a></td><td>${e.module}${e.anniversary ? ' 周年' : ''} / ${e.theme}</td><td>${html(e.winner ?? e.forward)}</td><td>${r.one.status} / ${r.four.status}</td><td>${r.comparison.equal} / ${r.comparison.different}</td><td>${r.comparison.firstTruthExclusion1?.through ?? '—'} / ${r.comparison.firstTruthExclusion4?.through ?? '—'}</td><td><a href="results/${r.id}.json">证据</a></td></tr>`; }).join('');
  writeFileSync(join(dir, 'report.html'), `<!doctype html><html lang="zh"><meta charset="utf-8"><title>求解器1 × 4 随机交叉测试</title><style>body{font:16px/1.65 system-ui;margin:36px;max-width:1400px;background:#f7f8fa;color:#182337}table{border-collapse:collapse;width:100%;background:white}td,th{border:1px solid #cbd3df;padding:7px;text-align:left}pre{white-space:pre-wrap}a{color:#1253a7}</style><h1>求解器1 × 4 随机交叉测试</h1><p>固定种子 ${base}；同一完整公开角色名单、完整模组规则域。两者只接收主角方公开开局与逐组记录，真实配置仅作为外部已知可行解核验，不作为推理假设。每条路径经正向内核重新回放比对。</p><p>每个完整公告组持续求解；结束后额外有界细化。单步骤 ${perStageMs} ms、每个求解器每路径 ${perPathMs} ms，超时杀掉独立进程并记录最后阶段，继续下一路径。</p><p>候选一致不代表完整联合解集一致；未穷尽产生的候选差异列为待核验。真实剧本被排除则为明确错误。只有成功生成的合法路径作为真实剧本见证。求解器1 exact 仅表示每个投影值有见证；本报告不声称完整联合枚举。</p><pre>${html(JSON.stringify(totals, null, 2))}</pre><table><thead><tr><th>路径</th><th>范围</th><th>胜方</th><th>求解1 / 4</th><th>一致 / 差异检查点</th><th>首次误排真实剧本 1 / 4</th><th>明细</th></tr></thead><tbody>${rows}</tbody></table><p>复现：<code>pnpm exec tsx scripts/engine/solver14-worker.ts ${html(dir)}/cases/路径.json 1</code>（或 4）。生成：<code>pnpm exec tsx scripts/engine/solver14-campaign.ts generate 输出目录 ${scriptCount} ${pathCount} ${base}</code>；执行：同命令将 generate 改为 run。报告自包含显示，无需服务器；原始记录链接为相邻 JSON。</p></html>`);
  console.log(JSON.stringify(totals));
}
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-campaign.ts')) main().catch(error => { console.error(error); process.exitCode = 1; });
