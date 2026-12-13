/** Bounded, read-only diagnosis from saved original batches, including an
 * unfinished append. Method instrumentation never changes core source. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { CampaignCase } from './solver14-cases.js';
import { evidenceHasher, replayCommandBoundaries } from './solver14-refinement-probe.js';
import { runProcess, type MeasuredRun } from './solver14-soak.js';
import { trueLiterals } from './solver14-worker.js';

const here = fileURLToPath(import.meta.url);
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2));
export function savedAppendPlan(run: Pick<MeasuredRun, 'measurements' | 'stage' | 'status' | 'mode'>, through: number) {
  const completed = run.measurements.filter(m => m.name === 'append-local' && m.through <= through);
  const batches = completed.map(m => m.through);
  assert.ok(batches.every((n, i) => i === 0 || n > batches[i - 1]!), 'Saved append sequence must increase');
  const targetCompleted = batches.at(-1) === through;
  const pending = !targetCompleted && run.status === 'timeout' && run.stage?.name === 'append-local' && run.stage.through === through;
  assert.ok(targetCompleted || pending, 'Target must be a saved completed append or the exact original unfinished append');
  if (pending) batches.push(through);
  return { mode: run.mode, batches, from: batches.at(-2) ?? 0, through,
    originalTarget: targetCompleted ? 'completed' as const : 'unfinished-timeout' as const,
    originalMeasurement: completed.find(m => m.through === through) };
}
interface Config { out: string; source: string; file: string; result: string; through: number;
  stageMs: number; pathMs: number; mode: 'methods' | 'cpu' | 'plain'; fullEvidence: boolean; planOnly: boolean; solver: '1' | '4' }
async function preparation(cnf: Config) {
  const c = JSON.parse(readFileSync(cnf.file, 'utf8')) as CampaignCase;
  const saved = JSON.parse(gunzipSync(readFileSync(cnf.result)).toString()) as { request: { id: string }; four: MeasuredRun; one: MeasuredRun };
  assert.equal(saved.request.id, c.id);
  // For a Solver1 timing pass use Solver4's saved delivery schedule so the
  // public input batches match exactly; identify this explicitly in the plan.
  const plan = savedAppendPlan(saved.four, cnf.through);
  assert.ok(cnf.through <= c.history.length);
  const fingerprintFile = join(dirname(cnf.source), 'source-fingerprint.json');
  const fingerprint = JSON.parse(readFileSync(fingerprintFile, 'utf8')) as { files: { path: string; sha256: string }[] };
  for (const f of fingerprint.files) assert.equal(sha(readFileSync(join(cnf.source, f.path))), f.sha256, 'Frozen source changed: ' + f.path);
  const load = (path: string) => import(pathToFileURL(join(cnf.source, path)).href);
  const { compileOfficial } = await load('packages/content/src/official/compile.ts');
  const engine = await load('packages/engine/src/runtime/engine.ts');
  const boundaries = replayCommandBoundaries(c, compileOfficial(c.setup.module, c.setup.anniversary), engine);
  const previous = [...boundaries].reverse().find(b => b.through <= plan.from);
  const returned = boundaries.find(b => b.through >= cnf.through);
  const relevant = boundaries.filter(b => b.through > plan.from && b.through <= (returned?.through ?? cnf.through));
  const observations = c.history.slice(plan.from, cnf.through);
  return { ...plan, case: c.id, module: c.setup.module, anniversary: c.setup.anniversary,
    caseSha256: sha(readFileSync(cnf.file)), originalResultSha256: sha(readFileSync(cnf.result)),
    fingerprintFile, fingerprintSha256: sha(readFileSync(fingerprintFile)), sourceFilesVerified: fingerprint.files.length,
    observations, forward: { completeHistoryMatches: true, previous, returned, relevant,
      exactCommandReturn: boundaries.some(b => b.through === cnf.through),
      warning: 'Original campaign batches are replayed, not UI dispatch. A batch may end inside the announcements of one command.' },
    measuredSolver: cnf.solver, savedDeliveryFrom: '4', originalOne: { status: saved.one.status, stage: saved.one.stage,
      target: saved.one.measurements.find(m => m.name === 'append-local' && m.through === cnf.through) },
    originalFour: { status: saved.four.status, stage: saved.four.stage, error: saved.four.error,
      slowCompleted: saved.four.measurements.filter(m => m.name === 'append-local' && m.through <= cnf.through && m.ms >= 1000) },
  };
}
type Plan = Awaited<ReturnType<typeof preparation>>;
type Clock = { calls: number; inclusiveMs: number; exclusiveMs: number };
async function worker(cnf: Config) {
  const plan = JSON.parse(readFileSync(join(cnf.out, 'plan.json'), 'utf8')) as Plan;
  const c = JSON.parse(readFileSync(cnf.file, 'utf8')) as CampaignCase;
  assert.equal(sha(readFileSync(cnf.file)), plan.caseSha256);
  const load = (path: string) => import(pathToFileURL(join(cnf.source, path)).href);
  const { Solver4 } = await load('packages/engine/src/solver4/index.ts');
  const { LiveKnowledge } = await load('packages/engine/src/runtime/knowledge-live.ts');
  const { compileOfficial } = await load('packages/content/src/official/compile.ts');
  let through = 0, active = false, lastProgress = 0;
  const clocks: Record<string, Clock> = {}, stack: { label: string; children: number; start: number }[] = [];
  const cloneCounts = { calls: 0, dependencyEntriesCopied: 0, constraintReferencesCopied: 0, domainsCopied: 0 };
  const executed: Record<string, { calls: number; ms: number }> = {};
  const trace = (data: object) => appendFileSync(join(cnf.out, 'progress.jsonl'), JSON.stringify({ at: new Date().toISOString(), through, ...data }) + '\n');
  const ranked = () => Object.entries(clocks).map(([name, clock]) => ({ name, ...clock })).sort((a, b) => b.exclusiveMs - a.exclusiveMs);
  const progress = () => trace({ type: 'methods-partial', methods: ranked(), cloneCounts,
    open: stack.map(f => ({ name: f.label, elapsedMs: performance.now() - f.start })) });
  function wrap(proto: any, name: string, label: string) {
    const original = proto[name];
    if (typeof original !== 'function') return;
    proto[name] = function (this: any, ...args: any[]) {
      if (!active) return Reflect.apply(original, this, args);
      const frame = { label, children: 0, start: performance.now() };
      stack.push(frame);
      if (label === 'constraint.clone') {
        cloneCounts.calls++; cloneCounts.dependencyEntriesCopied += this.dependencies.size;
        cloneCounts.constraintReferencesCopied += this.constraints.length; cloneCounts.domainsCopied += this.domains.size;
      }
      const constraintKind = label === 'constraint.execute' ? this.constraints[args[0]]?.program?.kind ?? 'native-revise' : undefined;
      try { return Reflect.apply(original, this, args); }
      finally {
        const ms = performance.now() - frame.start;
        stack.pop(); if (stack.length) stack.at(-1)!.children += ms;
        const clock = clocks[label] ??= { calls: 0, inclusiveMs: 0, exclusiveMs: 0 };
        clock.calls++; clock.inclusiveMs += ms; clock.exclusiveMs += ms - frame.children;
        if (constraintKind) { const n = executed[constraintKind] ??= { calls: 0, ms: 0 }; n.calls++; n.ms += ms; }
        if (performance.now() - lastProgress > 1000) { lastProgress = performance.now(); progress(); }
      }
    };
  }
  const { DeductionRuntime } = await load('packages/engine/src/solver4/runtime.ts');
  // Coarse per-observation timing also stays active in the CPU-only pass. It
  // adds one start/end record per group, never wraps inner constraint calls.
  const step = DeductionRuntime.prototype.consumeStep;
  DeductionRuntime.prototype.consumeStep = function(this: any, observations: any[], ...args: any[]) {
    if (through !== plan.through) return step.call(this, observations, ...args);
    const detail = observations.map(o => ({ sequence: o.sequence, type: o.type, phase: o.phase, data: o.data }));
    const start = performance.now(); trace({ type: 'observation-start', observations: detail });
    try { return step.call(this, observations, ...args); }
    finally { trace({ type: 'observation-finished', observations: detail, ms: performance.now() - start }); }
  };
  if (cnf.mode === 'methods') {
    const { ConclusionStore } = await load('packages/engine/src/solver4/proof-store.ts');
    const { ConstraintStore } = await load('packages/engine/src/runtime/knowledge-constraints.ts');
    const { CausalScope } = await load('packages/engine/src/runtime/knowledge-scope.ts');
    for (const name of ['append', 'reset', 'selectRuntime', 'initializeBaseline', 'consume', 'solveSteps', 'publish', 'publishRelation', 'remember', 'disclose']) wrap(Solver4.prototype, name, 'solver.' + name);
    for (const name of ['append', 'consume', 'ingest']) wrap(LiveKnowledge.prototype, name, 'solver1.' + name);
    for (const name of ['consumeStep', 'consumeLocal', 'consumeNative', 'branches', 'deductions', 'sourceReferences']) wrap(DeductionRuntime.prototype, name, 'runtime.' + name);
    for (const name of ['clone', 'propagate', 'projectComponent', 'execute', 'probe', 'finishSettlement', 'add', 'upsert']) wrap(ConstraintStore.prototype, name, 'constraint.' + name);
    for (const name of ['define', 'support', 'setMany', 'ground', 'activate']) wrap(ConclusionStore.prototype, name, 'proof.' + name);
    for (const name of ['consume', 'finishSettlement', 'quietIncident', 'incident', 'closedDayEnd', 'mandatoryWindow', 'relations']) wrap(CausalScope.prototype, name, 'causal.' + name);
  }
  const measure = <T>(name: string, action: () => T): T => {
    emit({ type: 'stage', name, through }); trace({ type: 'stage', name });
    const start = performance.now(), cpu = process.cpuUsage();
    const value = action(), used = process.cpuUsage(cpu);
    const measurement = { name, through, refined: false, ms: performance.now() - start, cpuMs: (used.user + used.system) / 1000 };
    emit({ type: 'measurement', measurement }); trace({ type: 'measurement', measurement }); return value;
  };
  const pack = measure('compile', () => compileOfficial(c.setup.module, c.setup.anniversary));
  const solver = measure('construct', () => cnf.solver === '1' ? new LiveKnowledge(pack, c.opening, 4000) : new Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 }));
  const truth = trueLiterals(c.setup), hash = evidenceHasher();
  const domainSummary = () => {
    const profiles = cnf.solver === '1' ? solver.profiles : solver.current.profiles;
    return profiles.filter((p: any) => p.active).map((p: any) => {
      const programShapes: any[] = [], seen = new WeakSet();
      const visit = (program: any) => {
        if (!program || seen.has(program)) return; seen.add(program);
        if (program.kind === 'allocation') programShapes.push({ kind: program.kind, keys: program.keys, slots: program.slots, exact: program.exact,
          domainSizes: Object.fromEntries(program.keys.map((k: string) => [k, p.store.values(k).size])) });
        if (program.kind === 'source-support-projection') programShapes.push({ kind: program.kind, id: program.id,
          records: program.records.map((r: any) => ({ observation: r.observation, alternatives: r.alternatives.length,
            requirements: [...new Set(r.alternatives.flatMap((a: any) => a.requires.map((g: any) => g.key)))] })) });
        if (program.kind === 'alternatives') for (const b of program.branches) for (const child of b.programs) visit(child);
      };
      for (const constraint of p.store.constraints) visit(constraint.program);
      return { id: p.id, y: p.y, x: p.x, constraints: p.store.constraints.length, dependencyKeys: p.store.dependencies.size,
        queue: [...p.store.queue], constraintIndex: p.store.constraints.map((q: any, index: number) => ({ index,
          name: q.name, kind: q.program?.kind, cause: q.cause, reads: q.reads, inputs: q.inputs })),
        domainValues: [...p.store.domains.values()].reduce((n: number, v: any) => n + v.size, 0),
        domains: Object.fromEntries([...p.store.domains].map(([k, v]: any) => [k, [...v]])), programShapes };
    });
  };
  const snapshot = () => {
    const view = measure('snapshot', () => solver.snapshot());
    const candidates: Record<string, string[]> = {};
    const rawCandidates = cnf.solver === '4' ? view.candidates : {
      ...Object.fromEntries(Object.entries(view.identities).map(([id, values]) => ['identity:' + id, values])),
      ...Object.fromEntries(Object.entries(view.culprits).map(([day, values]) => ['culprit:' + day, values])),
    };
    for (const [key, values] of Object.entries(rawCandidates as Record<string, Record<string, string> | string[]>))
      candidates[key] = Array.isArray(values) ? values : Object.entries(values).filter(([, s]) => s !== 'excluded').map(([v]) => v);
    if (cnf.solver === '1') for (const type of ['X', 'Y']) candidates['rule:' + type] = view.rules.filter((name: string) => pack.plots[name]?.type === type);
    const digests = through === plan.from || through === plan.through ? measure('evidence-digest', () => ({
      candidates: hash(cnf.solver === '4' ? view.candidates : { ...rawCandidates, rules: view.rules }), relations: hash(view.relations), coverage: hash(view.coverage),
      ...(cnf.fullEvidence && cnf.solver === '4' ? { proof: hash({ conclusions: view.conclusions, supports: view.supports, assumptions: view.assumptions,
        inferences: solver.inferenceRules(), sources: solver.sourceTrace() }) } : {}),
    })) : undefined;
    if (through === plan.from || through === plan.through) measure('domain-diagnostic', () => json(join(cnf.out, through === plan.from ? 'domains-before.json' : 'domains-after.json'), domainSummary()));
    emit({ type: 'checkpoint', checkpoint: { through, phase: c.history[through - 1]?.phase ?? c.opening.phase,
      loop: c.history[through - 1]?.loop ?? 1, day: c.history[through - 1]?.day ?? 1, elapsedMs: 0,
      status: view.status, complete: cnf.solver === '4' ? view.coverage.status === 'complete' && view.coverage.exhaustiveSources : view.status === 'exact',
      candidates, verified: {}, truthExcluded: truth.filter(l => candidates[l.key] && !candidates[l.key]!.includes(l.value)).map(l => l.key + '=' + l.value),
      reasons: view.coverage?.reasons ?? view.reasons, stats: { digests, solver: view.stats ?? view.propagation, coverage: view.coverage,
        ...(through === plan.through ? { methods: ranked(), cloneCounts, executed } : {}) } } });
  };
  snapshot();
  let from = 0;
  for (const end of plan.batches) {
    through = end;
    const target = end === plan.through;
    let inspector: Session | undefined;
    const post = (method: string, params: object = {}) => new Promise<any>((accept, reject) => inspector!.post(method, params, (e, v) => e ? reject(e) : accept(v)));
    if (target && cnf.mode === 'cpu') {
      inspector = new Session(); inspector.connect();
      await post('Profiler.enable'); await post('Profiler.setSamplingInterval', { interval: 1000 }); await post('Profiler.start');
    }
    active = target && cnf.mode === 'methods'; lastProgress = performance.now();
    measure('append-local', () => cnf.solver === '1' ? solver.append(c.history.slice(from, end), from, end) : solver.append(c.history.slice(from, end)));
    active = false;
    if (target && cnf.mode === 'methods') { progress(); json(join(cnf.out, 'methods.json'), { methods: ranked(), cloneCounts, executed }); }
    if (inspector) { const { profile } = await post('Profiler.stop'); inspector.disconnect(); json(join(cnf.out, 'cpu-profile.json'), profile); }
    snapshot(); from = end;
  }
  const joint = measure('joint-validation', () => cnf.solver === '1' ? solver.queryConfiguration(c.setup, false) : solver.compatible(truth));
  emit({ type: 'joint', through, result: joint, firstDeviationKnown: false }); emit({ type: 'done', maxRssKb: process.resourceUsage().maxRSS });
}
async function main() {
  if (process.argv[2] === 'worker') { await worker(JSON.parse(process.argv[3]!)); return; }
  const [out, source, file, result, end, mode = 'methods', ...options] = process.argv.slice(2);
  if (!out || !source || !file || !result || !end) throw Error('Use <out> <source> <case> <saved-result.gz> <through> [methods|cpu|plain] [--full-evidence] [--plan-only] [--stage-ms N] [--path-ms N]');
  assert.ok(['methods', 'cpu', 'plain'].includes(mode));
  const option = (key: string, fallback: number) => options.includes(key) ? Number(options[options.indexOf(key) + 1]) : fallback;
  const cnf: Config = { out: resolve(out), source: resolve(source), file: resolve(file), result: resolve(result), through: Number(end),
    mode: mode as Config['mode'], stageMs: option('--stage-ms', 180000), pathMs: option('--path-ms', 300000),
    fullEvidence: options.includes('--full-evidence'), planOnly: options.includes('--plan-only'), solver: options.includes('--solver1') ? '1' : '4' };
  assert.ok(Number.isSafeInteger(cnf.through) && cnf.through > 0);
  if (existsSync(join(cnf.out, 'plan.json'))) throw Error('Refusing to overwrite existing diagnosis');
  mkdirSync(cnf.out, { recursive: true });
  const plan = await preparation(cnf); json(join(cnf.out, 'plan.json'), plan); json(join(cnf.out, 'run-config.json'), { ...cnf, toolSha256: sha(readFileSync(here)), node: process.version });
  if (cnf.planOnly) { console.log(JSON.stringify({ case: plan.case, originalTarget: plan.originalTarget, from: plan.from, through: plan.through, forward: plan.forward })); return; }
  console.log(JSON.stringify({ type: 'start', pid: process.pid, case: plan.case, from: plan.from, through: plan.through, mode, stageMs: cnf.stageMs, pathMs: cnf.pathMs }));
  const run = await runProcess(['--import', 'tsx', here, 'worker', JSON.stringify(cnf)], cnf.solver, plan.mode + '-readonly-' + mode,
    { perStageMs: cnf.stageMs, perPathMs: cnf.pathMs }, Date.now() + cnf.pathMs + 10000);
  writeFileSync(join(cnf.out, 'result.json.gz'), gzipSync(JSON.stringify(run)));
  const summary = { config: cnf, case: plan.case, originalTarget: plan.originalTarget, from: plan.from, through: plan.through,
    status: run.status, error: run.error, lastStage: run.stage, durationMs: run.durationMs, joint: run.joint,
    measurements: run.measurements, checkpoints: run.checkpoints.map(p => ({ through: p.through, status: p.status, complete: p.complete, truthExcluded: p.truthExcluded, stats: p.stats })),
    limitations: ['Original saved append boundaries; not UI dispatch or page latency.',
      'Method times are inclusive; exclusive subtracts nested instrumented calls. Instrumentation adds overhead.',
      'Constraint.execute includes executeConstraint/native revise and inference journaling; CPU profile separates function hotspots.',
      'No final refine; nativeWorkLimit=0. Partial candidates are retained, not proved possible.',
      'Snapshot, full evidence hashing and final truth query have separate timings.',
      'On hard timeout progress.jsonl retains completed calls/open stack; CPU profile is available only if target append returns.'] };
  json(join(cnf.out, 'summary.json'), summary);
  console.log(JSON.stringify({ status: run.status, error: run.error, lastStage: run.stage, durationMs: run.durationMs,
    target: run.measurements.find(m => m.name === 'append-local' && m.through === plan.through) }));
}
if (resolve(process.argv[1] ?? '') === here) main().catch(error => { emit({ type: 'error', error: String((error as Error).stack ?? error) }); process.exitCode = 1; });
