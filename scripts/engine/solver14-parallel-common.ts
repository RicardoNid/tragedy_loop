/** Durable campaign helpers. No solver or rule implementation is modified. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CandidateLiteral } from '../../packages/contracts/src/candidate-relations.js';

export const sha = (x: string | Buffer) => createHash('sha256').update(x).digest('hex');
export const transientFileError = (error: unknown) => ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException)?.code ?? '');
const retryClock = new Int32Array(new SharedArrayBuffer(4));
let jsonSequence = 0;
/** Bounded retry for Windows readers/scanners holding a destination open.
 * Never truncate the last good destination; unique temp names avoid writer collisions. */
export function json(file: string, value: unknown, replace = renameSync) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${++jsonSequence}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2));
    for (let attempt = 0; ; attempt++) {
      try { replace(temporary, file); break; }
      catch (error) {
        if (!transientFileError(error) || attempt >= 6) throw error;
        // At most 355ms total: parent watchdogs must not be blocked for long.
        Atomics.wait(retryClock, 0, 0, Math.min(100, 5 * 2 ** attempt));
      }
    }
  } finally {
    if (existsSync(temporary)) { try { rmSync(temporary); } catch { /* Preserve an owned orphan if Windows still holds it. */ } }
  }
}

/** Publishing a status/report must not reject a worker-completion promise. */
export function tryPublish(action: () => void, failed: (error: unknown) => void) {
  try { action(); return true; } catch (error) { failed(error); return false; }
}
export const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
export const esc = (x: unknown) => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export interface MethodClock { name: string; calls: number; inclusiveMs: number; exclusiveMs: number }
export function profiler(progress: (value: unknown) => void) {
  let active = false, clocks = new Map<string, MethodClock>(), last = 0;
  const stack: { name: string; start: number; children: number }[] = [], restores: (() => void)[] = [];
  const ranked = () => [...clocks.values()].sort((a, b) => b.exclusiveMs - a.exclusiveMs);
  const partial = () => ({ methods: ranked(), open: stack.map(x => ({ name: x.name, elapsedMs: performance.now() - x.start })) });
  return {
    wrap(proto: any, names: string[], prefix: string) {
      for (const name of names) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, name), original = descriptor?.value;
        if (typeof original !== 'function') continue;
        const label = prefix + '.' + name;
        proto[name] = function (this: any, ...args: any[]) {
          if (!active) return Reflect.apply(original, this, args);
          const f = { name: label, start: performance.now(), children: 0 }; stack.push(f);
          if (f.start - last > 1000) { last = f.start; progress(partial()); }
          try { return Reflect.apply(original, this, args); }
          finally {
            const ms = performance.now() - f.start; stack.pop();
            if (stack.length) stack.at(-1)!.children += ms;
            const c = clocks.get(label) ?? { name: label, calls: 0, inclusiveMs: 0, exclusiveMs: 0 };
            c.calls++; c.inclusiveMs += ms; c.exclusiveMs += Math.max(0, ms - f.children); clocks.set(label, c);
          }
        };
        restores.push(() => Object.defineProperty(proto, name, descriptor!));
      }
    },
    start() { clocks = new Map(); stack.length = 0; last = performance.now(); active = true; },
    stop() { active = false; return ranked(); },
    read() { return ranked().map(c => ({ ...c })); },
    restore() { active = false; restores.reverse().forEach(f => f()); },
  };
}

/** Exact same hypotheses on cloned native stores. Retained != witnessed. */
export function jointProbe(profiles: any[] | undefined, literals: CandidateLiteral[], compiler: any) {
  if (!profiles) return { judgment: 'unknown', reason: 'profiles unavailable' };
  let unknown = false, checked = 0;
  for (const profile of profiles) {
    if (!profile.active || !literals.filter(l => l.key.startsWith('rule:')).every(l => compiler.branchAccepts(profile, l))) continue;
    if (literals.some(l => !l.key.startsWith('rule:') && !profile.store.domains.has(compiler.nativeKey(l.key)))) { unknown = true; continue; }
    const copy = { ...profile, store: profile.store.clone({ checks: 0, removed: 0, branches: 0 }) };
    compiler.executeHypotheses([copy], { kind: 'hypothesis', literals }); checked++;
    if (copy.active && copy.store.propagate()) return { judgment: 'not-ruled-out', checked, survivingProfile: profile.id };
  }
  return { judgment: unknown ? 'unknown' : 'excluded', checked };
}
export const pointKey = (p: any) => `${p.batch}:${p.refined}`;
export function compareRuns(one: any, four: any) {
  const differences: any[] = [], timing: any[] = [], missing: any[] = [];
  const points = new Map(four.points.map((p: any) => [pointKey(p), p]));
  for (const a of one.points) {
    const b: any = points.get(pointKey(a));
    if (!b) { missing.push({ solver: '4', batch: a.batch, through: a.through }); continue; }
    const fields = [...new Set([...Object.keys(a.candidates), ...Object.keys(b.candidates)])].filter(k => /^(identity:|culprit:|rule:)/.test(k));
    const marginals = fields.flatMap<any>(key => {
      if (!a.candidates[key] || !b.candidates[key]) return [{ key, unavailable: !a.candidates[key] ? '1' : '4' }];
      const only1 = a.candidates[key].filter((v: string) => !b.candidates[key].includes(v));
      const only4 = b.candidates[key].filter((v: string) => !a.candidates[key].includes(v));
      return only1.length || only4.length ? [{ key, only1, only4 }] : [];
    });
    const joint = (a.probes ?? []).flatMap((p: any, i: number) => {
      const q = b.probes?.[i];
      if (!q || JSON.stringify(p.literals) !== JSON.stringify(q.literals)) return [{ index: i, incomparable: true }];
      return p.result.judgment === q.result.judgment ? [] : [{ index: i, literals: p.literals, one: p.result, four: q.result }];
    });
    const plotBranches = a.plotBranches && b.plotBranches ? {
      only1: a.plotBranches.filter((p: string) => !b.plotBranches.includes(p)), only4: b.plotBranches.filter((p: string) => !a.plotBranches.includes(p)),
    } : { unavailable: true };
    if (marginals.length || joint.length || plotBranches.only1?.length || plotBranches.only4?.length || plotBranches.unavailable || a.truthExcluded.length || b.truthExcluded.length)
      differences.push({ batch: a.batch, through: a.through, from: a.from, refined: a.refined, scope: a.scope,
        marginals, joint, plotBranches, truth1: a.truthExcluded, truth4: b.truthExcluded, coverage1: a.coverage, coverage4: b.coverage,
        evidence1: a.evidence, evidence4: b.evidence, classification: 'unadjudicated' });
  }
  const oneKeys = new Set(one.points.map(pointKey));
  missing.push(...four.points.filter((p: any) => !oneKeys.has(pointKey(p))).map((p: any) => ({ solver: '1', batch: p.batch, through: p.through })));
  const aggregate = (rows: any[]) => {
    const m = new Map<string, any>();
    for (const row of rows.filter(r => ['construct', 'append', 'refine', 'snapshot', 'joint-probe'].includes(r.name))) {
      const key = `${row.batch}:${row.refined}:${row.name}`;
      const old = m.get(key) ?? { ...row, ms: 0, cpuMs: 0, calls: 0 };
      old.ms += row.ms; old.cpuMs += row.cpuMs; old.calls++; m.set(key, old);
    }
    return m;
  };
  const bTimes = aggregate(four.measurements);
  for (const [key, a] of aggregate(one.measurements)) {
    const b = bTimes.get(key); if (!b) continue;
    const slow = Math.max(a.ms, b.ms), fast = Math.min(a.ms, b.ms), delta = slow - fast;
    timing.push({ key, batch: a.batch, through: a.through, name: a.name, scope: a.scope,
      oneMs: a.ms, fourMs: b.ms, oneCpuMs: a.cpuMs, fourCpuMs: b.cpuMs, calls1: a.calls, calls4: b.calls,
      slower: a.ms > b.ms ? '1' : '4', ratio: slow / Math.max(.001, fast), deltaMs: delta,
      significant: slow >= fast * 2 && delta >= 100, comparableWork: a.calls === b.calls });
  }
  const methodTimes = (rows: any[]) => {
    const map = new Map<string, any>();
    for (const step of rows) for (const method of step.methods ?? []) {
      if (!/^(constraint|causal|proof|runtime)\./.test(method.name)) continue;
      const key = `${step.batch}:${step.refined}:${step.name}:${method.name}`;
      const old = map.get(key) ?? { key, batch: step.batch, through: step.through, scope: step.scope, step: step.name, name: method.name, ms: 0, calls: 0 };
      old.ms += method.exclusiveMs; old.calls += method.calls; map.set(key, old);
    }
    return map;
  };
  const oneMethods = methodTimes(one.measurements), fourMethods = methodTimes(four.measurements), methodTiming: any[] = [];
  for (const [key, a] of oneMethods) {
    const b = fourMethods.get(key); if (!b) continue;
    const slow = Math.max(a.ms, b.ms), fast = Math.min(a.ms, b.ms);
    methodTiming.push({ ...a, oneMs: a.ms, fourMs: b.ms, calls1: a.calls, calls4: b.calls, slower: a.ms > b.ms ? '1' : '4',
      ratio: slow / Math.max(.001, fast), deltaMs: slow - fast, significant: slow >= fast * 2 && slow - fast >= 100 });
  }
  return { differences, timing, methodTiming, missing, firstDifference: differences[0],
    note: '联合探针比较同一 literals 在克隆原生约束中的排除结果；未排除不等于存在历史见证。抽样不证明联合解集相等。' };
}

export function stageProfile(measurements: any[]) {
  const stages = new Map<string, any>();
  for (const step of measurements.filter(s => ['construct', 'append', 'refine', 'snapshot'].includes(s.name))) {
    const key = step.scope.category;
    const stage = stages.get(key) ?? { phase: key, totalMs: 0, cpuMs: 0, operations: {}, methods: {} };
    stage.totalMs += step.ms; stage.cpuMs += step.cpuMs;
    stage.operations[step.name] = (stage.operations[step.name] ?? 0) + step.ms;
    for (const method of step.methods ?? []) stage.methods[method.name] = (stage.methods[method.name] ?? 0) + method.exclusiveMs;
    stages.set(key, stage);
  }
  return [...stages.values()].map(stage => ({ ...stage,
    operations: Object.entries(stage.operations).map(([name, ms]) => ({ name, ms, share: Number(ms) / stage.totalMs })).sort((a, b) => b.share - a.share),
    methods: Object.entries(stage.methods).map(([name, ms]) => ({ name, exclusiveMs: ms, phaseShare: Number(ms) / stage.totalMs })).sort((a, b) => b.phaseShare - a.phaseShare),
  }));
}
