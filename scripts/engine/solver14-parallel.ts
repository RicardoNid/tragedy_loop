/** Local resumable CPU pool; synchronous solver calls are bounded by parent watchdogs. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { deserialize } from 'node:v8';
import { compareRuns, esc, json, read, sha, stageProfile, transientFileError, tryPublish } from './solver14-parallel-common.js';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url))), here = fileURLToPath(import.meta.url);
const GiB = 1024 ** 3;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
export interface Limits { stageMs: number; pathMs: number; startupMs: number; heapMb: number }
export function timeoutReason(elapsed: number, stageElapsed: number, hasStage: boolean, limits: Limits) {
  if (elapsed >= limits.pathMs) return 'path-timeout';
  if (stageElapsed >= (hasStage ? limits.stageMs : limits.startupMs)) return hasStage ? 'step-timeout' : 'startup-timeout';
  return undefined;
}
function freeze(out: string, name: string) {
  const version = join(out, 'versions', name);
  if (existsSync(version)) throw Error('Version already exists: ' + name);
  // Existing snapshot utility includes actual workspace dependency copies (e.g. zod).
  const prepared = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'scripts/engine/solver14-soak.ts'), 'prepare', version], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 120000 });
  if (prepared.status !== 0) throw Error('Source snapshot failed: ' + prepared.stderr + prepared.stdout);
  const fingerprint = read(join(version, 'source-fingerprint.json'));
  for (const file of readdirSync(join(root, 'scripts/engine')).filter(f => /\.(ts|mjs)$/.test(f))) {
    const path = 'scripts/engine/' + file, dest = join(version, 'source', path);
    copyFileSync(join(root, path), dest);
    const old = fingerprint.files.find((f: any) => f.path.replaceAll('\\', '/') === path);
    if (old) old.sha256 = sha(readFileSync(dest)); else fingerprint.files.push({ path, sha256: sha(readFileSync(dest)) });
  }
  // Detect concurrent edits during freezing rather than silently mixing a source tree.
  for (const f of fingerprint.files) if (sha(readFileSync(join(root, f.path))) !== f.sha256) throw Error('Source changed during freeze: ' + f.path);
  json(join(version, 'source-fingerprint.json'), fingerprint);
  return version;
}
export function verifyFrozen(version: string) {
  const manifest = read(join(version, 'source-fingerprint.json'));
  for (const f of manifest.files) if (sha(readFileSync(join(version, 'source', f.path))) !== f.sha256) throw Error('Frozen source changed: ' + f.path);
}
const style = `<style>body{font:15px/1.6 system-ui;margin:32px auto;padding:0 24px;max-width:1500px;color:#193047}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border:1px solid #ccd6df;padding:7px;text-align:left}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f6fa;padding:16px}.cards{display:flex;gap:16px;flex-wrap:wrap}.cards p{background:#eaf1f8;padding:16px}a{color:#145faa}details{margin:12px 0}code{overflow-wrap:anywhere}</style>`;
function html(title: string, body: string) { return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${style}<h1>${esc(title)}</h1>${body}</html>`; }
function plan(config: any) {
  return `<h2>测试设计与执行口径</h2><p>FS / BTX 基础规则，排除神灵、转校生。随机合法剧本，每剧本3条可重放路径（普通随机、偏不安、偏友好），模组交替，保存剧本和路径种子。沿正向内核实际命令返回边界追加双方相同公开记录，遮盖未揭示卡牌，逐点记录追加前后及有界续算结果。</p>
  <p>当前生成范围：3–8角色、2轮回、3天；暂不抽取配对副线或 crowdThreshold 事件，不启用周年。此范围明确保留在报告中，不代表所有合法剧本空间。初始共用完整公开角色名单，不公开身份。正向逐命令重放核对完整公开历史。</p>
  <p>比较身份、主副线、犯人候选和全部存活主副线组合；每检查点使用相同18组联合假设，包含已知正向见证、身份×主副线、身份×犯人、主副线×犯人、三者联合，以及否定后件的蕴含探针。随机种子随检查点轮换。保存双方完整原生关系、结论与来源。关系探针为有界抽样，不声称穷尽高阶联合解集；不支持字段、缺失检查点、未完成和超时单列。未排除不等于有见证，差异不自动认定任一方错误。</p>
  <p>4号每阶段最多${config.slices}个续算时间片，每片${config.refineWork ?? 128}工作量；1号未暂停时 tick(15ms,4000)。这是固定预算内核测试，不是完整UI调度模拟；完成标准和预算不同，记录原始覆盖状态，不宣称等量工作。查询克隆原生约束，不改产品规则或增加平行规则语言。</p>
  <p>初始目标并行数${config.workers}（可用全部逻辑处理器）；同一路径内双方串行并交替先后，路径之间并行。内存不足时停止派发，低于512MiB时终止本任务一个子进程；子进程堆上限${config.heapMb}MiB。单操作硬限${config.stageMs / 1000}s、启动${config.startupMs / 1000}s、单求解器整路径${config.pathMs / 1000}s。硬超时由独立父进程执行，保留最后步骤、开放调用栈、已完成检查点；不将超时当0耗时或无解。生成独立进程30s上限。</p>
  <p>记录构造、追加、续算、快照、联合探针、证据导出；保存每个方法调用次数、包含/独占耗时、阶段占比及CPU时间。明显时间差：双方同名步骤差≥100ms且倍率≥2；4号热点：独占占比≥10%或阶段内前5项。跨窗口输入标记 mixed；耗时归属为触发窗口，不表示该阶段全部逻辑的独占执行。插桩和满载竞争会影响计时，优化依据须暂停调度后使用不插桩重放复核。</p>
  <p>累计运行${config.hours}小时，暂停修复时不计时；每2小时在本对话巡检。修复前暂停本批次，保存旧版本输入、候选、联合关系与证明；依据 facts 和正向执行判定，运行匹配回归与同输入前后比较，通过后冻结新版本、恢复。短时间无法解决的记入 issues.json，不阻塞其余样本。facts/archive只读，其他任务进程不触碰。</p>
  <p>同一目录可断点恢复；按完整路径对保存任务，异常中断的任务以新 attempt 从同一剧本和种子重跑，旧证据保留。不是步骤内部恢复。磁盘剩余不足2GiB自动暂停。报告可直接双击，不依赖服务。GUI与人工阅读验收：待人类验收。</p>`;
}
function report(out: string, config: any, state: any) {
  const rows = state.tasks.filter((t: any) => t.summary).map((t: any) => t.summary);
  const totals = { paths: rows.length, completePairs: rows.filter((r: any) => r.one === 'complete' && r.four === 'complete').length,
    differences: rows.reduce((n: number, r: any) => n + r.differences, 0), joint: rows.reduce((n: number, r: any) => n + r.joint, 0),
    slow: rows.reduce((n: number, r: any) => n + r.slow, 0), truth: rows.filter((r: any) => r.truth).length,
    timeouts: rows.filter((r: any) => /timeout/.test(r.one + r.four)).length };
  const table = rows.slice(-120).reverse().map((r: any) => `<tr><td><a href="${r.report}">${esc(r.id)}</a></td><td>${r.module}</td><td>${r.version}</td><td>${r.one} / ${r.four}</td><td>${r.differences}</td><td>${r.joint}</td><td>${r.slow}</td><td>${r.truth ? '需裁定' : '未发现误排'}</td></tr>`).join('');
  writeFileSync(join(out, 'index.html'), html('求解器1/4 · FS/BTX 并行随机优化测试', `<p>状态：<b>${esc(state.status)}</b> · 更新时间 ${esc(new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }))} · 累计运行 ${(state.activeMs / 3600000).toFixed(3)} / ${config.hours} 小时 · 活动任务 ${state.active?.length ?? 0} / ${config.workers}</p><div class="cards"><p>完成路径记录 ${totals.paths}<br>双方完整 ${totals.completePairs}</p><p>差异检查点 ${totals.differences}<br>关系差异 ${totals.joint}</p><p>明显耗时差 ${totals.slow}<br>超时路径 ${totals.timeouts}</p><p>真实见证疑似误排 ${totals.truth}</p></div><p><a href="status.json">运行状态</a> · <a href="config.json">配置</a> · <a href="issues.json">待处理问题与巡检记录</a> · 页面为自包含文件，刷新可见最新结果。</p><h2>最近120条路径</h2><table><tr><th>证据报告</th><th>模组</th><th>版本</th><th>1号 / 4号</th><th>差异点</th><th>关系差异</th><th>明显耗时差</th><th>正向见证</th></tr>${table}</table>${plan(config)}`));
  json(join(out, 'totals.json'), totals);
}
export async function isolated(worker: string, args: string[], output: string, limits: Limits, control: () => string | undefined, childChanged?: (p?: ChildProcess) => void) {
  const result: any = { status: 'running', points: [], measurements: [], phaseSteps: [], limits }, start = performance.now();
  mkdirSync(dirname(output), { recursive: true });
  return new Promise<any>(resolveRun => {
    const child = spawn(process.execPath, [`--max-old-space-size=${limits.heapMb}`, '--import', 'tsx', worker, ...args], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    // Decode across pipe chunks: Chinese UTF-8 code points can straddle buffers.
    child.stdout!.setEncoding('utf8'); child.stderr!.setEncoding('utf8');
    childChanged?.(child);
    let buffer = '', error = '', stageAt = performance.now(), done = false, finalized = false;
    const finish = (code?: number | null) => {
      if (finalized) return; finalized = true; clearInterval(timer); childChanged?.();
      if (result.status === 'running') result.status = done && code === 0 ? 'complete' : 'error';
      if (code !== 0 && result.status === 'complete') result.status = 'error';
      result.durationMs = performance.now() - start; result.stderr = error; result.exitCode = code;
      writeFileSync(output + '.json.gz', gzipSync(JSON.stringify(result), { level: 1 })); resolveRun(result);
    };
    child.stdout!.on('data', data => {
      buffer += String(data); let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        try {
          const row = JSON.parse(line); appendFileSync(output + '.jsonl', line + '\n');
          if (row.type === 'stage') { result.stage = row; stageAt = performance.now(); }
          if (row.type === 'measurement') result.measurements.push(row.measurement);
          if (row.type === 'phase-step') result.phaseSteps.push(row.phaseStep);
          if (row.type === 'point') result.points.push(row.point);
          if (row.type === 'profile-partial') result.partial = row;
          if (row.type === 'error') { result.error = row.error; result.status = 'error'; }
          if (row.type === 'done') { done = true; result.done = row; stageAt = performance.now(); }
        } catch (e) { error = (error + String(e) + ':' + line).slice(-8000); }
      }
    });
    child.stderr!.on('data', data => { error = (error + data).slice(-8000); });
    child.on('error', e => { result.status = 'error'; result.error = String(e); finish(); });
    child.on('close', finish);
    const timer = setInterval(() => {
      const now = performance.now(), abort = control();
      const reason = abort ?? (done ? now - stageAt > 5000 ? 'shutdown-timeout' : undefined
        : timeoutReason(now - start, now - stageAt, !!result.stage, limits));
      if (reason && result.status === 'running') { result.status = reason; result.error = reason; result.interrupted = { ...result.stage, minimumMs: now - stageAt }; child.kill(); }
      else if (result.status !== 'running') child.kill();
    }, 100);
  });
}
function taskReport(job: string, data: any) {
  const comparison = data.comparison, hot = data.four.measurements.flatMap((m: any) => (m.methods ?? []).filter((n: any, i: number) => n.share >= .1 || i < 5).map((n: any) => ({ step: m.name, batch: m.batch, through: m.through, phase: m.scope.category, ...n })));
  json(join(job, 'hotspots.json'), hot);
  const stages = stageProfile(data.four.measurements);
  json(join(job, 'stage-profile.json'), stages);
  const nativeStages = stageProfile((data.four.phaseSteps ?? []).map((s: any) => ({ ...s, name: 'append' })));
  json(join(job, 'native-stage-profile.json'), { note: '原生逐公告组阶段，嵌套在父调用内，不与父步骤耗时相加。发布、续算等其余开销仍保留在父调用阶段。', stages: nativeStages, steps: data.four.phaseSteps ?? [] });
  writeFileSync(join(job, 'report.html'), html(`${data.case.id} · ${data.case.setup.module} · ${data.version}`, `<p>1号 ${data.one.status}；4号 ${data.four.status}。种子 ${data.case.seed} / ${data.case.pathSeed}。<a href="case.json">完整重放输入</a> · <a href="comparison.json">全部差异与步骤时间</a> · <a href="hotspots.json">4号细分热点</a> · <a href="stage-profile.json">阶段占比</a></p><p>联合关系按相同假设比较，所有差异待依据正向执行及规则裁定。完整原生关系和证明存于 evidence-1 / evidence-4 的 V8 gzip 文件，可用本工具 decode 命令读取。首个差异是本路径已检查点中的首次差异，未完成窗口不宣称已定位完整窗口首次错误。</p><h2>结果差异</h2>${comparison.differences.map((d: any) => `<details><summary>检查点${d.batch} 公告${d.from}–${d.through} · ${esc(d.scope.category)} · 单项${d.marginals.length} 联合${d.joint.length}</summary><pre>${esc(JSON.stringify(d, null, 2))}</pre></details>`).join('')}<h2>明显耗时差（未隔离负载）</h2><pre>${esc(JSON.stringify({ steps: comparison.timing.filter((t: any) => t.significant), methods: comparison.methodTiming.filter((t: any) => t.significant) }, null, 2))}</pre><h2>4号每阶段内主要步骤及占比</h2><pre>${esc(JSON.stringify(stages.map(s => ({ ...s, methods: s.methods.filter((m: any, i: number) => m.phaseShare >= .1 || i < 5) })), null, 2))}</pre><h2>4号主要细分步骤（前100条按独占耗时）</h2><pre>${esc(JSON.stringify(hot.sort((a: any, b: any) => b.exclusiveMs - a.exclusiveMs).slice(0, 100), null, 2))}</pre><h2>中断／错误</h2><pre>${esc(JSON.stringify([data.one, data.four].map(r => ({ status: r.status, stage: r.stage, interrupted: r.interrupted, error: r.error, stderr: r.stderr })), null, 2))}</pre>`));
  const reportFile = join(job, 'report.html');
  const nativeSection = `<h2>4号逐公告组的原生阶段</h2><p><a href="native-stage-profile.json">完整阶段细分和公告序号</a>。这是父调用内部耗时，不与父步骤相加。</p><pre>${esc(JSON.stringify(nativeStages.map(s => ({ ...s, methods: s.methods.filter((m: any, i: number) => m.phaseShare >= .1 || i < 5) })), null, 2))}</pre>`;
  writeFileSync(reportFile, readFileSync(reportFile, 'utf8').replace('<h2>结果差异', nativeSection + '<h2>结果差异'));
}
async function run(out: string) {
  const config = read(join(out, 'config.json')), lock = join(out, 'runner.lock');
  if (existsSync(lock)) { const old = read(lock); if (alive(old.pid)) throw Error('Runner already active: ' + old.pid); rmSync(lock); }
  closeSync(openSync(lock, 'wx')); json(lock, { pid: process.pid, started: new Date().toISOString() });
  const state = existsSync(join(out, 'status.json')) ? read(join(out, 'status.json')) : { activeMs: 0, nextIndex: 0, tasks: [] };
  for (const t of state.tasks) if (t.status === 'running') t.status = 'pending';
  state.pid = process.pid; state.status = 'running';
  const active = new Map<number, { task: any; promise: Promise<void>; child?: ChildProcess; abort?: string }>();
  const verified = new Set<string>(); let closing = false, last = performance.now(), pauseAt = 0, lastSave = 0;
  const controlPath = join(out, 'control.json');
  const save = () => {
    state.updatedAt = new Date().toISOString(); state.freeMemoryGiB = freemem() / GiB;
    state.active = [...active.values()].map(x => ({ index: x.task.index, version: x.task.version, pid: x.child?.pid }));
    const previousPersistence = state.persistence;
    const recovered = previousPersistence?.consecutiveFailures > 0;
    if (recovered) state.persistence = { ...state.persistence, consecutiveFailures: 0, recoveredAt: state.updatedAt };
    return tryPublish(() => { json(join(out, 'status.json'), state); report(out, config, state); }, error => {
      state.persistence = { totalFailures: (previousPersistence?.totalFailures ?? 0) + 1,
        consecutiveFailures: (previousPersistence?.consecutiveFailures ?? 0) + 1, lastFailureAt: state.updatedAt, error: String(error) };
      console.error(JSON.stringify({ type: 'publication-error', ...state.persistence, retriable: transientFileError(error) }));
      // Transient publication failures retry on the next heartbeat; permanent
      // disk failures stop dispatch and drain instead of losing an unhandled rejection.
      if (!transientFileError(error)) closing = true;
    });
  };
  process.on('SIGTERM', () => { closing = true; }); process.on('SIGINT', () => { closing = true; });
  async function execute(task: any, holder: { task: any; child?: ChildProcess; abort?: string }) {
    task.attempt = (task.attempt ?? 0) + 1;
    const job = join(out, 'tasks', String(task.index).padStart(6, '0'), `attempt-${task.attempt}`);
    task.job = relative(out, job).replaceAll('\\', '/'); mkdirSync(job, { recursive: true });
    const jobConfig = { ...config, index: task.index, version: task.version }; json(join(job, 'job.json'), jobConfig);
    const worker = join(out, 'versions', task.version, 'source/scripts/engine/solver14-parallel-worker.ts');
    const check = () => holder.abort;
    const changed = (child?: ChildProcess) => { holder.child = child; };
    const generated = await isolated(worker, ['generate', job], join(job, 'generation'), { ...config, stageMs: 30000, pathMs: 45000 }, check, changed);
    if (generated.status !== 'complete') {
      task.status = generated.status === 'paused' ? 'pending' : 'generation-' + generated.status;
      task.error = generated.error; return;
    }
    const results: Record<string, any> = {};
    for (const solver of task.index % 2 ? ['4', '1'] : ['1', '4']) {
      if (check()) break;
      results[solver] = await isolated(worker, ['solve', job, solver], join(job, 'solver-' + solver), config, check, changed);
    }
    if (check()) { task.status = check() === 'memory-pressure' && task.attempt >= 3 ? 'memory-unresolved' : 'pending'; task.interruption = check(); return; }
    const one = results['1'], four = results['4'], c = read(join(job, 'case.json'));
    const comparison = compareRuns(one, four);
    json(join(job, 'comparison.json'), comparison); taskReport(job, { case: c, one, four, comparison, version: task.version });
    task.status = 'complete'; task.summary = { id: c.id, module: c.setup.module, version: task.version, one: one.status, four: four.status,
      differences: comparison.differences.length, joint: comparison.differences.reduce((n: number, d: any) => n + d.joint.length + (d.plotBranches.only1?.length ?? 0) + (d.plotBranches.only4?.length ?? 0), 0),
      slow: comparison.timing.filter((t: any) => t.significant).length,
      truth: comparison.differences.some((d: any) => d.truth1.length || d.truth4.length), report: task.job + '/report.html' };
    appendFileSync(join(out, 'completed.jsonl'), JSON.stringify({ at: new Date().toISOString(), index: task.index, ...task.summary }) + '\n');
  }
  try {
    while (true) {
      const now = performance.now(), mode = existsSync(controlPath) ? read(controlPath).mode : 'running';
      if (state.status === 'running') state.activeMs += now - last; last = now;
      const budgetDone = state.activeMs >= config.hours * 3600000;
      if (mode !== 'running' || closing || budgetDone) {
        state.status = budgetDone ? 'complete' : closing || mode === 'stop' ? 'stopped' : 'paused';
        if (!pauseAt) pauseAt = now;
        if (now - pauseAt >= 20000 || closing || budgetDone) for (const h of active.values()) h.abort = budgetDone ? 'budget-complete' : 'paused';
      } else { state.status = 'running'; pauseAt = 0; }
      if (freemem() < .5 * GiB && active.size) [...active.values()].at(-1)!.abort = 'memory-pressure';
      if (now - lastSave >= 3000) {
        const disk = statfsSync(out); if (disk.bavail * disk.bsize < 2 * GiB) json(controlPath, { mode: 'paused', reason: 'disk reserve below 2GiB' });
        save(); lastSave = now;
      }
      if (state.status === 'running' && active.size < config.workers && freemem() > (active.size ? 1.25 : 1) * GiB) {
        const pending = state.tasks.find((t: any) => t.status === 'pending' && !active.has(t.index));
        if (pending || config.maxPaths == null || state.nextIndex < config.maxPaths) {
          const version = read(join(out, 'config.json')).activeVersion;
          if (!verified.has(version)) { verifyFrozen(join(out, 'versions', version)); verified.add(version); }
          const task = pending ?? { index: state.nextIndex++, version, status: 'pending' };
          if (!pending) state.tasks.push(task);
          task.status = 'running';
          const holder: any = { task }; active.set(task.index, holder); save();
          holder.promise = execute(task, holder).catch(e => { task.status = 'harness-error'; task.error = String(e?.stack ?? e); })
            .finally(() => { active.delete(task.index); save(); });
        } else if (!active.size) { state.status = 'complete'; break; }
      }
      if (['complete', 'stopped'].includes(state.status) && !active.size) break;
      await wait(500);
    }
  } finally {
    for (const h of active.values()) { h.abort = 'paused'; h.child?.kill(); }
    await Promise.allSettled([...active.values()].map(h => h.promise)); save();
    if (existsSync(lock) && read(lock).pid === process.pid) rmSync(lock);
  }
}
async function main() {
  const [command, directory, ...args] = process.argv.slice(2), out = resolve(directory ?? '.');
  const option = (key: string, fallback: string) => args.includes(key) ? args[args.indexOf(key) + 1]! : fallback;
  if (command === 'prepare') {
    if (existsSync(join(out, 'config.json'))) throw Error('Campaign already exists');
    mkdirSync(out, { recursive: true });
    const config = { hours: Number(option('--hours', '24')), workers: Number(option('--workers', String(cpus().length))),
      seed: Number(option('--seed', '20261205')), stageMs: 15000, pathMs: 180000, startupMs: 30000, heapMb: 768,
      slices: 1, refineWork: 128, instrument: true, maxPaths: args.includes('--max-paths') ? Number(option('--max-paths', '')) : null,
      activeVersion: 'v0001', totalMemory: totalmem(), cpu: cpus()[0]?.model, createdAt: new Date().toISOString() };
    if (![config.hours, config.workers].every(n => Number.isFinite(n) && n > 0)) throw Error('Invalid limits');
    freeze(out, config.activeVersion); json(join(out, 'config.json'), config); json(join(out, 'control.json'), { mode: 'running' });
    json(join(out, 'issues.json'), { reviews: [], issues: [], policy: '短时无法解决记录，未经事实及正向执行裁定的差异保持未确认。' });
    report(out, config, { status: 'prepared', activeMs: 0, tasks: [] }); console.log(JSON.stringify({ prepared: out, config }));
  } else if (command === 'run') await run(out);
  else if (command === 'pause' || command === 'resume' || command === 'stop') { json(join(out, 'control.json'), { mode: command === 'resume' ? 'running' : command === 'pause' ? 'paused' : 'stop', at: new Date().toISOString() }); console.log(command); }
  else if (command === 'status') {
    const state = read(join(out, 'status.json')); console.log(JSON.stringify({ ...state, tasks: undefined, totalTasks: state.tasks.length, totals: read(join(out, 'totals.json')) }, null, 2));
  } else if (command === 'snapshot') {
    const state = read(join(out, 'status.json')); if (state.status !== 'paused' || state.active.length) throw Error('Pause and drain before activating a version');
    const config = read(join(out, 'config.json')), name = 'v' + String(readdirSync(join(out, 'versions')).length + 1).padStart(4, '0');
    freeze(out, name); config.activeVersion = name; json(join(out, 'config.json'), config); console.log(name);
  } else if (command === 'replay') {
    const state = read(join(out, 'status.json')), task = state.tasks.find((t: any) => t.index === Number(option('--task', '0')));
    if (!task?.job) throw Error('Unknown saved task');
    const version = option('--version', task.version), source = join(out, 'versions', version); verifyFrozen(source);
    const job = join(out, 'replays', `${task.index}-${version}-${Date.now()}`); mkdirSync(job, { recursive: true });
    const config = { ...read(join(out, task.job, 'job.json')), instrument: !args.includes('--plain') };
    json(join(job, 'job.json'), config); copyFileSync(join(out, task.job, 'case.json'), join(job, 'case.json'));
    const worker = join(source, 'source/scripts/engine/solver14-parallel-worker.ts'), results: Record<string, any> = {};
    for (const solver of ['1', '4']) results[solver] = await isolated(worker, ['solve', job, solver], join(job, 'solver-' + solver), config, () => undefined);
    const comparison = compareRuns(results['1'], results['4']); json(join(job, 'comparison.json'), comparison);
    taskReport(job, { case: read(join(job, 'case.json')), one: results['1'], four: results['4'], comparison, version });
    const changes = ['1', '4'].map(solver => {
      const old = JSON.parse(gunzipSync(readFileSync(join(out, task.job, 'solver-' + solver + '.json.gz'))).toString());
      return { solver, before: old.status, after: results[solver].status, points: old.points.map((p: any) => {
        const after = results[solver].points.find((q: any) => q.batch === p.batch && q.refined === p.refined);
        return { batch: p.batch, through: p.through, refined: p.refined, missing: !after,
          changed: after ? Object.keys(p.digests).filter(k => p.digests[k] !== after.digests[k]) : [],
          beforeEvidence: join(out, task.job, p.evidence), afterEvidence: after ? join(job, after.evidence) : undefined };
      }), newPoints: results[solver].points.filter((p: any) => !old.points.some((q: any) => q.batch === p.batch && q.refined === p.refined)).map((p: any) => ({ batch: p.batch, through: p.through, refined: p.refined })) };
    });
    json(join(job, 'before-after.json'), { sourceBefore: task.version, sourceAfter: version, inputSha256: sha(readFileSync(join(job, 'case.json'))), changes });
    console.log(JSON.stringify({ replay: job, statuses: [results['1'].status, results['4'].status], changedPoints: changes.map(c => ({ solver: c.solver, changed: c.points.filter((p: any) => p.missing || p.changed.length).length, newPoints: c.newPoints.length })) }));
  } else if (command === 'decode') {
    const data = deserialize(gunzipSync(readFileSync(out)));
    // Preserve graph identities in readable JSON; expanding shared proofs can be exponential.
    const seen = new Map<object, number>(); let next = 1;
    const graph = (x: any): any => {
      if (!x || typeof x !== 'object') return x;
      if (seen.has(x)) return { $ref: seen.get(x) };
      const id = next++; seen.set(x, id);
      return Array.isArray(x) ? { $id: id, values: x.map(graph) } : { $id: id, ...Object.fromEntries(Object.entries(x).map(([k, v]) => [k, graph(v)])) };
    };
    const target = args[0] ? resolve(args[0]) : out + '.json'; json(target, graph(data)); console.log(target);
  } else console.log('prepare|run|pause|resume|stop|status|snapshot <campaign-dir>; replay <campaign-dir> --task N [--version v0001] [--plain]; decode <evidence.v8.gz> [output.json]');
}
if (resolve(process.argv[1] ?? '') === here) main().catch(e => { console.error(e); process.exitCode = 1; });
