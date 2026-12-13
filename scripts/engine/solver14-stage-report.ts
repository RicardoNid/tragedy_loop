/** Read-only analysis of frozen solver14 campaigns. Timing attribution describes
 * the input that triggered a call, not exclusive CPU time inside that phase. */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Observation } from '../../packages/contracts/src/game.js';
import type { CampaignCase } from './solver14-cases.js';
import type { MeasuredRun } from './solver14-soak.js';
import type { Measurement } from './solver14-soak-worker.js';

// A supplemental path may use another generation seed with an unchanged setup.
// Count the existing script configuration once; path seeds remain independent.
const orderedConfiguration = (value: unknown): unknown => Array.isArray(value)
  ? value.map(orderedConfiguration)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => [k, orderedConfiguration(v)]))
    : value;
export const scriptConfigurationKey = (
  version: string,
  c: Pick<CampaignCase, 'script' | 'setup'>,
) => `${version}:${c.script}:${createHash('sha256').update(JSON.stringify(orderedConfiguration(c.setup))).digest('hex')}`;

export const phases = {
  'loop-start': '轮回开始',
  'card-resolution': '卡牌结算',
  'mastermind-abilities': '剧作家能力',
  'protagonist-abilities': '主人公能力',
  incident: '事件',
  'day-end': '回合结束',
  'loop-end': '轮回结束',
} as const;
type Window = { loop: number; day: number; phase: string };
type Scope = {
  category: string;
  attribution: 'input-window' | 'mixed-input' | 'whole-history' | 'initialization' | 'other';
  from: number;
  through: number;
  windows: Window[];
  transitions: { sequence: number; from: Window; to: Window; interrupted: boolean }[];
};
export type TimedStep = Measurement & Scope & { key: string; checkpointComplete: boolean };
export type InterruptedStep = Scope & {
  name: string;
  status: string;
  error?: string;
  durationMs: null;
  minimumMs: number | null;
};
const windowKey = (w: Window) => `${w.loop}/${w.day}/${w.phase}`;
const observationWindow = (o: Observation): Window => ({
  loop: o.completion?.loop ?? o.loop,
  day: o.completion?.day ?? o.day,
  phase: o.completion?.phase ?? o.phase,
});

export function inputScope(history: Observation[], from: number, through: number): Scope {
  const observations = history.slice(from, through);
  const windows = [
    ...new Map(
      observations.map((o) => {
        const w = observationWindow(o);
        return [windowKey(w), w] as const;
      }),
    ).values(),
  ];
  return {
    category: windows.length === 1 ? windows[0]!.phase : windows.length ? 'mixed' : 'unknown',
    attribution: windows.length === 1 ? 'input-window' : windows.length ? 'mixed-input' : 'other',
    from,
    through,
    windows,
    transitions: observations
      .filter((o) => o.completion)
      .map((o) => ({
        sequence: o.sequence,
        from: observationWindow(o),
        to: { loop: o.loop, day: o.day, phase: o.phase },
        interrupted: o.completion!.interrupted,
      })),
  };
}

function scopeFor(history: Observation[], name: string, from: number, through: number): Scope {
  if (name === 'append-local') return inputScope(history, from, through);
  return {
    category: name === 'construct' ? 'initialization' : name,
    attribution:
      name === 'construct'
        ? 'initialization'
        : ['snapshot', 'bounded-refinement', 'joint-validation'].includes(name)
          ? 'whole-history'
          : 'other',
    from: 0,
    through,
    windows: [],
    transitions: [],
  };
}

export function attributeRun(c: Pick<CampaignCase, 'history'>, run: MeasuredRun) {
  let previousAppend = 0;
  const checkpoints = new Set(run.checkpoints.map((p) => `${p.through}:${!!p.refined}`));
  const steps: TimedStep[] = run.measurements.map((m) => {
    const scope = scopeFor(c.history, m.name, previousAppend, m.through);
    if (m.name === 'append-local') previousAppend = m.through;
    return {
      ...m,
      ...scope,
      key: `${m.name}:${m.through}:${m.refined}`,
      checkpointComplete: checkpoints.has(`${m.through}:${m.refined}`),
    };
  });
  const last = steps.at(-1),
    stage = run.stage;
  // A timeout after a completed measurement must not turn that measurement into
  // an unfinished zero-duration call. Done/shutdown errors have no pending call.
  const pending =
    run.status !== 'complete' &&
    stage &&
    !(last?.name === stage.name && last.through === stage.through);
  const interrupted: InterruptedStep | null = pending
    ? {
        ...scopeFor(c.history, stage.name, previousAppend, stage.through),
        name: stage.name,
        status: run.status,
        error: run.error,
        durationMs: null,
        minimumMs:
          run.status === 'timeout' && run.error?.startsWith('stage exceeded ')
            ? run.budgets.perStageMs
            : null,
      }
    : null;
  return { steps, interrupted };
}

export function pairedSteps(one: TimedStep[], four: TimedStep[]) {
  const byKey = new Map(four.map((s) => [s.key, s]));
  return one.flatMap((a) => {
    const b = byKey.get(a.key);
    if (
      !b ||
      !a.checkpointComplete ||
      !b.checkpointComplete ||
      a.from !== b.from ||
      a.category !== b.category ||
      !['construct', 'append-local', 'snapshot', 'bounded-refinement'].includes(a.name)
    )
      return [];
    return [
      {
        ...a,
        oneMs: a.ms,
        fourMs: b.ms,
        oneCpuMs: a.cpuMs,
        fourCpuMs: b.cpuMs,
        fourToOne: b.ms / Math.max(a.ms, 0.001),
        deltaMs: b.ms - a.ms,
        fourSignificantlySlower: b.ms >= a.ms * 2 && b.ms - a.ms >= 100,
      },
    ];
  });
}

const quantile = (values: number[], q: number) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)]!;
};
const describe = (values: number[]) => ({
  count: values.length,
  totalMs: values.reduce((a, b) => a + b, 0),
  p50Ms: quantile(values, 0.5),
  p95Ms: quantile(values, 0.95),
  maxMs: values.length ? values.reduce((a, b) => Math.max(a, b), -Infinity) : null,
});
const escape = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const label = (phase: string) =>
  (phases as Record<string, string>)[phase] ??
  (
    {
      mixed: '跨窗口输入（不摊分）',
      initialization: '初始化',
      snapshot: '全历史快照',
      'bounded-refinement': '全历史有限细化',
      'joint-validation': '终点联合候选校验',
      compile: '内容编译',
    } as Record<string, string>
  )[phase] ??
  phase;
const number = (n: number | null) => (n === null ? '—' : n.toFixed(2));
const writeJson = (path: string, value: unknown) => {
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2));
  renameSync(path + '.tmp', path);
};

export function generateStageReport(directory: string, output = directory) {
  const out = resolve(directory);
  const aggregates = new Map<
    string,
    {
      version: string;
      module: string;
      mode: string;
      category: string;
      name: string;
      one: number[];
      four: number[];
      paired1: number[];
      paired4: number[];
      slower4: number;
      interrupted1: number;
      interrupted4: number;
    }
  >();
  const slow4: unknown[] = [],
    gaps: ReturnType<typeof pairedSteps>[number][] = [];
  const interrupted: unknown[] = [],
    runFailures: unknown[] = [],
    readErrors: unknown[] = [];
  const pathOutcomes: unknown[] = [];
  let paths = 0,
    escaped = 0,
    loopFailurePaths = 0;
  const outcomeModules: Record<
    string,
    { paths: number; escaped: number; loopFailurePaths: number }
  > = {};
  const casesByScript = new Map<string, Set<number>>();
  const files = existsSync(join(out, 'results'))
    ? readdirSync(join(out, 'results')).filter((n) => n.endsWith('.json.gz'))
    : [];
  for (const filename of files) {
    const id = filename.slice(0, -8);
    let saved: {
        request: { version?: string; module: string; mode: string };
        one: MeasuredRun;
        four: MeasuredRun;
      },
      c: CampaignCase;
    try {
      saved = JSON.parse(gunzipSync(readFileSync(join(out, 'results', filename))).toString());
      c = JSON.parse(readFileSync(join(out, 'cases', id + '.json'), 'utf8'));
    } catch (error) {
      readErrors.push({ id, error: String(error) });
      continue;
    }
    paths++;
    const version = saved.request.version ?? 'v1',
      module = c.setup.module + (c.setup.anniversary ? '-anniversary' : ''),
      mode = saved.request.mode;
    const context = { id, version, module, mode };
    const isEscape =
      c.winner === 'protagonists' &&
      c.history.some((o) => o.completion?.phase === 'loop-end') &&
      !c.history.some((o) => o.phase === 'final-guess');
    const failures = c.history.filter((o) => o.type === 'failure');
    if (isEscape) escaped++;
    if (failures.length) loopFailurePaths++;
    const outcomes = (outcomeModules[module] ??= { paths: 0, escaped: 0, loopFailurePaths: 0 });
    outcomes.paths++;
    outcomes.escaped += Number(isEscape);
    outcomes.loopFailurePaths += Number(failures.length > 0);
    pathOutcomes.push({
      ...context,
      script: c.script,
      seed: c.seed,
      pathSeed: c.pathSeed,
      winner: c.winner,
      escaped: isEscape,
      failureWindows: failures.map((o) => ({
        sequence: o.sequence,
        loop: o.loop,
        day: o.day,
        phase: o.phase,
        data: o.data,
      })),
    });
    const scriptKey = scriptConfigurationKey(version, c);
    if (!casesByScript.has(scriptKey)) casesByScript.set(scriptKey, new Set());
    casesByScript.get(scriptKey)!.add(c.pathSeed);
    const get = (s: { category: string; name: string }) => {
      const key = [version, module, mode, s.category, s.name].join('/');
      if (!aggregates.has(key))
        aggregates.set(key, {
          version,
          module,
          mode,
          category: s.category,
          name: s.name,
          one: [],
          four: [],
          paired1: [],
          paired4: [],
          slower4: 0,
          interrupted1: 0,
          interrupted4: 0,
        });
      return aggregates.get(key)!;
    };
    const one = attributeRun(c, saved.one),
      four = attributeRun(c, saved.four);
    for (const [which, measured, run] of [
      ['one', one, saved.one],
      ['four', four, saved.four],
    ] as const) {
      for (const s of measured.steps) {
        get(s)[which].push(s.ms);
        if (which === 'four' && s.ms >= 100) slow4.push({ ...context, ...s });
      }
      if (measured.interrupted) {
        get(measured.interrupted)[which === 'one' ? 'interrupted1' : 'interrupted4']++;
        interrupted.push({
          ...context,
          solver: which === 'one' ? '1' : '4',
          ...measured.interrupted,
        });
      }
      if (run.status !== 'complete')
        runFailures.push({
          ...context,
          solver: which === 'one' ? '1' : '4',
          status: run.status,
          stage: run.stage,
          error: run.error,
        });
    }
    for (const s of pairedSteps(one.steps, four.steps)) {
      const group = get(s);
      group.paired1.push(s.oneMs);
      group.paired4.push(s.fourMs);
      if (s.fourSignificantlySlower) {
        group.slower4++;
        gaps.push({ ...context, ...s });
      }
    }
  }
  const groups = [...aggregates.values()].map((g) => ({
    ...g,
    one: describe(g.one),
    four: describe(g.four),
    paired1: describe(g.paired1),
    paired4: describe(g.paired4),
  }));
  const phaseSummary = Object.entries(phases).map(([phase, name]) => {
    const matching = [...aggregates.values()].filter(
      (g) => g.category === phase && g.name === 'append-local',
    );
    return {
      phase,
      name,
      one: describe(matching.flatMap((g) => g.one)),
      four: describe(matching.flatMap((g) => g.four)),
      paired1: describe(matching.flatMap((g) => g.paired1)),
      paired4: describe(matching.flatMap((g) => g.paired4)),
      slower4: matching.reduce((n, g) => n + g.slower4, 0),
      interrupted1: matching.reduce((n, g) => n + g.interrupted1, 0),
      interrupted4: matching.reduce((n, g) => n + g.interrupted4, 0),
    };
  });
  gaps.sort((a, b) => b.deltaMs - a.deltaMs);
  const slow = (
    slow4 as (TimedStep & { id: string; version: string; module: string; mode: string })[]
  ).sort((a, b) => b.ms - a.ms);
  const status = existsSync(join(out, 'status.json'))
    ? JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'))
    : null;
  const report = {
    generatedAt: new Date().toISOString(),
    source: out,
    status,
    method: {
      singleWindow:
        'completion window when present, otherwise observation window; input-trigger attribution only',
      mixed: 'Multiple loop/day/phase windows are retained separately; no cost apportionment.',
      global:
        'Construction, snapshots, refinement, and joint checks are not assigned to the terminal game phase.',
      speedGap: 'four >= 2 * one and four - one >= 100 ms; matched successful checkpoints only',
      incomplete:
        'No measured duration; stage timeout provides only a lower bound. Never included as zero.',
    },
    paths,
    escaped,
    loopFailurePaths,
    outcomeModules,
    scripts: casesByScript.size,
    scriptsWithThreeSeeds: [...casesByScript.values()].filter((s) => s.size >= 3).length,
    phaseSummary,
    groups,
    gaps,
    slow4: slow,
    interrupted,
    runFailures,
    readErrors,
    pathOutcomes,
  };
  mkdirSync(output, { recursive: true });
  writeJson(join(output, 'stage-performance.json'), report);
  const summaryRows = phaseSummary
    .map(
      (g) =>
        `<tr><td>${g.name}</td><td>${g.four.count}</td><td>${number(g.four.p50Ms)} / ${number(g.four.p95Ms)} / ${number(g.four.maxMs)}</td><td>${g.paired1.count}</td><td>${number(g.paired1.totalMs)} / ${number(g.paired4.totalMs)}</td><td>${g.slower4}</td><td>${g.interrupted1} / ${g.interrupted4}</td></tr>`,
    )
    .join('');
  const groupRows = groups
    .sort((a, b) =>
      [a.version, a.module, a.mode, a.category, a.name]
        .join('/')
        .localeCompare([b.version, b.module, b.mode, b.category, b.name].join('/')),
    )
    .map(
      (g) =>
        `<tr><td>${escape(g.version)} / ${escape(g.module)} / ${escape(g.mode)}</td><td>${escape(label(g.category))}<br>${escape(g.name)}</td><td>${g.four.count}</td><td>${number(g.four.p50Ms)} / ${number(g.four.p95Ms)} / ${number(g.four.maxMs)}</td><td>${g.paired1.count}</td><td>${number(g.paired1.totalMs)} / ${number(g.paired4.totalMs)}</td><td>${g.slower4}</td><td>${g.interrupted1} / ${g.interrupted4}</td></tr>`,
    )
    .join('');
  const showContext = (s: any) =>
    `${escape(s.id)} / ${escape(s.version)} / ${escape(s.module)} / ${escape(s.mode)}<br>公开记录 (${s.from}, ${s.through}]`;
  const showScope = (s: Scope) =>
    `${escape(label(s.category))}<br>${escape(s.windows.map(windowKey).join(' → '))}${s.transitions.length ? '<br>含边界转移；按闭合窗口归属' : ''}`;
  const gapRows = (gaps as (ReturnType<typeof pairedSteps>[number] & { id: string })[])
    .slice(0, 200)
    .map(
      (s) =>
        `<tr><td>${showContext(s)}</td><td>${showScope(s)}<br>${escape(s.name)}</td><td>${number(s.oneMs)} / ${number(s.fourMs)}</td><td>${number(s.fourToOne)} / +${number(s.deltaMs)}</td></tr>`,
    )
    .join('');
  const slowRows = slow
    .slice(0, 100)
    .map(
      (s) =>
        `<tr><td>${showContext(s)}</td><td>${showScope(s)}<br>${escape(s.name)}</td><td>${number(s.ms)} / ${number(s.cpuMs)}</td></tr>`,
    )
    .join('');
  const incompleteRows = (interrupted as (InterruptedStep & { solver: string })[])
    .map(
      (s) =>
        `<tr><td>${showContext(s)}<br>求解器${s.solver}</td><td>${showScope(s)}<br>${escape(s.name)}</td><td>${escape(s.status)}<br>${escape(s.error)}</td><td>${s.minimumMs === null ? '未得到计时下界' : '至少 ' + number(s.minimumMs) + ' ms'}</td></tr>`,
    )
    .join('');
  const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>七阶段性能与慢步骤</title><style>body{font:15px/1.6 system-ui;background:#f3f6fa;color:#17293c;margin:24px}main{max-width:1500px;margin:auto}section{padding:20px;background:white;margin:20px 0;overflow:auto}h1{font-size:28px}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border:1px solid #ccd6e1;padding:8px;text-align:left;vertical-align:top}.note{border-left:4px solid #286f9a}details{margin:20px 0}code{overflow-wrap:anywhere}</style><main><h1>求解器1 × 4：七阶段性能与慢步骤</h1><section class="note"><p>更新：${escape(new Date(report.generatedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }))}（北京时间）。状态：${escape(status?.status ?? '未知')}；已读取 ${paths} 条完整结果文件，${report.scripts} 个剧本，其中 ${report.scriptsWithThreeSeeds} 个具备至少3个不同路径种子。自然逃脱路径 ${escaped} 条；含轮回失败公告路径 ${loopFailurePaths} 条。</p><p>七阶段按实际送入求解器的公开公告窗口归属。带 completion 的边界属于刚闭合窗口；跨窗口批量输入单列，绝不按末条记录或数量摊分耗时。这里统计的是该输入触发的整个追加调用，内部可能重查更早历史，不能视为该游戏阶段的独占CPU时间。</p><p>初始化、快照、有限细化和联合校验单列；七阶段概览仅包含单窗口 append-local。所有耗时单位为毫秒。4号明显较慢：共同完成相同检查点，4号≥1号2倍且差≥100ms。单次配对不代表统计显著性；细化工作量不同，不是等量搜索。超时/错误/截止不当作0ms或成功，只有阶段超时提供预算下界。</p><p>未读取结果 ${readErrors.length} 项（包括尚在写入的文件），运行异常 ${runFailures.length} 项，未完成调用 ${interrupted.length} 项。完整可机读明细：stage-performance.json。此HTML自包含，可双击；刷新报告需再次运行统计命令。人工验收：待人类验收。</p></section><section><h2>七阶段概览（各版本与输入模式合计）</h2><table><tr><th>阶段</th><th>4号已测步骤</th><th>4号 p50 / p95 / 最大</th><th>配对数</th><th>配对总耗时1 / 4</th><th>4号明显较慢</th><th>未完成1 / 4</th></tr>${summaryRows}</table></section><section><h2>4号明显慢于1号：前200处（共${gaps.length}处）</h2><table><tr><th>用例与范围</th><th>窗口／操作</th><th>1号 / 4号</th><th>4/1倍数 / 差值</th></tr>${gapRows}</table></section><section><h2>4号绝对耗时≥100ms：前100处（共${slow.length}处）</h2><table><tr><th>用例与范围</th><th>窗口／操作</th><th>壁钟 / CPU</th></tr>${slowRows}</table></section><section><h2>未完成调用（不进入耗时分位数）</h2><table><tr><th>用例与范围</th><th>窗口／操作</th><th>状态／原因</th><th>计时下界</th></tr>${incompleteRows}</table></section><section><h2>按版本、模组、输入模式拆分</h2><table><tr><th>版本／模组／模式</th><th>窗口／操作</th><th>4号已测步骤</th><th>4号 p50 / p95 / 最大</th><th>配对数</th><th>配对总耗时1 / 4</th><th>4号明显较慢</th><th>未完成1 / 4</th></tr>${groupRows}</table></section>${readErrors.length ? '<section><h2>结果读取异常</h2><pre>' + escape(JSON.stringify(readErrors, null, 2)) + '</pre></section>' : ''}</main></html>`;
  writeFileSync(join(output, 'stage-performance.html.tmp'), page);
  renameSync(join(output, 'stage-performance.html.tmp'), join(output, 'stage-performance.html'));
  return {
    paths,
    scripts: report.scripts,
    escaped,
    loopFailurePaths,
    gaps: gaps.length,
    slow4: slow.length,
    interrupted: interrupted.length,
    readErrors: readErrors.length,
    report: join(output, 'stage-performance.html'),
  };
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-stage-report.ts')) {
  if (!process.argv[2])
    throw Error('Usage: solver14-stage-report.ts <campaign-directory> [output-directory]');
  console.log(JSON.stringify(generateStageReport(process.argv[2], process.argv[3])));
}
