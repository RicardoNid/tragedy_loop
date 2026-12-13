/** Read-only method timing of the original soak windows delivery. No skipped
 * reset, changed roster, altered rules or inference-budget changes are allowed. */
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { CampaignCase } from './solver14-cases.js';
import { runProcess } from './solver14-soak.js';
import { evidenceHasher } from './solver14-refinement-probe.js';
import { trueLiterals } from './solver14-worker.js';

const here = fileURLToPath(import.meta.url);
const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
interface Config { source: string; file: string; through: number; out: string; stageMs: number; pathMs: number; graph: boolean; summaryEvidence: boolean; originalSoak: boolean }
async function worker(cnf: Config) {
  const load = (file: string) => import(pathToFileURL(resolve(cnf.source, file)).href);
  const { Solver4 } = await load('packages/engine/src/solver4/index.ts');
  const { compileOfficial } = await load('packages/content/src/official/compile.ts');
  const { completeObservationGroups } = await load('packages/contracts/src/game.ts') as typeof import('../../packages/contracts/src/game.js');
  const c = JSON.parse(readFileSync(cnf.file, 'utf8')) as CampaignCase;
  const groups = completeObservationGroups(c.history, true);
  const batches: typeof c.history[] = []; let buffered: typeof c.history = [];
  for (const [index, group] of groups.entries()) {
    buffered.push(...group);
    const milestone = index === groups.length - 1 || group.length > 1 || group.some(o =>
      ['incident', 'failure', 'victory', 'identity', 'refused', 'no-effect'].includes(o.type) ||
      (o.completion && ['incident', 'day-end', 'loop-end', 'protagonist-abilities'].includes(o.completion.phase)));
    if (milestone) { batches.push(buffered); buffered = []; }
  }
  const targetBatch = batches.findIndex(batch => batch.at(-1)!.sequence === cnf.through);
  if (targetBatch < 0)
    throw Error('Requested prefix is not an original windows checkpoint');
  const beforeTarget = targetBatch > 0 ? batches[targetBatch - 1]!.at(-1)!.sequence : 0;
  let currentThrough = 0, calls: { method: string; ms: number; before: number; history: number }[] = [];
  const traceFile = join(cnf.out, 'method-events.jsonl');
  type GraphTotal = { calls: number; ms: number; roots: number; closure: number; directProofs: number;
    validToInvalid: number; invalidToValid: number; diagnosticMs: number; newSupports: number; reusedSupports: number };
  let graphTotals = new Map<string, GraphTotal>(), slowGround: Record<string, unknown>[] = [];
  const graphTotal = (method: string) => {
    let value = graphTotals.get(method);
    if (!value) graphTotals.set(method, value = { calls: 0, ms: 0, roots: 0, closure: 0, directProofs: 0,
      validToInvalid: 0, invalidToValid: 0, diagnosticMs: 0, newSupports: 0, reusedSupports: 0 });
    return value;
  };
  const solverStack: string[] = [];
  if (cnf.graph) {
    const { ConclusionStore } = await load('packages/engine/src/solver4/proof-store.ts');
    type GraphFrame = { source: 'support' | 'setMany'; direct?: Set<string> };
    const stack: GraphFrame[] = [];
    const ground = ConclusionStore.prototype.ground;
    ConclusionStore.prototype.ground = function (this: any, affected: Set<string>) {
      const frame = stack.at(-1), startInspect = performance.now();
      let validToInvalid = 0, invalidToValid = 0;
      // setMany has already installed every external version here, but ground
      // has not yet changed any cached validity or conclusion activity.
      for (const id of frame?.direct ?? []) {
        const proof = this.proofs.get(id), valid = proof.dependencies.every((d: unknown) => this.holds(d));
        if (proof.valid && !valid) validToInvalid++;
        if (!proof.valid && valid) invalidToValid++;
      }
      const diagnosticMs = performance.now() - startInspect;
      const origin = frame?.source === 'setMany' ? `setMany:${validToInvalid ? 'invalidating' : 'monotone'}` : frame?.source ?? 'other';
      const roots = affected.size, start = performance.now();
      try { return ground.call(this, affected); }
      finally {
        const ms = performance.now() - start, total = graphTotal('ground:' + origin);
        total.calls++; total.ms += ms; total.roots += roots; total.closure += affected.size;
        total.directProofs += frame?.direct?.size ?? 0; total.validToInvalid += validToInvalid;
        total.invalidToValid += invalidToValid; total.diagnosticMs += diagnosticMs;
        if (slowGround.length < 10 || ms > Number(slowGround.at(-1)!.ms)) {
          slowGround.push({ origin, scope: solverStack.join('>'), ms, roots, closure: affected.size,
            directProofs: frame?.direct?.size ?? 0, validToInvalid, invalidToValid, diagnosticMs });
          slowGround.sort((a, b) => Number(b.ms) - Number(a.ms)); slowGround.length = Math.min(10, slowGround.length);
        }
      }
    };
    const setMany = ConclusionStore.prototype.setMany;
    ConclusionStore.prototype.setMany = function (this: any, dependencies: any[]) {
      const startInspect = performance.now(), changed = new Map<string, unknown>(), direct = new Set<string>();
      // Reproduce only which keys are touched, without writing the graph. The
      // local map handles repeated keys in an atomic setMany operation.
      for (const d of dependencies) {
        const key = JSON.stringify([d.kind, d.id]);
        const previous = changed.has(key) ? changed.get(key) : this.values.get(key);
        if (previous === d.version) continue;
        changed.set(key, d.version);
        for (const id of this.readers.get(key) ?? []) direct.add(id);
      }
      const total = graphTotal('setMany'); total.diagnosticMs += performance.now() - startInspect;
      stack.push({ source: 'setMany', direct }); const start = performance.now();
      try { return setMany.call(this, dependencies); }
      finally { total.calls++; total.ms += performance.now() - start; stack.pop(); }
    };
    const support = ConclusionStore.prototype.support;
    ConclusionStore.prototype.support = function (this: any, ...args: unknown[]) {
      const size = this.proofs.size, total = graphTotal('support');
      stack.push({ source: 'support' }); const start = performance.now();
      try { return support.apply(this, args); }
      finally {
        total.calls++; total.ms += performance.now() - start;
        if (this.proofs.size > size) total.newSupports++; else total.reusedSupports++;
        stack.pop();
      }
    };
  }
  const methods = ['reset', 'selectRuntime', 'initializeBaseline', 'consume', 'publish'];
  for (const method of methods) {
    const original = Solver4.prototype[method];
    if (typeof original !== 'function') throw Error('Missing instrumented method: ' + method);
    Solver4.prototype[method] = function (this: any, ...args: unknown[]) {
      const start = performance.now(), before = this.committed, history = this.history?.length ?? 0;
      if (method === 'reset') {
        const next = this.visibleOpening();
        appendFileSync(traceFile, JSON.stringify({ type: 'reset-start', through: currentThrough,
          before, history, incoming: history - before, sameEffectiveOpening: this.effective !== undefined && JSON.stringify(this.effective) === JSON.stringify(next),
          sameRoster: this.effective?.roster !== undefined && JSON.stringify(this.effective.roster) === JSON.stringify(next.roster),
          oldRoster: this.effective?.roster, nextRoster: next.roster, arrivalIds: [...this.arrivals.keys()] }) + '\n');
      }
      solverStack.push(method);
      try { return original.apply(this, args); }
      finally {
        solverStack.pop();
        const record = { method, ms: performance.now() - start, before, history };
        calls.push(record);
        if (method === 'reset') appendFileSync(traceFile, JSON.stringify({ type: 'reset-finished', through: currentThrough, ...record, after: this.committed }) + '\n');
        if (cnf.graph && method === 'publish' && currentThrough === cnf.through)
          appendFileSync(traceFile, JSON.stringify({ type: 'graph-progress', through: currentThrough,
            committed: this.committed, graph: Object.fromEntries(graphTotals), slowGround }) + '\n');
      }
    };
  }
  const measure = <T>(name: string, action: () => T): T => {
    emit({ type: 'stage', name, through: currentThrough });
    const start = performance.now(), cpu = process.cpuUsage();
    const result = action(), used = process.cpuUsage(cpu);
    emit({ type: 'measurement', measurement: { name, through: currentThrough, refined: false,
      ms: performance.now() - start, cpuMs: (used.user + used.system) / 1000 } });
    return result;
  };
  const pack = measure('compile', () => compileOfficial(c.setup.module, c.setup.anniversary));
  const solver = measure('construct', () => new Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 }));
  const truth = trueLiterals(c.setup), hash = evidenceHasher();
  function checkpoint(from: number) {
    const view = measure('snapshot', () => solver.snapshot());
    const methods = [...new Set(calls.map(c => c.method))].map(method => ({ method,
      calls: calls.filter(c => c.method === method).length,
      ms: calls.filter(c => c.method === method).reduce((n, c) => n + c.ms, 0) }));
    const candidates: Record<string, string[]> = {};
    for (const [key, values] of Object.entries(view.candidates as Record<string, Record<string, string>>))
      candidates[key] = Object.entries(values).filter(([, status]) => status !== 'excluded').map(([value]) => value);
    // Only hash the requested before/after boundary; omit diagnostic overhead
    // from append timing and keep the original windows sequence unchanged.
    const digests = currentThrough === cnf.through || currentThrough === beforeTarget ? measure('evidence-digest', () => ({
      candidates: hash(view.candidates), relations: hash(view.relations),
      ...(cnf.summaryEvidence ? {} : { proof: hash({ conclusions: view.conclusions, supports: view.supports, assumptions: view.assumptions,
        inferences: solver.inferenceRules(), sources: solver.sourceTrace() }) }), coverage: hash(view.coverage),
    })) : undefined;
    const last = c.history[currentThrough - 1];
    emit({ type: 'checkpoint', checkpoint: { through: currentThrough, phase: last?.phase ?? c.opening.phase,
      loop: last?.loop ?? 1, day: last?.day ?? 1, elapsedMs: 0, status: view.status,
      complete: view.coverage.status === 'complete' && view.coverage.exhaustiveSources,
      candidates, verified: {}, truthExcluded: truth.filter(l => candidates[l.key] && !candidates[l.key]!.includes(l.value)).map(l => l.key + '=' + l.value),
      reasons: view.coverage.reasons, stats: { from, methods, digests, graph: cnf.graph ? Object.fromEntries(graphTotals) : undefined,
        slowGround: cnf.graph ? slowGround : undefined, solver: view.stats, coverage: view.coverage } } });
  }
  checkpoint(0);
  let through = 0;
  for (const batch of batches) {
    const end = batch.at(-1)!.sequence;
    if (end > cnf.through) break;
    currentThrough = end; calls = []; graphTotals = new Map(); slowGround = [];
    measure('append-local', () => solver.append(batch));
    checkpoint(through); through = end;
  }
  const joint = measure('joint-validation', () => solver.compatible(truth));
  emit({ type: 'joint', through, result: joint, firstDeviationKnown: false });
  emit({ type: 'done', maxRssKb: process.resourceUsage().maxRSS });
}
async function main() {
  if (process.argv[2] === 'worker') { await worker(JSON.parse(process.argv[3]!)); return; }
  const [output, source, file, limit = '94', ...options] = process.argv.slice(2);
  if (!output || !source || !file) throw Error('Use solver14-arrival-profile.ts <out> <source> <case.json> [through=94] [--graph] [--summary-evidence] [--original-soak] [--stage-ms N] [--path-ms N]');
  const stageIndex = options.indexOf('--stage-ms'), pathIndex = options.indexOf('--path-ms');
  const cnf: Config = { out: resolve(output), source: resolve(source), file: resolve(file), through: Number(limit),
    stageMs: stageIndex < 0 ? 60000 : Number(options[stageIndex + 1]), pathMs: pathIndex < 0 ? 180000 : Number(options[pathIndex + 1]),
    graph: options.includes('--graph'), summaryEvidence: options.includes('--summary-evidence'), originalSoak: options.includes('--original-soak') };
  if (cnf.originalSoak && (cnf.graph || cnf.summaryEvidence || cnf.through !== (JSON.parse(readFileSync(cnf.file, 'utf8')) as CampaignCase).history.length))
    throw Error('Original soak requires the complete case and disables all profile/hash instrumentation');
  if (existsSync(join(cnf.out, 'result.json.gz'))) throw Error('Refusing to overwrite prior profile');
  mkdirSync(cnf.out, { recursive: true });
  if (!cnf.originalSoak) writeFileSync(join(cnf.out, 'method-events.jsonl'), '');
  const workerArgs = cnf.originalSoak
    ? ['--import', 'tsx', join(cnf.source, 'scripts/engine/solver14-soak-worker.ts'), 'solve', cnf.file, '4', 'windows']
    : ['--import', 'tsx', here, 'worker', JSON.stringify(cnf)];
  const run = await runProcess(workerArgs, '4', cnf.originalSoak ? 'windows' : 'windows-method-profile',
    { perStageMs: cnf.stageMs, perPathMs: cnf.pathMs }, Date.now() + cnf.pathMs + 10000);
  writeFileSync(join(cnf.out, 'result.json.gz'), gzipSync(JSON.stringify(run)));
  const result = { config: cnf, status: run.status, error: run.error, lastStage: run.stage,
    checkpoints: run.checkpoints.map(p => ({ through: p.through, status: p.status, truthExcluded: p.truthExcluded, stats: p.stats })),
    measurements: run.measurements, durationMs: run.durationMs, joint: run.joint,
    note: cnf.originalSoak
      ? 'Frozen original soak worker: complete windows path, nativeWorkLimit=0 and original final refine(128). No instrumentation or extra evidence hashing. This run verifies original runtime budgets and truth retention; see separate full-digest comparisons for proof equivalence.'
      : 'Read-only timing wrappers; method times are inclusive and cannot be added. Ground timing excludes direct-proof inspection, enclosing support/setMany/publish timing includes it. Uses original soak windows batches and nativeWorkLimit=0; no final refine. Summary evidence omits proof/source hashing and is not full proof equivalence validation.' };
  writeFileSync(join(cnf.out, 'summary.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ status: result.status, error: result.error, stage: result.lastStage,
    final: result.checkpoints.at(-1), durationMs: result.durationMs }));
}
if (resolve(process.argv[1] ?? '') === here) main().catch(error => { emit({ type: 'error', error: String((error as Error).stack ?? error) }); process.exitCode = 1; });
