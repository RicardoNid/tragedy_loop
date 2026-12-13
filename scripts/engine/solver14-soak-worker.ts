import { readFileSync, writeFileSync } from 'node:fs';
import { completeObservationGroups, type GameSetup } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { randomSetup, generateCase, type CampaignCase } from './solver14-cases.js';
import { trueLiterals, type Checkpoint } from './solver14-worker.js';

export interface Measurement {
  name: string;
  through: number;
  refined: boolean;
  ms: number;
  cpuMs: number;
}
const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
function measure<T>(name: string, through: number, refined: boolean, operation: () => T): T {
  emit({ type: 'stage', name, through, refined });
  const start = performance.now(),
    cpu = process.cpuUsage();
  const value = operation(),
    elapsed = performance.now() - start,
    used = process.cpuUsage(cpu);
  emit({
    type: 'measurement',
    measurement: { name, through, refined, ms: elapsed, cpuMs: (used.user + used.system) / 1000 },
  });
  return value;
}

function solve(file: string, which: string, mode: string) {
  const c = JSON.parse(readFileSync(file, 'utf8')) as CampaignCase,
    start = performance.now();
  const pack = measure('compile', 0, false, () =>
    compileOfficial(c.setup.module, c.setup.anniversary),
  );
  const one =
    which === '1'
      ? measure('construct', 0, false, () => new LiveKnowledge(pack, c.opening, 4000))
      : undefined;
  const four =
    which === '4'
      ? measure(
          'construct',
          0,
          false,
          () => new Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 }),
        )
      : undefined;
  if (!one && !four) throw Error('Unknown solver');
  const truth = trueLiterals(c.setup);
  function snapshot(through: number, refined = false) {
    const last = c.history[through - 1];
    const out: Checkpoint = {
      through,
      phase: last?.phase ?? c.opening.phase,
      loop: last?.loop ?? 1,
      day: last?.day ?? 1,
      elapsedMs: performance.now() - start,
      status: '',
      complete: false,
      candidates: {},
      verified: {},
      truthExcluded: [],
      reasons: [],
      stats: {},
      refined,
    };
    if (one) {
      const v = measure('snapshot', through, refined, () => one.snapshot());
      Object.assign(out, {
        status: v.status,
        complete: v.status === 'exact',
        reasons: v.reasons,
        stats: v.propagation,
      });
      for (const [id, values] of Object.entries(v.identities))
        out.candidates['identity:' + id] = values;
      for (const [day, values] of Object.entries(v.culprits))
        out.candidates['culprit:' + day] = values;
      for (const type of ['X', 'Y'])
        out.candidates['rule:' + type] = v.rules.filter((n) => pack.plots[n]?.type === type);
      if (v.verified) {
        for (const [id, values] of Object.entries(v.verified.identities))
          out.verified['identity:' + id] = values;
        for (const [day, values] of Object.entries(v.verified.culprits))
          out.verified['culprit:' + day] = values;
        for (const type of ['X', 'Y'])
          out.verified['rule:' + type] = v.verified.rules.filter(
            (n) => pack.plots[n]?.type === type,
          );
      }
      const actual = new Map<string, string[]>();
      for (const l of truth) actual.set(l.key, [...(actual.get(l.key) ?? []), l.value]);
      actual.set('rule', [c.setup.y, ...c.setup.x]);
      for (const i of c.setup.incidents) {
        actual.set('event:' + i.day, [i.name]);
        actual.set('schedule:' + i.day, [JSON.stringify([i.name, i.culprit])]);
      }
      for (const p of v.candidateRelations?.pairs ?? [])
        if (
          p.excluded.some(
            (e) =>
              e.left.some((x) => actual.get(p.left)?.includes(x)) &&
              e.right.some((x) => actual.get(p.right)?.includes(x)),
          )
        )
          out.truthExcluded.push('pair:' + p.left + '/' + p.right);
      for (const clause of v.candidateRelations?.observations ?? [])
        if (
          clause.alternatives.length &&
          clause.alternatives.every((alt) =>
            alt.some(
              (l) => actual.has(l.key) && !!actual.get(l.key)!.includes(l.value) === !!l.negated,
            ),
          )
        )
          out.truthExcluded.push('clause:' + clause.observation);
      if (
        v.ruleCombinations &&
        !v.ruleCombinations.some(
          (p) => p.y === c.setup.y && [...p.x].sort().join('|') === [...c.setup.x].sort().join('|'),
        )
      )
        out.truthExcluded.push('joint-plots');
    } else {
      const v = measure('snapshot', through, refined, () => four!.snapshot());
      Object.assign(out, {
        status: v.status,
        complete: v.coverage.status === 'complete' && v.coverage.exhaustiveSources,
        reasons: v.coverage.reasons,
        stats: { ...v.stats, conclusions: v.conclusions.length, supports: v.supports.length },
      });
      for (const [key, values] of Object.entries(v.candidates))
        out.candidates[key] = Object.entries(values)
          .filter(([, flag]) => flag !== 'excluded')
          .map(([value]) => value);
    }
    for (const l of truth)
      if (out.candidates[l.key] && !out.candidates[l.key]!.includes(l.value))
        out.truthExcluded.push(l.key + '=' + l.value);
    emit({ type: 'checkpoint', checkpoint: out });
  }
  snapshot(0);
  let through = 0,
    buffered: typeof c.history = [];
  const groups = completeObservationGroups(c.history, true);
  for (const [index, group] of groups.entries()) {
    buffered.push(...group);
    const milestone =
      mode === 'incremental' ||
      index === groups.length - 1 ||
      group.length > 1 ||
      group.some(
        (o) =>
          ['incident', 'failure', 'victory', 'identity', 'refused', 'no-effect'].includes(o.type) ||
          (o.completion &&
            ['incident', 'day-end', 'loop-end', 'protagonist-abilities'].includes(
              o.completion.phase,
            )),
      );
    if (!milestone) continue;
    const end = through + buffered.length;
    measure('append-local', end, false, () => {
      one?.append(buffered, through, end);
      four?.append(buffered);
    });
    through = end;
    buffered = [];
    snapshot(through);
  }
  measure('bounded-refinement', through, true, () => {
    if (one) {
      one.verifyAll();
      one.tick(150, 2000);
    }
    if (four) four.refine(128);
  });
  snapshot(through, true);
  // Validate the known forward witness only after all performance measurements.
  // queryConfiguration can populate search caches, so it must not warm later timed updates.
  const joint = measure('joint-validation', through, true, () =>
    one ? one.queryConfiguration(c.setup, false) : four!.compatible(truth),
  );
  emit({ type: 'joint', through, result: joint, firstDeviationKnown: false });
  emit({
    type: 'done',
    elapsedMs: performance.now() - start,
    maxRssKb: process.resourceUsage().maxRSS,
  });
}

function main() {
  const [command, file, ...args] = process.argv.slice(2);
  if (command === 'generate') {
    const [script, module, anniversary, seed, path, theme] = args;
    const c = measure('generate-and-replay', 0, false, () => {
      const pack = compileOfficial(module as GameSetup['module'], anniversary === 'true');
      return generateCase(
        Number(script),
        randomSetup(pack, Number(seed), Number(theme)),
        Number(seed),
        Number(path),
        ['arrivals', 'territory', 'copy-and-transform'][Number(theme)]!,
      );
    });
    if (c.forward !== 'complete' || c.replay !== 'replayed')
      throw Error('Incomplete generated path: ' + c.forward);
    writeFileSync(file!, JSON.stringify(c));
    emit({ type: 'done', case: c.id, observations: c.history.length });
  } else if (command === 'solve') solve(file!, args[0]!, args[1]!);
  else throw Error('Unknown worker command');
}
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-soak-worker.ts')) {
  try {
    main();
  } catch (error) {
    emit({ type: 'error', error: String((error as Error).stack ?? error) });
    process.exitCode = 1;
  }
}
