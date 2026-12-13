/** Profile one saved append using its original prefix/batch boundaries. Modules
 * are loaded from an explicit source root in a fresh process. No source edits. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { CampaignCase } from './solver14-cases.js';
import type { MeasuredRun } from './solver14-soak.js';

const [
  source,
  caseFile,
  resultsFile,
  throughText,
  output,
  repeatsText = '3',
  measurementMode = 'profile',
] = process.argv.slice(2);
if (!source || !caseFile || !resultsFile || !throughText || !output)
  throw Error(
    'Use solver14-step-profile.ts <source-root> <case.json> <result.json.gz> <through> <output.json> [repeats=3] [profile|plain|key-cache]',
  );
const through = Number(throughText),
  repeats = Number(repeatsText);
assert.ok(Number.isSafeInteger(through) && through > 0);
assert.ok(Number.isSafeInteger(repeats) && repeats > 0 && repeats <= 20);
assert.ok(['profile', 'plain', 'key-cache'].includes(measurementMode));
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const load = (path: string) => import(pathToFileURL(resolve(source, path)).href);
const files = [
  'packages/engine/src/solver4/session.ts',
  'packages/engine/src/solver4/runtime.ts',
  'packages/engine/src/solver4/proof-store.ts',
  'packages/engine/src/runtime/knowledge-constraints.ts',
  'packages/engine/src/runtime/model.ts',
  'packages/engine/src/runtime/structural-key.ts',
  'packages/engine/src/runtime/immutable-data.ts',
];
const fingerprints = () =>
  Object.fromEntries(files.map((file) => [file, sha(readFileSync(resolve(source, file)))]));
const before = fingerprints();
const { Solver4 } = await load('packages/engine/src/solver4/index.ts');
const { compileOfficial } = await load('packages/content/src/official/compile.ts');
const { DeductionRuntime } = await load('packages/engine/src/solver4/runtime.ts');
const { ConclusionStore } = await load('packages/engine/src/solver4/proof-store.ts');
const { ConstraintStore } = await load('packages/engine/src/runtime/knowledge-constraints.ts');
const c = JSON.parse(readFileSync(caseFile, 'utf8')) as CampaignCase;
const result = JSON.parse(gunzipSync(readFileSync(resultsFile)).toString()) as {
  four: MeasuredRun;
};
const batches = result.four.measurements
  .filter((m) => m.name === 'append-local' && m.through <= through)
  .map((m) => m.through);
assert.equal(batches.at(-1), through, 'Target must be an original completed append boundary');
const pack = compileOfficial(c.setup.module, c.setup.anniversary);
const start = batches.at(-2) ?? 0;
const prepare = () => {
  const solver = new Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 });
  solver.snapshot();
  let from = 0;
  for (const to of batches.slice(0, -1)) {
    solver.append(c.history.slice(from, to));
    solver.snapshot();
    from = to;
  }
  return solver;
};
// Bounded hash output avoids flattening a shared proof graph into one huge JSON string.
const digest = (value: unknown) => {
  const h = createHash('sha256');
  let buffer = '';
  const token = (s: string) => {
    buffer += s;
    if (buffer.length >= 65536) {
      h.update(buffer);
      buffer = '';
    }
  };
  const encode = (v: any): void => {
    if (Array.isArray(v)) {
      token('[');
      v.forEach((item, i) => {
        if (i) token(',');
        encode(item);
      });
      token(']');
    } else if (v && typeof v === 'object') {
      token('{');
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .forEach(([k, x], i) => {
          if (i) token(',');
          token(JSON.stringify(k));
          token(':');
          encode(x);
        });
      token('}');
    } else token(JSON.stringify(v) ?? 'null');
  };
  encode(value);
  h.update(buffer);
  return h.digest('hex');
};
const evidence = (solver: any) => {
  const v = solver.snapshot();
  return {
    candidates: digest(v.candidates),
    relations: digest(v.relations),
    proof: digest([v.conclusions, v.supports, v.coverage, v.assumptions]),
    inferenceRules: digest(solver.inferenceRules()),
    sourceTrace: digest(solver.sourceTrace()),
    conclusions: v.conclusions.length,
    supports: v.supports.length,
    stats: v.stats,
  };
};
type Clock = { calls: number; inclusiveMs: number; exclusiveMs: number };
function instrument() {
  const clocks: Record<string, Clock> = {},
    restores: (() => void)[] = [],
    stack: { children: number }[] = [];
  const wrap = (
    prototype: Record<string, any>,
    name: string,
    label: string,
    condition?: (args: unknown[]) => boolean,
  ) => {
    const original = prototype[name];
    if (typeof original !== 'function') return;
    prototype[name] = function (this: unknown, ...args: unknown[]) {
      if (condition && !condition(args)) return Reflect.apply(original, this, args);
      const frame = { children: 0 },
        at = performance.now();
      stack.push(frame);
      try {
        return Reflect.apply(original, this, args);
      } finally {
        const elapsed = performance.now() - at;
        stack.pop();
        if (stack.length) stack.at(-1)!.children += elapsed;
        const clock = (clocks[label] ??= { calls: 0, inclusiveMs: 0, exclusiveMs: 0 });
        clock.calls++;
        clock.inclusiveMs += elapsed;
        clock.exclusiveMs += elapsed - frame.children;
      }
    };
    restores.push(() => {
      prototype[name] = original;
    });
  };
  for (const name of [
    'append',
    'consume',
    'solveSteps',
    'publish',
    'publishRelation',
    'remember',
    'disclose',
  ])
    wrap(Solver4.prototype, name, 'solver.' + name);
  for (const name of [
    'consume',
    'consumeStep',
    'consumeLocal',
    'consumeNative',
    'branches',
    'deductions',
    'sourceReferences',
  ])
    wrap(DeductionRuntime.prototype, name, 'runtime.' + name);
  for (const name of ['define', 'support', 'setMany', 'ground'])
    wrap(ConclusionStore.prototype, name, 'proof.' + name);
  for (const name of ['propagate', 'execute', 'finishSettlement'])
    wrap(ConstraintStore.prototype, name, 'constraint.' + name);
  wrap(String.prototype, 'localeCompare', 'string.localeCompare');
  const dependencyKinds = new Set([
    'record',
    'assumption',
    'rules',
    'domain',
    'coverage',
    'conclusion',
  ]);
  wrap(
    JSON,
    'stringify',
    'encoding.dependencyKey',
    (args) =>
      Array.isArray(args[0]) &&
      args[0].length === 2 &&
      dependencyKinds.has(args[0][0]) &&
      typeof args[0][1] === 'string',
  );
  return {
    clocks,
    restore: () => {
      for (const restore of restores.reverse()) restore();
    },
  };
}
// Isolated hypothesis experiment: exact encoding memoization for the immutable
// string pair passed by dependency keys. Restored before snapshots/evidence.
function cacheDependencyKeys() {
  const original = JSON.stringify;
  const kinds = new Set(['record', 'assumption', 'rules', 'domain', 'coverage', 'conclusion']);
  const cache = new Map<string, Map<string, string>>();
  const cacheStats = { hits: 0, misses: 0 };
  JSON.stringify = function (...args: any[]) {
    const value = args[0];
    if (
      args.length === 1 &&
      Array.isArray(value) &&
      value.length === 2 &&
      kinds.has(value[0]) &&
      typeof value[1] === 'string'
    ) {
      let ids = cache.get(value[0]);
      if (!ids) cache.set(value[0], (ids = new Map()));
      let encoded = ids.get(value[1]);
      if (encoded === undefined) {
        cacheStats.misses++;
        encoded = Reflect.apply(original, JSON, args);
        ids.set(value[1], encoded!);
      } else cacheStats.hits++;
      return encoded!;
    }
    return Reflect.apply(original, JSON, args);
  };
  return {
    clocks: {} as Record<string, Clock>,
    cacheStats,
    restore() {
      JSON.stringify = original;
    },
  };
}
const samples = [];
let expected: ReturnType<typeof evidence> | undefined;
for (let repeat = 0; repeat < repeats; repeat++) {
  const solver = prepare(),
    wrapped =
      measurementMode === 'key-cache'
        ? cacheDependencyKeys()
        : measurementMode === 'plain'
          ? { clocks: {} as Record<string, Clock>, restore() {} }
          : instrument(),
    cpu = process.cpuUsage(),
    at = performance.now();
  let ms: number;
  try {
    solver.append(c.history.slice(start, through));
    ms = performance.now() - at;
  } finally {
    wrapped.restore();
  }
  const used = process.cpuUsage(cpu),
    actual = evidence(solver);
  if (expected) assert.deepEqual(actual, expected, 'Repeated target must preserve all evidence');
  expected = actual;
  samples.push({
    repeat,
    ms,
    cpuMs: (used.user + used.system) / 1000,
    ...('cacheStats' in wrapped && { keyCache: wrapped.cacheStats }),
    methods: Object.entries(wrapped.clocks)
      .sort((a, b) => b[1].exclusiveMs - a[1].exclusiveMs)
      .map(([name, clock]) => ({ name, ...clock })),
  });
}
if (measurementMode !== 'profile') {
  assert.deepEqual(fingerprints(), before, 'Selected source files changed during profiling');
  const record = {
    source: resolve(source),
    createdAt: new Date().toISOString(),
    node: process.version,
    case: c.id,
    inputSha256: sha(readFileSync(caseFile)),
    sourceHashes: before,
    from: start,
    through,
    mode: result.four.mode,
    measurementMode,
    samples,
    evidence: expected,
    note:
      measurementMode === 'plain'
        ? 'No method wrappers or CPU sampling. Original append and snapshot boundaries are replayed. Concurrent campaign can add wall-clock noise.'
        : 'Isolated diagnostic only: exact JSON encoding memoization for dependency kind/id string pairs during target append. No source edits; wrapper restored before evidence. Not a production implementation or established speedup.',
  };
  writeFileSync(output, JSON.stringify(record, null, 2));
  console.log(
    JSON.stringify({
      source,
      case: c.id,
      through,
      measurementMode,
      samples: samples.map((s) => s.ms),
      evidence: expected,
    }),
  );
  process.exit(0);
}
// CPU sampling is a distinct pass without method wrappers. Time excludes the
// prefix, profiler start/stop, snapshot/hash and compiler/import work.
const solver = prepare(),
  inspector = new Session();
inspector.connect();
const post = (method: string, params: object = {}) =>
  new Promise<any>((accept, reject) =>
    inspector.post(method, params, (error, value) => (error ? reject(error) : accept(value))),
  );
await post('Profiler.enable');
await post('Profiler.setSamplingInterval', { interval: 500 });
await post('Profiler.start');
const cpu = process.cpuUsage(),
  at = performance.now();
solver.append(c.history.slice(start, through));
const unwrappedMs = performance.now() - at,
  used = process.cpuUsage(cpu);
const { profile } = await post('Profiler.stop');
inspector.disconnect();
assert.deepEqual(
  evidence(solver),
  expected,
  'Method wrappers must preserve candidates, joint relations, reasons and source trace',
);
const nodes = new Map<number, any>(profile.nodes.map((n: any) => [n.id, n])),
  parents = new Map<number, number>();
for (const n of profile.nodes) for (const id of n.children ?? []) parents.set(id, n.id);
const self = new Map<string, number>(),
  inclusive = new Map<string, number>();
const key = (id: number) => {
  const f = nodes.get(id)!.callFrame;
  return JSON.stringify([f.functionName, f.url, f.lineNumber + 1]);
};
for (let i = 0; i < profile.samples.length; i++) {
  let id: number | undefined = profile.samples[i];
  const us = profile.timeDeltas[i] ?? 0,
    k = key(id!);
  self.set(k, (self.get(k) ?? 0) + us);
  const seen = new Set<string>();
  while (id !== undefined) {
    const ancestor = key(id);
    if (!seen.has(ancestor)) {
      inclusive.set(ancestor, (inclusive.get(ancestor) ?? 0) + us);
      seen.add(ancestor);
    }
    id = parents.get(id);
  }
}
const ranked = (map: Map<string, number>) =>
  [...map]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([k, us]) => {
      const [name, file, transformedLine] = JSON.parse(k);
      return { name, file, transformedLine, ms: us / 1000 };
    });
assert.deepEqual(fingerprints(), before, 'Selected source files changed during profiling');
const record = {
  source: resolve(source),
  createdAt: new Date().toISOString(),
  node: process.version,
  case: c.id,
  inputSha256: sha(readFileSync(caseFile)),
  sourceHashes: before,
  from: start,
  through,
  mode: result.four.mode,
  note: 'Diagnostic run under possible concurrent campaign/tests load. Inclusive method times overlap; exclusive time excludes other wrapped calls. CPU lines are tsx-transformed. Output identity is verified across wrapped and unwrapped runs.',
  observations: c.history.slice(start, through),
  original: result.four.measurements.find(
    (m) => m.name === 'append-local' && m.through === through,
  ),
  samples,
  unwrapped: { ms: unwrappedMs, cpuMs: (used.user + used.system) / 1000 },
  evidence: expected,
  cpuProfile: { intervalUs: 500, self: ranked(self), inclusive: ranked(inclusive) },
};
writeFileSync(output, JSON.stringify(record, null, 2));
console.log(
  JSON.stringify({
    case: c.id,
    through,
    source,
    output,
    samples: samples.map((s) => s.ms),
    unwrappedMs,
    topMethods: samples.at(-1)!.methods.slice(0, 6),
    topCpu: record.cpuProfile.self.slice(0, 6),
    evidence: expected,
  }),
);
