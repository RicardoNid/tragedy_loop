/** One disposable process per solver/path. All executable imports are frozen with the batch. */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';
import { gzipSync } from 'node:zlib';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { DeductionRuntime } from '../../packages/engine/src/solver4/runtime.js';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import { ConclusionStore } from '../../packages/engine/src/solver4/proof-store.js';
import { CausalScope } from '../../packages/engine/src/runtime/knowledge-scope.js';
import * as compiler from '../../packages/engine/src/solver4/compiler.js';
import * as engine from '../../packages/engine/src/runtime/engine.js';
import { awaitingFirstPlacement } from '../../packages/contracts/src/game.js';
import { awaitingCardReveal } from '../../packages/contracts/src/solver4-review.js';
import { validateSetup } from '../../packages/engine/src/runtime/setup.js';
import type { CandidateLiteral } from '../../packages/contracts/src/candidate-relations.js';
import { randomSetup, generateCase, type CampaignCase } from './solver14-cases.js';
import { trueLiterals } from './solver14-worker.js';
import { generator } from '../comprehensive/random-choices.js';
import { replayCommandBoundaries, evidenceHasher } from './solver14-refinement-probe.js';
import { inputScope } from './solver14-stage-report.js';
import { json, read, profiler, jointProbe, sha } from './solver14-parallel-common.js';

const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
export function makeCase(index: number, base: number) {
  const script = Math.floor(index / 3), path = index % 3, seed = (base + script * 7919) >>> 0;
  const module = script % 2 ? 'BTX' : 'FS', pack = compileOfficial(module, false);
  const allowed = { ...pack, characters: Object.fromEntries(Object.entries(pack.characters).filter(([name]) => !['神灵', '转校生'].includes(name))) };
  const setup = randomSetup(allowed, seed, script % 3);
  assert.ok(setup.characters.every(c => !['神灵', '转校生'].includes(c.character)));
  assert.deepEqual(validateSetup(pack, setup), []);
  return generateCase(script, setup, seed, path, ['random', 'paranoia', 'goodwill'][path]!);
}
/** Deterministic hypotheses independent of either solver's output. */
export function probesFor(c: CampaignCase, batch: number): CandidateLiteral[][] {
  const pack = compileOfficial(c.setup.module, false), truth = trueLiterals(c.setup), draw = generator((c.pathSeed + batch * 8191) >>> 0);
  const roleNames = Object.keys(pack.identities).filter(k => pack.identities[k]!.supported);
  const plots = Object.values(pack.plots), out: CandidateLiteral[][] = [truth, truth.filter(l => l.key.startsWith('rule:'))];
  for (let i = 0; i < 8; i++) {
    const a = c.setup.characters[draw(c.setup.characters.length)]!, b = c.setup.characters[draw(c.setup.characters.length)]!;
    const role = roleNames[draw(roleNames.length)]!, p = plots[draw(plots.length)]!;
    const identity = { key: 'identity:' + a.id, value: role }, plot = { key: 'rule:' + p.type, value: p.name };
    const incident = c.setup.incidents[draw(c.setup.incidents.length)]!;
    const culprit = { key: 'culprit:' + incident.day, value: b.id };
    const pairs = [[identity, plot], [identity, culprit], [plot, culprit], [identity, plot, culprit]];
    const selected = i < 4 ? pairs[i % pairs.length]! : [...pairs[i % pairs.length]!].reverse();
    out.push(selected);
    // A & !B tests whether retained constraints imply B from A (including higher order antecedents).
    out.push(selected.map((l, j) => j === selected.length - 1 ? { ...l, negated: true } : l));
  }
  return out;
}
async function solve(job: string, which: '1' | '4') {
  const config = read(join(job, 'job.json')), c = read(join(job, 'case.json')) as CampaignCase;
  const evidenceDir = join(job, 'evidence-' + which); mkdirSync(evidenceDir, { recursive: true });
  const hash = evidenceHasher(), pack = compileOfficial(c.setup.module, c.setup.anniversary);
  let batch = 0, through = 0, from = 0, refined = false, scope: any = { category: 'initialization', windows: [] };
  const instrumentation = profiler(detail => emit({ type: 'profile-partial', batch, through, detail }));
  if (config.instrument !== false) {
    for (const [ctor, prefix, names] of [
      [Solver4, 'solver4', ['append', 'reset', 'configure', 'selectRuntime', 'initializeBaseline', 'consume', 'solveSteps', 'publish', 'publishRelation', 'remember', 'disclose', 'refine', 'snapshot']],
      [LiveKnowledge, 'solver1', ['append', 'consume', 'ingest', 'tick', 'snapshot', 'verifyAll', 'stepRecord', 'record', 'verifyCombinations']],
      [DeductionRuntime, 'runtime', ['consumeStep', 'consumeLocal', 'consumeNative', 'branches', 'deductions', 'sourceReferences']],
      [ConstraintStore, 'constraint', ['clone', 'propagate', 'projectComponent', 'execute', 'probe', 'finishSettlement', 'add', 'upsert']],
      [ConclusionStore, 'proof', ['define', 'support', 'setMany', 'ground', 'activate']],
      [CausalScope, 'causal', ['consume', 'finishSettlement', 'quietIncident', 'incident', 'closedDayEnd', 'mandatoryWindow', 'relations']],
    ] as [any, string, string[]][]) instrumentation.wrap(ctor.prototype, names, prefix);
  }
  // A command can return many phases at once. Attribute actual native consumption
  // separately, leaving publication/refinement overhead under its parent batch.
  const consumeStep = DeductionRuntime.prototype.consumeStep;
  DeductionRuntime.prototype.consumeStep = function (this: any, observations: any[], ...args: any[]) {
    const before = new Map(instrumentation.read().map(c => [c.name, c])), start = performance.now(), cpu = process.cpuUsage();
    try { return Reflect.apply(consumeStep, this, [observations, ...args]); }
    finally {
      const used = process.cpuUsage(cpu), ms = performance.now() - start;
      const methods = instrumentation.read().map(c => ({ name: c.name, calls: c.calls - (before.get(c.name)?.calls ?? 0),
        inclusiveMs: c.inclusiveMs - (before.get(c.name)?.inclusiveMs ?? 0), exclusiveMs: c.exclusiveMs - (before.get(c.name)?.exclusiveMs ?? 0) })).filter(c => c.calls);
      emit({ type: 'phase-step', phaseStep: { name: 'native-consume', batch, through, from, refined, scope: inputScope(observations, 0, observations.length),
        observationSequences: observations.map(o => o.sequence), ms, cpuMs: (used.user + used.system) / 1000, methods } });
    }
  };
  function measure<T>(name: string, action: () => T, instrument = true): T {
    emit({ type: 'stage', name, batch, through, from, refined, scope });
    if (instrument) instrumentation.start();
    const start = performance.now(), cpu = process.cpuUsage();
    try { return action(); }
    finally {
      const used = process.cpuUsage(cpu), ms = performance.now() - start;
      const methods = instrument ? instrumentation.stop() : [];
      emit({ type: 'measurement', measurement: { name, batch, through, from, refined, scope, ms, cpuMs: (used.user + used.system) / 1000,
        methods: methods.map(m => ({ ...m, share: m.exclusiveMs / Math.max(.001, ms) })) } });
    }
  }
  const boundaries = measure('forward-replay', () => replayCommandBoundaries(c, pack, engine), false);
  json(join(job, 'boundaries-' + which + '.json'), boundaries);
  const solver: any = measure('construct', () => which === '1' ? new LiveKnowledge(pack, c.opening, 4000)
    : new Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 }));
  let view: any;
  const truth = trueLiterals(c.setup);
  function snapshot() {
    view = measure('snapshot', () => solver.snapshot());
    const candidates: Record<string, string[]> = {};
    if (which === '1') {
      for (const [key, value] of Object.entries(view.identities)) candidates['identity:' + key] = value as string[];
      for (const [key, value] of Object.entries(view.culprits)) candidates['culprit:' + key] = value as string[];
      for (const type of ['X', 'Y']) candidates['rule:' + type] = view.rules.filter((n: string) => pack.plots[n]?.type === type);
    } else for (const [key, values] of Object.entries(view.candidates)) candidates[key] = Object.entries(values as object).filter(([, flag]) => flag !== 'excluded').map(([value]) => value);
    const probes = refined ? probesFor(c, batch).map(literals => ({ literals, result: measure('joint-probe', () => {
      if (which === '1' && view.status === 'unsupported') return { judgment: 'unknown', reason: view.reasons };
      return jointProbe(which === '1' ? solver.profiles : solver.current?.profiles, literals, compiler);
    }) })) : [];
    const truthExcluded = truth.filter(l => candidates[l.key] && !candidates[l.key]!.includes(l.value)).map(l => l.key + '=' + l.value);
    if (probes[0]?.result.judgment === 'excluded') truthExcluded.push('joint-known-forward-witness');
    const evidence = `evidence-${which}/${batch}-${refined ? 'refined' : 'local'}.v8.gz`;
    const digests = measure('evidence', () => {
      const relations = which === '1' ? { combinations: view.ruleCombinations, pairs: view.candidateRelations, relations: view.relations } : view.relations;
      const proof = which === '1' ? { trace: view.calculationTrace, deductions: view.deductions, implied: view.impliedIdentities, scope: view.scope, reasons: view.reasons }
        : { conclusions: view.conclusions, supports: view.supports, assumptions: view.assumptions,
          // Read-only adapter: preserve shared immutable inference DAGs instead of cloning the whole archive again.
          inferences: [...solver.inferences.values()], sources: solver.sourceTrace() };
      const coverage = which === '1' ? { status: view.status, jointCount: view.jointCount, domainComplete: view.domainComplete, deferred: view.historySearchDeferred } : view.coverage;
      // V8 preserves shared proof DAG references; JSON would expand them exponentially.
      // Keep the same V8 graph and gzip format while bounding long-run disk use.
      writeFileSync(join(job, evidence), gzipSync(serialize({ view, proof, probes, batch, through, from, scope }), { level: 6 }));
      return { candidates: hash(candidates), relations: hash(relations), proof: hash(proof), coverage: hash(coverage) };
    }, false);
    const profiles = which === '1' ? solver.profiles : solver.current?.profiles;
    const plotBranches = profiles ? [...new Set(profiles.filter((p: any) => p.active).map((p: any) => JSON.stringify([p.y, [...p.x].sort()])))].sort() : null;
    emit({ type: 'point', point: { batch, through, from, refined, scope, candidates, probes, plotBranches, truthExcluded, evidence, digests,
      status: view.status, coverage: which === '1' ? { status: view.status, exhaustive: view.jointCount != null, paused: solver.paused } : view.coverage } });
  }
  snapshot();
  for (const [index, boundary] of boundaries.entries()) {
    batch = index + 1;
    const publicView = { ...c.opening, phase: boundary.phase, loop: boundary.loop, day: boundary.day, observations: c.history.slice(0, boundary.through) };
    if (awaitingFirstPlacement(publicView) || awaitingCardReveal(publicView)) continue;
    from = through; through = boundary.through; refined = false;
    scope = inputScope(c.history, from, through);
    if (from === through) scope = { ...scope, category: boundary.phase, windows: [{ phase: boundary.phase, loop: boundary.loop, day: boundary.day }] };
    measure('append', () => which === '1' ? solver.append(c.history.slice(from, through), from, boundary.revision) : solver.append(c.history.slice(from, through)));
    snapshot(); refined = true;
    for (let slice = 0; slice < config.slices; slice++) {
      if (which === '4') {
        if (view.status === 'contradiction' || view.coverage.status !== 'partial') break;
        view = measure('refine', () => solver.refine(config.refineWork ?? 128));
      } else { if (solver.paused) break; measure('refine', () => solver.tick(15, 4000)); }
    }
    snapshot();
  }
  instrumentation.restore(); emit({ type: 'done', maxRssKb: process.resourceUsage().maxRSS });
}
async function main() {
  const [mode, jobArg, solver] = process.argv.slice(2), job = resolve(jobArg!);
  if (mode === 'generate') {
    emit({ type: 'stage', name: 'generate', through: 0 });
    const config = read(join(job, 'job.json')), c = makeCase(config.index, config.seed);
    json(join(job, 'case.json'), c); emit({ type: 'done', caseSha256: sha(JSON.stringify(c)) });
  } else await solve(job, solver as '1' | '4');
}
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main().catch(e => { emit({ type: 'error', error: String(e?.stack ?? e) }); process.exitCode = 1; });
