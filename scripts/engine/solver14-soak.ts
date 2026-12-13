import { spawn } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { compare, type Run } from './solver14-campaign.js';
import type { Measurement } from './solver14-soak-worker.js';
import type { CampaignCase } from './solver14-cases.js';

export interface MeasuredRun extends Run {
  measurements: Measurement[];
  joint?: { through: number; result: string; firstDeviationKnown: boolean };
  maxRssKb?: number;
  doneElapsedMs?: number;
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const json = (path: string, value: unknown) => {
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2));
  renameSync(path + '.tmp', path);
};
const html = (value: unknown) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const localTime = (ms: number) =>
  new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const key = (m: Pick<Measurement, 'name' | 'through' | 'refined'>) =>
  `${m.name}:${m.through}:${m.refined}`;

export function generationOutcomes(stops: readonly { generated: { status: string } }[]) {
  return {
    generationFailures: stops.filter(s => !['complete', 'deadline'].includes(s.generated.status)).length,
    generationDeadlineStops: stops.filter(s => s.generated.status === 'deadline').length,
  };
}

/** Serial child isolation also bounds synchronous solver work. A received done
 * event cannot be overwritten by the solve watchdog while the process exits. */
export function runProcess(
  args: string[],
  solver: string,
  mode: string,
  budgets: Run['budgets'],
  deadline: number,
): Promise<MeasuredRun> {
  return new Promise((resolveRun) => {
    const start = performance.now();
    const result: MeasuredRun = {
      solver,
      status: 'running',
      mode,
      durationMs: 0,
      budgets,
      stages: [],
      checkpoints: [],
      measurements: [],
    };
    const child = spawn(process.execPath, args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffer = '',
      stderr = '',
      progress = performance.now(),
      doneAt: number | undefined,
      finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      result.durationMs = performance.now() - start;
      resolveRun(result);
    };
    child.stdout.on('data', (data) => {
      buffer += String(data);
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        try {
          const m = JSON.parse(line);
          if (m.type === 'stage') {
            result.stage = { name: m.name, through: m.through };
            progress = performance.now();
          }
          if (m.type === 'measurement') {
            result.measurements.push(m.measurement);
            result.stages.push({
              name: m.measurement.name,
              through: m.measurement.through,
              ms: m.measurement.ms,
            });
            progress = performance.now();
          }
          if (m.type === 'checkpoint') result.checkpoints.push(m.checkpoint);
          if (m.type === 'joint') {
            result.joint = m;
            if (m.result === 'excluded')
              result.checkpoints.at(-1)?.truthExcluded.push('terminal-joint-witness');
          }
          if (m.type === 'done' && result.status === 'running') {
            doneAt = performance.now();
            result.status = 'complete';
            result.doneElapsedMs = m.elapsedMs;
            result.maxRssKb = m.maxRssKb;
          }
          if (m.type === 'error' && result.status === 'running') {
            result.status = 'error';
            result.error = m.error;
          }
        } catch {
          stderr = (stderr + line + '\n').slice(-6000);
        }
      }
    });
    child.stderr.on('data', (data) => {
      stderr = (stderr + String(data)).slice(-6000);
    });
    child.on('error', (error) => {
      result.status = 'error';
      result.error = String(error);
      finish();
    });
    child.on('close', (code) => {
      if (result.status === 'running' || (result.status === 'complete' && code !== 0)) {
        result.status = 'error';
        result.error ??= `exit ${code}: ${stderr}`;
      }
      finish();
    });
    const timer = setInterval(() => {
      const now = performance.now();
      if (doneAt !== undefined) {
        if (now - doneAt > 5000) {
          result.status = 'error';
          result.error = 'shutdown exceeded 5000 ms after done';
          child.kill();
        }
        return;
      }
      if (result.status !== 'running') {
        child.kill();
        return;
      }
      if (Date.now() >= deadline) {
        result.status = 'deadline';
        result.error = 'campaign duration reached';
        child.kill();
      } else if (
        (result.stage && now - progress > budgets.perStageMs) ||
        now - start > budgets.perPathMs
      ) {
        result.status = 'timeout';
        result.error =
          result.stage && now - progress > budgets.perStageMs
            ? `stage exceeded ${budgets.perStageMs} ms`
            : `path exceeded ${budgets.perPathMs} ms`;
        child.kill();
      }
    }, 100);
  });
}

export function comparePerformance(one: MeasuredRun, four: MeasuredRun) {
  const common = new Set(
    one.checkpoints
      .filter((a) =>
        four.checkpoints.some((b) => a.through === b.through && !!a.refined === !!b.refined),
      )
      .map((c) => `${c.through}:${!!c.refined}`),
  );
  const b = new Map(four.measurements.map((m) => [key(m), m]));
  return one.measurements.flatMap((a) => {
    const other = b.get(key(a));
    if (
      !other ||
      !common.has(`${a.through}:${a.refined}`) ||
      !['construct', 'append-local', 'snapshot', 'bounded-refinement'].includes(a.name)
    )
      return [];
    const slower = a.ms >= other.ms ? '1' : '4',
      fast = Math.min(a.ms, other.ms),
      slow = Math.max(a.ms, other.ms);
    return [
      {
        name: a.name,
        through: a.through,
        refined: a.refined,
        oneMs: a.ms,
        fourMs: other.ms,
        oneCpuMs: a.cpuMs,
        fourCpuMs: other.cpuMs,
        slower,
        ratio: slow / Math.max(fast, 0.001),
        deltaMs: slow - fast,
        significant: slow >= fast * 2 && slow - fast >= 100,
      },
    ];
  });
}
export const percentile = (values: number[], q: number) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
};
export function evidenceThrough(truth: (number | undefined)[], other: (number | undefined)[], length: number) {
  const correctness = truth.filter((n): n is number => n !== undefined);
  const candidates = correctness.length ? correctness : other.filter((n): n is number => n !== undefined);
  return Math.min(...candidates, length);
}

function prepare(out: string) {
  if (existsSync(join(out, 'source')))
    throw Error('Refusing to overwrite an existing source snapshot');
  mkdirSync(out, { recursive: true });
  const files: { path: string; sha256: string }[] = [];
  const copy = (path: string) => {
    const target = join(out, 'source', path);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, path), target);
    files.push({ path, sha256: hash(readFileSync(target)) });
  };
  const walk = (path: string) => {
    for (const e of readdirSync(join(root, path), { withFileTypes: true })) {
      const p = join(path, e.name);
      if (e.isDirectory()) walk(p);
      else copy(p);
    }
  };
  for (const pkg of ['engine', 'contracts', 'content']) {
    walk(`packages/${pkg}/src`);
    copy(`packages/${pkg}/package.json`);
    const manifest = JSON.parse(readFileSync(join(root, 'packages', pkg, 'package.json'), 'utf8'));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith('@tragedy/'))
        throw Error('Snapshot workspace dependency needs explicit frozen mapping');
      const installed = realpathSync(join(root, 'packages', pkg, 'node_modules', dependency));
      const target = join(out, 'source', 'packages', pkg, 'node_modules', dependency);
      const copyDependency = (source: string, destination: string) => {
        mkdirSync(destination, { recursive: true });
        for (const entry of readdirSync(source, { withFileTypes: true })) {
          const from = join(source, entry.name),
            to = join(destination, entry.name);
          if (entry.isDirectory()) copyDependency(from, to);
          else copyFileSync(from, to);
        }
      };
      copyDependency(installed, target);
    }
  }
  for (const file of [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.base.json',
    'scripts/comprehensive/random-choices.ts',
    ...[
      'solver14-soak.ts',
      'solver14-soak-worker.ts',
      'solver14-cases.ts',
      'solver14-worker.ts',
      'solver14-campaign.ts',
    ].map((n) => 'scripts/engine/' + n),
  ])
    copy(file);
  json(join(out, 'source-fingerprint.json'), {
    createdAt: new Date().toISOString(),
    files,
    node: process.version,
    platform: process.platform,
    os: release(),
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    totalMemory: totalmem(),
  });
  console.log(JSON.stringify({ prepared: out, files: files.length }));
}

type Row = {
  version: string;
  id: string;
  module: string;
  anniversary: boolean;
  seed: number;
  pathSeed: number;
  mode: string;
  observations: number;
  one: string;
  four: string;
  through1: number;
  through4: number;
  differences: number;
  witnessed: number;
  truth1?: number;
  truth4?: number;
  core1: number;
  core4: number;
  fullCore: boolean;
  largeSpeedGaps: number;
};
async function run(out: string, hours: number, maxCases: number) {
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isSafeInteger(maxCases) || maxCases <= 0)
    throw Error('Invalid duration/case limit');
  if (!existsSync(join(out, 'source-fingerprint.json')) || existsSync(join(out, 'status.json')))
    throw Error('Prepare a fresh snapshot/output directory first');
  if (resolve(root) !== resolve(out, 'source')) throw Error('Run from the frozen source copy');
  const manifest = JSON.parse(readFileSync(join(out, 'source-fingerprint.json'), 'utf8'));
  for (const file of manifest.files)
    if (hash(readFileSync(join(root, file.path))) !== file.sha256)
      throw Error('Frozen source changed: ' + file.path);
  for (const dir of ['cases', 'results', 'issues']) mkdirSync(join(out, dir), { recursive: true });
  const start = Date.now(),
    deadline = start + hours * 3600000;
  let worker = join(root, 'scripts/engine/solver14-soak-worker.ts'), version = 'v1';
  const versions = [{ version, at: new Date(start).toISOString(), fingerprint: 'source-fingerprint.json' }];
  const live = process.env.SOLVER14_LIVE === '1';
  // Keep this particular run awake without changing Windows power settings.
  // The OS releases the execution request when this child exits.
  const awakeScript = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class RunAwake { [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags); }'; [RunAwake]::SetThreadExecutionState([uint32]2147483649) | Out-Null; while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 15 }`;
  const awake = live && process.platform === 'win32' ? spawn('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(awakeScript, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: 'ignore' }) : undefined;
  awake?.on('error', error => appendFileSync(join(out, 'monitor-events.jsonl'), JSON.stringify({ at: new Date().toISOString(), warning: 'awake helper failed', error: String(error) }) + '\n'));
  // Frozen worker revisions change only between scripts, never between the
  // solvers or the three paths of one script. Activation follows external checks.
  function activate() {
    const path = join(out, 'activate-version.json');
    if (!live || !existsSync(path)) return;
    const next = JSON.parse(readFileSync(path, 'utf8'));
    if (next.version === version) return;
    if (!/^v(?:[2-9]|[1-9][0-9]+)$/.test(next.version) || !next.validation || next.approved !== true)
      throw Error('Version activation requires a named validated revision');
    const folder = resolve(out, 'versions', next.version), inside = relative(resolve(out, 'versions'), folder);
    if (inside.startsWith('..') || isAbsolute(inside)) throw Error('Invalid revision path');
    const fingerprint = JSON.parse(readFileSync(join(folder, 'source-fingerprint.json'), 'utf8'));
    for (const file of fingerprint.files) {
      const target = resolve(folder, 'source', file.path), local = relative(resolve(folder, 'source'), target);
      if (local.startsWith('..') || isAbsolute(local) || hash(readFileSync(target)) !== file.sha256)
        throw Error('Frozen revision changed: ' + file.path);
    }
    version = next.version;
    worker = join(folder, 'source/scripts/engine/solver14-soak-worker.ts');
    versions.push({ version, at: new Date().toISOString(), fingerprint: `versions/${version}/source-fingerprint.json` });
    appendFileSync(join(out, 'version-events.jsonl'), JSON.stringify({ ...next, at: new Date().toISOString() }) + '\n');
  }
  const rows: Row[] = [],
    stages: (ReturnType<typeof comparePerformance>[number] & {
      id: string;
      module: string;
      mode: string;
    })[] = [];
  const generations: { request: unknown; generated: MeasuredRun }[] = [],
    setupHashes = new Set<string>(),
    pathHashes = new Set<string>();
  const budgets = { perStageMs: 15000, perPathMs: 60000 };
  let status = 'running',
    active: unknown = null,
    fatal: string | undefined;
  function report() {
    const end = Date.now(),
      byStage = [...new Set(stages.map((s) => `${s.module}/${s.mode}/${s.name}`))].map((group) => {
        const samples = stages.filter((s) => `${s.module}/${s.mode}/${s.name}` === group);
        return {
          group,
          samples: samples.length,
          oneP50: percentile(
            samples.map((s) => s.oneMs),
            0.5,
          ),
          fourP50: percentile(
            samples.map((s) => s.fourMs),
            0.5,
          ),
          oneP95: percentile(
            samples.map((s) => s.oneMs),
            0.95,
          ),
          fourP95: percentile(
            samples.map((s) => s.fourMs),
            0.95,
          ),
        };
      });
    const large = stages.filter((s) => s.significant).sort((a, b) => b.deltaMs - a.deltaMs);
    const summary = {
      status,
      pid: process.pid,
      startedAt: new Date(start).toISOString(),
      plannedEndAt: new Date(deadline).toISOString(),
      updatedAt: new Date(end).toISOString(),
      elapsedMs: end - start,
      requestedHours: hours,
      live,
      versions,
      active,
      fatal,
      budgets,
      paths: rows.length,
      distinctSetups: setupHashes.size,
      distinctPaths: pathHashes.size,
      ...generationOutcomes(generations),
      completed1: rows.filter((r) => r.one === 'complete').length,
      completed4: rows.filter((r) => r.four === 'complete').length,
      timeouts1: rows.filter((r) => r.one === 'timeout').length,
      timeouts4: rows.filter((r) => r.four === 'timeout').length,
      witnessRejections: rows.filter((r) => r.truth1 !== undefined || r.truth4 !== undefined)
        .length,
      stages: byStage,
      pathsSummary: rows,
    };
    json(join(out, 'status.json'), { ...summary, stages: undefined, pathsSummary: undefined });
    json(join(out, 'summary.json'), summary);
    const table = rows
      .map(
        (r) =>
          `<tr><td><a href="cases/${r.id}.json">${r.id}</a></td><td>${r.version} / ${r.module}${r.anniversary ? ' 周年' : ''} / ${r.mode}</td><td>${r.one} / ${r.four}</td><td>${r.through1} / ${r.through4} / ${r.observations}</td><td>${r.core1.toFixed(1)} / ${r.core4.toFixed(1)}${r.fullCore ? '' : '（共有前缀）'}</td><td>${r.differences} / ${r.truth1 ?? '—'} / ${r.truth4 ?? '—'}</td><td><a href="results/${r.id}.json.gz">全部记录</a>${r.differences || r.truth1 !== undefined || r.truth4 !== undefined || r.one !== 'complete' || r.four !== 'complete' || r.largeSpeedGaps ? ` · <a href="issues/${r.id}.json">差异与证据</a>` : ''}</td></tr>`,
      )
      .join('');
    const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>求解器1 × 4 八小时交叉与性能测试</title><style>body{font:15px/1.65 system-ui;margin:28px;color:#182638;background:#f5f7fa}main{max-width:1500px;margin:auto}table{border-collapse:collapse;background:white;width:100%;font-size:13px}td,th{border:1px solid #ccd5df;padding:7px;text-align:left}section{background:white;padding:20px;margin:16px 0;overflow:auto}h1{font-size:26px}.note{border-left:4px solid #267e65}a{color:#135eae}code{overflow-wrap:anywhere}</style><main><h1>求解器1 × 4：随机交叉与性能测试</h1><section class="note"><b>状态：${html(status)}</b><p>开始：${localTime(start)}；计划结束：${localTime(deadline)}（北京时间）。更新：${localTime(end)}。已运行 ${((end - start) / 3600000).toFixed(3)} 小时；请求 ${hours} 小时。</p><p>${rows.length} 条路径；${setupHashes.size} 个不同剧本；${pathHashes.size} 条不同公开历史。完成：1号 ${summary.completed1}，4号 ${summary.completed4}；超时：1号 ${summary.timeouts1}，4号 ${summary.timeouts4}。真实剧本被排除：${summary.witnessRejections} 条。生成失败：${summary.generationFailures}；正常截止生成：${summary.generationDeadlineStops}。${fatal ? html(fatal) : ''}</p><p>当前：${html(JSON.stringify(active))}。本页可直接双击；运行中刷新页面查看最新落盘结果。${live ? '问题先保存证据并核查；修复通过回归后才切换冻结版本。转校生、神灵登场问题仅记录。版本：' + html(version) + '。' : '全部问题仅记录，测试不修改求解器或规则。'}</p></section><section><h2>测试口径</h2><p>冻结源码；同一完整公开角色名单、完整模组规则域、相同公告组与检查点。双方串行运行并交替先后顺序；一半路径逐组输入，一半按关键窗口输入。FS、BTX、MC、MZ 标准及周年随机抽样；每个随机剧本生成3条独立种子路径，正向回放校验后才比较。沿用现有生成器：2轮回、3天、3–7个基础角色及可选模仿犯，偏重登场、领地、复制变换；跳过配对副线，不宣称覆盖全部剧本或机制。</p><p>构造、追加求解、快照、细化分别测量壁钟与CPU时间。主耗时列为构造＋共有检查点追加耗时，单位毫秒；编译、进程启动及终点真实联合候选核验另存，不混入求解速度。只有共同完成的检查点才配对；未完成路径、超时和活动截止均明确标记。显著差异门槛：同阶段慢方≥快方2倍且差≥100ms；属于单次配对观察，非统计显著性或跨机器基准。</p><p>追加阶段均使用局部求解，4号原生搜索预算为0，与现有UI一致。最终细化：1号150ms软预算／2000工作量，4号128原生工作量，工作量单位不同，细化耗时单列，不视作等量搜索。未穷尽时的候选差异仅为待核验；1号exact也不等于完整联合解集穷尽。终点联合拒绝不能直接宣称首次偏离时点，需按保存的种子和前缀另行定位。</p><p>阶段硬限15秒、每求解器每路径60秒。定时截止的最后一条记录标为deadline，不归咎于求解器。<a href="source-fingerprint.json">源码与机器信息</a> · <a href="summary.json">完整汇总</a> · <a href="findings.jsonl">问题日志</a> · <a href="generation-failures.jsonl">生成失败</a></p></section><section><h2>分阶段性能（毫秒）</h2><table><tr><th>模组／模式／阶段</th><th>配对数</th><th>1号 p50 / p95</th><th>4号 p50 / p95</th></tr>${byStage.map((s) => `<tr><td>${s.group}</td><td>${s.samples}</td><td>${s.oneP50?.toFixed(2)} / ${s.oneP95?.toFixed(2)}</td><td>${s.fourP50?.toFixed(2)} / ${s.fourP95?.toFixed(2)}</td></tr>`).join('')}</table></section><section><h2>明显速度差异（差值最大的前100处，共${large.length}处）</h2><table><tr><th>用例／记录</th><th>阶段</th><th>1号 / 4号 ms</th><th>慢方／倍数</th></tr>${large
      .slice(0, 100)
      .map(
        (s) =>
          `<tr><td><a href="issues/${s.id}.json">${s.id} @ ${s.through}</a></td><td>${s.name}</td><td>${s.oneMs.toFixed(2)} / ${s.fourMs.toFixed(2)}</td><td>${s.slower}号 / ${s.ratio.toFixed(2)}</td></tr>`,
      )
      .join(
        '',
      )}</table></section><section><h2>逐路径结果</h2><table><tr><th>路径</th><th>范围</th><th>状态 1 / 4</th><th>已至1 / 已至4 / 总记录</th><th>共有前缀主耗时 1 / 4 ms</th><th>候选差异数 / 首次观测误排1 / 4</th><th>记录</th></tr>${table}</table></section></main></html>`;
    writeFileSync(join(out, 'report.html.tmp'), page);
    renameSync(join(out, 'report.html.tmp'), join(out, 'report.html'));
  }
  for (const file of ['findings.jsonl', 'generation-failures.jsonl'])
    writeFileSync(join(out, file), '');
  report();
  const heartbeat = setInterval(() => {
    json(join(out, 'heartbeat.json'), { pid: process.pid, at: new Date().toISOString(), active });
  }, 5000);
  let seed = 0,
    module = 'FS',
    anniversary = false,
    theme = 0;
  try {
    for (let n = 0; n < maxCases && Date.now() < deadline; n++) {
      const path = n % 3,
        script = Math.floor(n / 3);
      if (path === 0) {
        activate();
        seed = randomInt(1, 0x7fffffff);
        module = ['FS', 'BTX', 'MC', 'MZ'][randomInt(4)]!;
        anniversary = !!randomInt(2);
        theme = randomInt(3);
      }
      const id = `s${script}-p${path}`,
        file = join(out, 'cases', id + '.json'),
        // Each input mode sees both solver orders, avoiding a mode/order confound.
        mode = Math.floor(n / 2) % 2 ? 'windows' : 'incremental';
      const request = { id, script, module, anniversary, seed, path, theme, mode, version };
      active = { ...request, stage: 'generate-and-replay' };
      report();
      const generated = await runProcess(
        [
          '--import',
          'tsx',
          worker,
          'generate',
          file,
          String(script),
          module,
          String(anniversary),
          String(seed),
          String(path),
          String(theme),
        ],
        'generation',
        mode,
        { perStageMs: 30000, perPathMs: 35000 },
        deadline,
      );
      if (generated.status !== 'complete') {
        generations.push({ request, generated });
        appendFileSync(
          join(out, 'generation-failures.jsonl'),
          JSON.stringify({ request, generated }) + '\n',
        );
        report();
        continue;
      }
      const c = JSON.parse(readFileSync(file, 'utf8')) as CampaignCase;
      setupHashes.add(hash(JSON.stringify(c.setup)));
      pathHashes.add(hash(JSON.stringify(c.history)));
      const runs = new Map<string, MeasuredRun>();
      for (const solver of n % 2 ? ['4', '1'] : ['1', '4']) {
        active = { id, stage: 'solve', solver, mode };
        report();
        runs.set(
          solver,
          await runProcess(
            ['--import', 'tsx', worker, 'solve', file, solver, mode],
            solver,
            mode,
            budgets,
            deadline,
          ),
        );
      }
      const one = runs.get('1')!,
        four = runs.get('4')!,
        comparison = compare(one, four),
        speed = comparePerformance(one, four);
      const core = speed.filter((s) => ['construct', 'append-local'].includes(s.name));
      const row: Row = {
        version,
        id,
        module,
        anniversary,
        seed,
        pathSeed: c.pathSeed,
        mode,
        observations: c.history.length,
        one: one.status,
        four: four.status,
        through1: one.checkpoints.at(-1)?.through ?? 0,
        through4: four.checkpoints.at(-1)?.through ?? 0,
        differences: comparison.different,
        witnessed: comparison.witnessedConflict,
        truth1: comparison.firstTruthExclusion1?.through,
        truth4: comparison.firstTruthExclusion4?.through,
        core1: core.reduce((sum, s) => sum + s.oneMs, 0),
        core4: core.reduce((sum, s) => sum + s.fourMs, 0),
        fullCore:
          one.checkpoints.some((p) => p.through === c.history.length) &&
          four.checkpoints.some((p) => p.through === c.history.length),
        largeSpeedGaps: speed.filter((s) => s.significant).length,
      };
      rows.push(row);
      stages.push(
        ...speed.map((s) => ({
          ...s,
          id,
          module: version + '/' + module + (anniversary ? '-anniversary' : ''),
          mode,
        })),
      );
      writeFileSync(
        join(out, 'results', id + '.json.gz'),
        gzipSync(JSON.stringify({ request, one, four, comparison, speed })),
      );
      if (
        row.differences ||
        row.truth1 !== undefined ||
        row.truth4 !== undefined ||
        one.status !== 'complete' ||
        four.status !== 'complete' ||
        row.largeSpeedGaps
      ) {
        const firstSpeed = speed
          .filter((s) => s.significant)
          .sort((a, b) => a.through - b.through)[0];
        const through = evidenceThrough([row.truth1, row.truth4], [
            comparison.discrepancies[0]?.through,
            one.status === 'timeout' ? one.stage?.through : undefined,
            four.status === 'timeout' ? four.stage?.through : undefined,
          ], c.history.length);
        const issue = {
          ...row,
          firstObservedThrough: through,
          firstObservedKind: row.truth1 !== undefined || row.truth4 !== undefined ? 'correctness' : comparison.discrepancies.length ? 'candidate-difference' : 'runtime',
          observation: c.history[through - 1],
          firstComparedDifference: comparison.discrepancies[0],
          firstPerformanceDifference: firstSpeed && {
            ...firstSpeed,
            observation: c.history[firstSpeed.through - 1],
          },
          firstTruthExclusion1: comparison.firstTruthExclusion1,
          firstTruthExclusion4: comparison.firstTruthExclusion4,
          joint1: one.joint,
          joint4: four.joint,
          timeout1: { stage: one.stage, error: one.error },
          timeout4: { stage: four.stage, error: four.error },
          significantSpeedDifferences: speed.filter((s) => s.significant),
          reproduction: {
            seed,
            pathSeed: c.pathSeed,
            caseFile: `cases/${id}.json`,
            fullModule: true,
            source: versions.find(v => v.version === version)!.fingerprint,
          },
          publicPrefix: c.history.slice(0, through),
          expected:
            'The forward-replayed actual joint configuration must remain possible; incomplete candidate differences require diagnosis.',
          actualConfiguration: c.setup,
          action: live ? 'recorded; external diagnosis and validated revision activation permitted; arrival changes excluded' : 'recorded-only; no solver/rule changes during this campaign',
        };
        json(join(out, 'issues', id + '.json'), issue);
        appendFileSync(join(out, 'findings.jsonl'), JSON.stringify(row) + '\n');
      }
      report();
      console.log(JSON.stringify(row));
    }
    status = Date.now() >= deadline ? 'completed-duration' : 'completed-sample-limit';
  } catch (error) {
    status = 'error';
    fatal = String((error as Error).stack ?? error);
  } finally {
    clearInterval(heartbeat);
    awake?.kill();
    active = null;
    report();
  }
  if (fatal) process.exitCode = 1;
}
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-soak.ts')) {
  const out = resolve(process.argv[3] ?? 'products/engine/solver14-soak-20261203');
  if (process.argv[2] === 'prepare') prepare(out);
  else if (process.argv[2] === 'run')
    run(
      out,
      Number(process.argv[4] ?? 8),
      Number(process.argv[5] ?? Number.MAX_SAFE_INTEGER),
    ).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  else throw Error('Use prepare <output> or run <output> [hours=8] [maxCases]');
}
