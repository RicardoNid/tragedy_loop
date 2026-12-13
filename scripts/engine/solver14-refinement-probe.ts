/** Isolated core stress replay at real command boundaries or announcement groups.
 * Adapter-sized budgets do not model client revision deduplication, worker
 * restart or wall-clock scheduling. Evidence hashing is outside solver timings. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { Session } from 'node:inspector';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import type { RulePack } from '../../packages/engine/src/runtime/model.js';
import type { KnowledgeView } from '../../packages/contracts/src/knowledge.js';
import type { Solver4View } from '../../packages/contracts/src/solver4.js';
import type { CampaignCase } from './solver14-cases.js';
import type { Checkpoint } from './solver14-worker.js';
import { trueLiterals } from './solver14-worker.js';
import { runProcess, type MeasuredRun } from './solver14-soak.js';
import { compare } from './solver14-campaign.js';

const here = fileURLToPath(import.meta.url), workspace = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const emit = (data: unknown) => process.stdout.write(JSON.stringify(data) + '\n');
let measurementBatch = 0;

/** Content-addressed tree hashes avoid flattening exponentially shared proofs.
 * Objects with mutable descendants are not cached. Hashes include every field
 * (except undefined object fields), and are independent of object identities. */
export function evidenceHasher() {
  const cache = new WeakMap<object, { hash: string; immutable: boolean }>();
  const primitives = new Map<unknown, { hash: string; immutable: boolean }>();
  const visit = (value: unknown, current: WeakMap<object, { hash: string; immutable: boolean }>): { hash: string; immutable: boolean } => {
    if (value === null || typeof value !== 'object') {
      let result = primitives.get(value);
      if (!result) { result = { hash: sha('p:' + (JSON.stringify(value) ?? 'null')), immutable: true }; primitives.set(value, result); }
      return result;
    }
    const known = cache.get(value) ?? current.get(value);
    if (known) return known;
    const pairs = Array.isArray(value)
      ? Array.from(value, child => ['', visit(child, current)] as const)
      : Object.entries(value).filter(([, child]) => child !== undefined)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => [key, visit(child, current)] as const);
    const result = {
      hash: sha(JSON.stringify([Array.isArray(value) ? 'array' : 'object', pairs.map(([key, child]) => [key, child.hash])])),
      immutable: Object.isFrozen(value) && pairs.every(([, child]) => child.immutable),
    };
    if (result.immutable) cache.set(value, result);
    current.set(value, result);
    return result;
  };
  return (value: unknown) => visit(value, new WeakMap()).hash;
}

export function groupPhases(group: readonly Observation[]) {
  return [...new Set(group.flatMap(o => [o.phase, ...(o.completion ? [o.completion.phase] : [])]))];
}

export interface CommandBoundary {
  command: number; choice: string; through: number; revision: number;
  phase: PlayerView['phase']; loop: number; day: number; pending?: string;
}
/** Recover observable host-return boundaries from actual forward execution;
 * internal announcements are never treated as extra user commands. */
export function replayCommandBoundaries(c: CampaignCase, pack: RulePack,
  engine: typeof import('../../packages/engine/src/runtime/engine.js')): CommandBoundary[] {
  const initialize = c.choices[0]?.choice.kind === 'start' ? engine.initialize : engine.initializeDiscussion;
  const initial = initialize(pack, c.setup, 100000);
  if (!initial.state) throw Error('Command replay initialization rejected: ' + JSON.stringify(initial.diagnostics));
  let state = initial.state;
  const boundaries: CommandBoundary[] = [], hash = evidenceHasher();
  const retain = (command: number, choice: string) => {
    const actual = state.observations.protagonists;
    if (hash(actual) !== hash(c.history.slice(0, actual.length)))
      throw Error(`Command replay public history differs after command ${command}`);
    boundaries.push({ command, choice, through: actual.length, revision: state.revision,
      phase: state.phase, loop: state.loop, day: state.day, pending: state.pending?.kind });
  };
  retain(-1, 'initialize');
  for (const [index, input] of c.choices.entries()) {
    if (!state.pending) throw Error(`Command replay has no pending decision at ${index}`);
    const result = engine.advance(pack, state, input.actor, { id: `refinement-replay-${index}`,
      expectedRevision: state.revision, decisionId: state.pending.id, choice: input.choice }, 100000);
    if (result.status === 'rejected') throw Error(`Command ${index} rejected: ${result.reason}`);
    if (result.status === 'paused') throw Error(`Forward execution paused at command ${index}`);
    state = result.state;
    retain(index, input.choice.kind);
  }
  if (state.observations.protagonists.length !== c.history.length)
    throw Error('Command replay did not reproduce the complete history');
  return boundaries;
}

interface Config {
  source: string; file: string; through?: number; slices: number;
  stageMs: number; pathMs: number; oneMs: number; oneWork: number; verifyOne: boolean;
  delivery: 'commands-revealed' | 'revealed' | 'stress-incremental';
  boundaryFile?: string;
  profileThrough?: number; profileFile?: string;
}
interface EvidenceStats {
  coverage: string; exhaustive: boolean; continuation: 'ready' | 'partial' | 'paused' | 'contradiction';
  slices: number; phases: string[]; from: number; capped: boolean;
  batch: number; command?: number; revision?: number;
  digests: { candidates: string; relations: string; proof: string; coverage: string };
}
function measure<T>(name: string, through: number, refined: boolean, action: () => T): T {
  emit({ type: 'stage', name, through, refined });
  const start = performance.now(), cpu = process.cpuUsage();
  const result = action(), used = process.cpuUsage(cpu);
  emit({ type: 'measurement', measurement: { name, through, refined,
    batch: measurementBatch, ms: performance.now() - start, cpuMs: (used.user + used.system) / 1000 } });
  return result;
}
async function cpuSample<T>(file: string, action: () => T): Promise<T> {
  const session = new Session(); session.connect();
  const post = (method: string) => new Promise<any>((resolvePost, reject) =>
    session.post(method, (error, result) => error ? reject(error) : resolvePost(result)));
  try {
    await post('Profiler.enable'); await post('Profiler.start');
    try { return action(); }
    finally {
      const result = await post('Profiler.stop');
      writeFileSync(file, JSON.stringify(result.profile));
    }
  } finally { session.disconnect(); }
}
async function worker(config: Config, which: '1' | '4') {
  const load = (file: string) => import(pathToFileURL(resolve(config.source, file)).href);
  const { compileOfficial } = await load('packages/content/src/official/compile.ts') as typeof import('../../packages/content/src/official/compile.js');
  const { completeObservationGroups, awaitingFirstPlacement } = await load('packages/contracts/src/game.ts') as typeof import('../../packages/contracts/src/game.js');
  const { awaitingCardReveal } = await load('packages/contracts/src/solver4-review.ts') as typeof import('../../packages/contracts/src/solver4-review.js');
  const c = JSON.parse(readFileSync(config.file, 'utf8')) as CampaignCase;
  const end = config.through ?? c.history.length;
  if (!Number.isSafeInteger(end) || end < 0 || end > c.history.length) throw Error('Invalid prefix');
  const allGroups = completeObservationGroups(c.history, true);
  if (end !== 0 && !allGroups.some(g => g.at(-1)!.sequence === end))
    throw Error('Prefix must end at a complete announcement group');
  const groups = allGroups.filter(g => g.at(-1)!.sequence <= end);
  const pack = measure('compile', 0, false, () => compileOfficial(c.setup.module, c.setup.anniversary));
  let deliveries: (Pick<CommandBoundary, 'through' | 'phase' | 'loop' | 'day'> & Partial<CommandBoundary>)[] = groups.map(g => {
    const last = g.at(-1)!;
    return { through: last.sequence, phase: last.phase, loop: last.loop, day: last.day };
  });
  if (config.delivery === 'commands-revealed') {
    const engine = await load('packages/engine/src/runtime/engine.ts') as typeof import('../../packages/engine/src/runtime/engine.js');
    const boundaries = measure('forward-command-replay', 0, false, () => replayCommandBoundaries(c, pack, engine));
    if (config.boundaryFile) writeFileSync(config.boundaryFile, JSON.stringify({ source: config.source,
      case: c.id, historyReproduced: true, boundaries }, null, 2));
    if (end && !boundaries.some(b => b.through === end))
      throw Error(`Prefix ${end} is not a host command boundary; use one of ${[...new Set(boundaries.map(b => b.through))].join(',')}`);
    deliveries = boundaries.filter(b => b.through <= end);
  }
  const one = which === '1' ? load('packages/engine/src/runtime/knowledge-live.ts').then(module => {
      const { LiveKnowledge } = module as typeof import('../../packages/engine/src/runtime/knowledge-live.js');
      return measure('construct-instance', 0, false, () => new LiveKnowledge(pack, c.opening, config.oneWork));
    }) : undefined;
  const four = which === '4' ? await load('packages/engine/src/solver4/index.ts').then(module => {
    const { Solver4 } = module as typeof import('../../packages/engine/src/solver4/index.js');
    return measure('construct-instance', 0, false, () => new Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 }));
  }) : undefined;
  const solver1 = await one, truth = trueLiterals(c.setup), hash = evidenceHasher();
  const start = performance.now();
  let oneView: KnowledgeView | undefined, fourView: Solver4View | undefined;
  let through = 0, from = 0, phases = [c.opening.phase as string];
  let command: number | undefined, revision: number | undefined;
  let profiled = false;
  function snapshot(refined: boolean, slices = 0) {
    if (solver1) oneView = measure('snapshot', through, refined, () => solver1.snapshot());
    else fourView = measure('snapshot', through, refined, () => four!.snapshot());
    const out = measure('evidence-digest', through, refined, (): Checkpoint => {
      let stats: EvidenceStats, candidates: Checkpoint['candidates'] = {}, verified: Checkpoint['verified'] = {};
      let reasons: string[], status: string, complete: boolean;
      if (oneView && solver1) {
        const v = oneView;
        for (const [id, values] of Object.entries(v.identities)) candidates['identity:' + id] = values;
        for (const [day, values] of Object.entries(v.culprits)) candidates['culprit:' + day] = values;
        for (const type of ['X', 'Y']) candidates['rule:' + type] = v.rules.filter(n => pack.plots[n]?.type === type);
        for (const [id, values] of Object.entries(v.verified?.identities ?? {})) verified['identity:' + id] = values;
        for (const [day, values] of Object.entries(v.verified?.culprits ?? {})) verified['culprit:' + day] = values;
        for (const type of ['X', 'Y']) verified['rule:' + type] = (v.verified?.rules ?? []).filter(n => pack.plots[n]?.type === type);
        status = v.status; complete = v.status === 'exact'; reasons = v.reasons;
        const pending = !['exact', 'contradiction', 'unsupported'].includes(v.status);
        stats = { from, phases, slices, batch: measurementBatch, command, revision, coverage: v.status, exhaustive: v.jointCount != null,
          continuation: v.status === 'contradiction' ? 'contradiction' : !pending ? 'ready' : solver1.paused ? 'paused' : 'partial',
          capped: refined && slices === config.slices && pending && !solver1.paused,
          digests: {
            candidates: hash({ identities: v.identities, culprits: v.culprits, rules: v.rules, parameters: v.parameters, realIncidents: v.realIncidents, verified: v.verified }),
            relations: hash({ ruleCombinations: v.ruleCombinations, relations: v.relations, candidateRelations: v.candidateRelations }),
            proof: hash({ calculationTrace: v.calculationTrace, deductions: v.deductions, impliedIdentities: v.impliedIdentities, scope: v.scope, reasons: v.reasons }),
            coverage: hash({ status: v.status, jointCount: v.jointCount, domainComplete: v.domainComplete, evidenceThrough: v.evidenceThrough, historySearchDeferred: v.historySearchDeferred }),
          } };
      } else {
        const v = fourView!;
        for (const [key, values] of Object.entries(v.candidates))
          candidates[key] = Object.entries(values).filter(([, flag]) => flag !== 'excluded').map(([value]) => value);
        status = v.status; complete = v.coverage.status === 'complete' && v.coverage.exhaustiveSources; reasons = v.coverage.reasons;
        stats = { from, phases, slices, batch: measurementBatch, command, revision, coverage: v.coverage.status, exhaustive: v.coverage.exhaustiveSources,
          continuation: v.status === 'contradiction' ? 'contradiction' : v.coverage.status === 'partial' ? 'partial' : 'ready',
          capped: refined && slices === config.slices && v.status !== 'contradiction' && v.coverage.status === 'partial',
          digests: { candidates: hash(v.candidates), relations: hash(v.relations),
            proof: hash({ conclusions: v.conclusions, supports: v.supports, assumptions: v.assumptions,
              inferences: four!.inferenceRules(), sources: four!.sourceTrace() }), coverage: hash(v.coverage) } };
      }
      const last = c.history[through - 1];
      return { through, phase: last?.phase ?? c.opening.phase, loop: last?.loop ?? 1, day: last?.day ?? 1,
        elapsedMs: performance.now() - start, status, complete, reasons, candidates, verified, stats, refined,
        truthExcluded: truth.filter(l => candidates[l.key] && !candidates[l.key]!.includes(l.value)).map(l => l.key + '=' + l.value) };
    });
    emit({ type: 'checkpoint', checkpoint: out });
  }
  snapshot(false);
  for (const [batchIndex, delivery] of deliveries.entries()) {
    measurementBatch = batchIndex + 1;
    command = delivery.command; revision = delivery.revision;
    const view = { ...c.opening, phase: delivery.phase, loop: delivery.loop, day: delivery.day,
      observations: c.history.slice(0, delivery.through) };
    if (config.delivery !== 'stress-incremental' && (awaitingFirstPlacement(view) || awaitingCardReveal(view))) {
      emit({ type: 'stage', name: 'delivery-deferred', through: delivery.through });
      continue;
    }
    if (delivery.through === through && config.delivery !== 'commands-revealed') continue;
    const buffered = c.history.slice(through, delivery.through);
    from = through; through = delivery.through; phases = buffered.length ? groupPhases(buffered) : [delivery.phase];
    measure('append-local', through, false, () => solver1 ? solver1.append(buffered, from, revision ?? through) : four!.append(buffered));
    snapshot(false);
    if (solver1 && config.verifyOne) measure('verify-one', through, true, () => solver1.verifyAll());
    let slices = 0;
    while (slices < config.slices) {
      if (four && (fourView!.status === 'contradiction' || fourView!.coverage.status !== 'partial')) break;
      if (solver1 && solver1.paused) break;
      if (four) {
        const relation = fourView!.relations.at(-1)?.proposition;
        const work = Math.max(4096, 64 * (relation?.kind === 'relation' ? relation.branches.length : 1));
        const operation = () => measure('ui-refinement', through, true, () => four.refine(work));
        if (!profiled && config.profileThrough === through && config.profileFile) {
          profiled = true;
          writeFileSync(config.profileFile + '.metadata.json', JSON.stringify({ case: c.id,
            through, from, command, revision, batch: measurementBatch, delivery: config.delivery,
            workLimit: work, activeBranches: relation?.kind === 'relation' ? relation.branches.length : null,
            source: config.source, note: 'CPU sampling only this refine call; profiling adds overhead. A hard-killed call may not produce a profile.' }, null, 2));
          fourView = await cpuSample(config.profileFile, operation);
        } else fourView = operation();
      } else {
        measure('ui-refinement', through, true, () => solver1!.tick(config.oneMs, config.oneWork));
      }
      slices++;
    }
    snapshot(true, slices);
  }
  // Queries occur after the timed sequence so that witness caches cannot warm later steps.
  const joint = measure('joint-validation', through, true, () => solver1 ? solver1.queryConfiguration(c.setup, false) : four!.compatible(truth));
  emit({ type: 'joint', through, result: joint, firstDeviationKnown: false });
  emit({ type: 'done', elapsedMs: performance.now() - start, maxRssKb: process.resourceUsage().maxRSS });
}

export function compareDigests(a: MeasuredRun, b: MeasuredRun) {
  return a.checkpoints.flatMap(x => {
    const y = b.checkpoints.find(p => p.through === x.through && p.refined === x.refined &&
      (p.stats as EvidenceStats).batch === (x.stats as EvidenceStats).batch);
    if (!y) return [];
    const first = x.stats as EvidenceStats, second = y.stats as EvidenceStats;
    return [{ through: x.through, refined: x.refined, batch: first.batch, same: JSON.stringify(first.digests) === JSON.stringify(second.digests),
      changed: Object.keys(first.digests).filter(key => first.digests[key as keyof EvidenceStats['digests']] !== second.digests[key as keyof EvidenceStats['digests']]) }];
  });
}
function compareProbeRuns(a: MeasuredRun, b: MeasuredRun) {
  // The same public prefix may recur after a command with no announcement.
  // Match the delivery batch as well as through/refined to avoid pairing its
  // later continuation with the earlier checkpoint at the same prefix.
  return a.checkpoints.flatMap(point => {
    const batch = (point.stats as EvidenceStats).batch;
    const other = b.checkpoints.find(p => p.through === point.through && p.refined === point.refined &&
      (p.stats as EvidenceStats).batch === batch);
    return other ? [{ batch, through: point.through, refined: point.refined,
      ...compare({ ...a, checkpoints: [point] }, { ...b, checkpoints: [other] }) }] : [];
  });
}
function fingerprint(source: string) {
  const files: { path: string; sha256: string }[] = [];
  const walk = (folder: string) => {
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, item.name);
      if (item.isDirectory()) walk(path);
      else files.push({ path: relative(source, path).replaceAll('\\', '/'), sha256: sha(readFileSync(path)) });
    }
  };
  for (const pkg of ['engine', 'contracts', 'content']) walk(join(source, 'packages', pkg, 'src'));
  return { source, sha256: sha(JSON.stringify(files)), files };
}
function sum(run: MeasuredRun, name: string) {
  return run.measurements.filter(m => m.name === name).reduce((total, m) => total + m.ms, 0);
}
function report(out: string, config: Config, all: { repeat: number; solver: string; run: MeasuredRun }[]) {
  const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const deliveryNote = config.delivery === 'commands-revealed'
    ? '真实命令边界的core固定预算压力测试：正向重放选择、核对公开记录并应用揭牌门控；使用engine revision，未模拟client public revision去重、未揭牌worker终止重建或定时调度，不是实际client派送或页面延迟。'
    : config.delivery === 'revealed'
      ? '仅按逐公告组应用揭牌门控；仍会在同一次命令内部额外续算，属于压力诊断，不代表真实页面提交边界。'
      : '每完整组强制输入的内核压力测试，不代表页面输入时序。';
  const rows = all.flatMap(({ repeat, solver, run }) => run.checkpoints.map(point => {
    const stats = point.stats as EvidenceStats;
    const timed = run.measurements.filter(m => m.through === point.through && m.refined === !!point.refined &&
      (m as typeof m & { batch?: number }).batch === stats.batch);
    const total = (name: string) => timed.filter(m => m.name === name).reduce((n, m) => n + m.ms, 0);
    return `<tr><td>${repeat + 1} / ${solver}</td><td>${point.through} / ${point.refined ? '续算后' : '追加后'}</td><td>${esc(stats.phases.join(' + '))}</td><td>${total('append-local').toFixed(2)}</td><td>${total('ui-refinement').toFixed(2)}</td><td>${total('snapshot').toFixed(2)}</td><td>${stats.slices} / ${esc(stats.continuation)}${stats.capped ? '（时间片上限）' : ''}</td><td>${esc(point.truthExcluded.join('; ') || '无单格误排')}</td></tr>`;
  })).join('');
  const runs = all.map(({ repeat, solver, run }) => `<li>第${repeat + 1}次，求解器${solver}：${esc(run.status)}；最后检查点${run.checkpoints.at(-1)?.through ?? '无'}；${esc(run.error)}。<a href="r${repeat}-solver${solver}.json.gz">逐步记录与摘要</a></li>`).join('');
  writeFileSync(join(out, 'report.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>求解器逐公告组续算探针</title><style>body{font:15px/1.7 system-ui;max-width:1400px;margin:32px auto;padding:0 20px;color:#193047}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border:1px solid #ccd6df;padding:7px;text-align:left}code{overflow-wrap:anywhere}.wrap{overflow:auto}</style><h1>求解器逐公告组续算探针</h1><p>输入模式：${esc(config.delivery)}。${deliveryNote} 输入：${esc(basename(config.file))}；来源：<code>${esc(config.source)}</code>。每组最多${config.slices}个续算时间片；单步骤硬限${config.stageMs}ms，每路径硬限${config.pathMs}ms。<a href="summary.json">结构化汇总</a> · <a href="source-fingerprint.json">源码指纹</a></p><p>双方独立子进程串行运行，重复时交替先后顺序；输入为相同完整公告组。4号追加预算为0，然后使用适配器同量预算 max(4096,64×有效分支数) 续算；1号 tick(${config.oneMs}ms,${config.oneWork})${config.verifyOne ? '，每组先显式verifyAll' : ''}。两者预算与完成标准不同，续算耗时不能解读为等量计算。ready表示该内核检查点可发布；1号exact不代表联合解穷尽。partial、paused、时间片上限和超时均保留。未完成步骤无耗时值，不能按0ms计算。</p><p>表格仅含内核追加、续算和快照；证明摘要、终点真实联合配置核验、进程启动、编译、页面定时等待、传输及渲染不混入求解耗时。跨窗口公告保留全部阶段标签。候选差异不能单独证明错误；真实配置只在全部计时结束后查询，避免缓存影响后续计时。commands-revealed模式重新执行每个命令并核对公开历史，其余压力模式沿用生成器的正向记录。</p><ul>${runs}</ul><div class="wrap"><table><tr><th>重复 / 求解器</th><th>公告 / 检查点</th><th>相关阶段</th><th>追加ms</th><th>续算ms</th><th>快照ms</th><th>时间片 / 状态</th><th>真实候选核对</th></tr>${rows}</table></div><p>每个检查点保存候选、联合关系、证明及覆盖信息的独立内容摘要；必须用同版本输入和续算设置比较。完整证据以相邻gzip JSON保留。本轮未隔离其他进程负载，墙钟计时仅用于诊断；性能结论需负载受控下重复确认。报告可直接双击；GUI及人工阅读验收：待人类验收。</p></html>`);
}
async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'worker') { await worker(JSON.parse(args[1]!), args[2] as '1' | '4'); return; }
  if (args.length < 2 || args.includes('--help')) {
    console.log('Use solver14-refinement-probe.ts <output-directory> <case.json> [--source path] [--delivery commands-revealed|revealed|stress-incremental] [--through N] [--repeat N] [--slices N] [--solver 1|4|both] [--stage-ms 15000] [--path-ms 120000] [--one-ms 15] [--one-work 4000] [--verify-one] [--profile-through N]'); return;
  }
  const option = (name: string, fallback: string) => { const at = args.indexOf(name); return at < 0 ? fallback : args[at + 1] ?? ''; };
  const config: Config = { source: resolve(option('--source', workspace)), file: resolve(args[1]!),
    through: args.includes('--through') ? Number(option('--through', '')) : undefined,
    profileThrough: args.includes('--profile-through') ? Number(option('--profile-through', '')) : undefined,
    slices: Number(option('--slices', '1')), stageMs: Number(option('--stage-ms', '15000')),
    pathMs: Number(option('--path-ms', '120000')), oneMs: Number(option('--one-ms', '15')),
    oneWork: Number(option('--one-work', '4000')), verifyOne: args.includes('--verify-one'),
    delivery: option('--delivery', 'commands-revealed') as Config['delivery'] };
  const repeat = Number(option('--repeat', '1')), selected = option('--solver', 'both');
  if (![repeat, config.slices, config.stageMs, config.pathMs, config.oneMs, config.oneWork].every(n => Number.isSafeInteger(n) && n > 0) || !['1', '4', 'both'].includes(selected) || !['commands-revealed', 'revealed', 'stress-incremental'].includes(config.delivery))
    throw Error('Invalid budget, repeat count or solver selection');
  const out = resolve(args[0]!);
  if (existsSync(join(out, 'summary.json'))) throw Error('Refusing to overwrite a previous probe');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'source-fingerprint.json'), JSON.stringify({ at: new Date().toISOString(), node: process.version, ...fingerprint(config.source), probe: { path: here, sha256: sha(readFileSync(here)) } }, null, 2));
  const all: { repeat: number; solver: string; run: MeasuredRun }[] = [];
  for (let repetition = 0; repetition < repeat; repetition++) {
    const order = selected === 'both' ? repetition % 2 ? ['4', '1'] : ['1', '4'] : [selected];
    for (const solver of order) {
      const run = await runProcess(['--import', 'tsx', here, 'worker', JSON.stringify({ ...config,
        boundaryFile: join(out, `r${repetition}-solver${solver}-command-boundaries.json`),
        profileFile: config.profileThrough !== undefined && solver === '4'
          ? join(out, `r${repetition}-solver4-through${config.profileThrough}.cpuprofile`) : undefined }), solver], solver,
        config.delivery, { perStageMs: config.stageMs, perPathMs: config.pathMs }, Date.now() + config.pathMs + 10000);
      all.push({ repeat: repetition, solver, run });
      writeFileSync(join(out, `r${repetition}-solver${solver}.json.gz`), gzipSync(JSON.stringify(run)));
      const summary = { case: basename(config.file), config, generatedAt: new Date().toISOString(),
        policy: `Delivery=${config.delivery}. This is core fixed-budget stress at real command boundaries, not actual client dispatch or page latency; engine revisions are used, with no public-revision deduplication, worker restart, or wall-clock scheduling. commands-revealed replays every saved choice and requires identical public history, uses the actual initialize/advance return boundaries and phases, then applies awaitingFirstPlacement/awaitingCardReveal from the selected source. revealed applies only those gates to individual announcement groups, so it may still insert artificial searches between announcements inside one command. stress-incremental delivers every group without gates. Both latter modes are stress diagnostics, NOT the page input schedule. Both solvers receive identical batches. Serial children, alternating solver order; fixed complete public roster. Solver4 uses nativeWorkLimit=0 append then adapter-sized core-stress work=max(4096,64*branches) per slice. Solver1 uses tick(oneMs,oneWork); budgets and completeness are NOT equivalent. No browser scheduling/transport/rendering is timed. Forward replay, hashing and truth validation are excluded from solver time. exact for solver1 does not imply exhaustive joint enumeration. Cross-version digests require identical prefix, slice schedule and settings.`,
        results: all.map(({ repeat, solver, run }) => ({ repeat, solver, status: run.status, error: run.error, lastStage: run.stage,
          checkpoints: run.checkpoints.length, through: run.checkpoints.at(-1)?.through,
          constructMs: sum(run, 'construct-instance'), appendMs: sum(run, 'append-local'), refinementMs: sum(run, 'ui-refinement'),
          snapshotMs: sum(run, 'snapshot'), evidenceMs: sum(run, 'evidence-digest'), durationMs: run.durationMs,
          partialPoints: run.checkpoints.filter(p => p.refined && ['partial', 'paused'].includes((p.stats as EvidenceStats).continuation)).map(p => p.through),
          rejected: run.checkpoints.filter(p => p.truthExcluded.length).map(p => ({ through: p.through, refined: p.refined, truthExcluded: p.truthExcluded })), joint: run.joint })),
        comparisons: Array.from({ length: repetition + 1 }, (_, r) => {
          const one = all.find(v => v.repeat === r && v.solver === '1'), four = all.find(v => v.repeat === r && v.solver === '4');
          return one && four ? { repeat: r, checkpoints: compareProbeRuns(one.run, four.run) } : { repeat: r, pending: true };
        }) };
      writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
      report(out, config, all);
      console.log(JSON.stringify(summary.results.at(-1)));
    }
  }
}
if (resolve(process.argv[1] ?? '') === here) main().catch(error => {
  emit({ type: 'error', error: String((error as Error).stack ?? error) }); process.exitCode = 1;
});

