import { readFileSync } from 'node:fs';
import { completeObservationGroups, type GameSetup } from '../../packages/contracts/src/game.js';
import type { CandidateLiteral } from '../../packages/contracts/src/candidate-relations.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import type { CampaignCase } from './solver14-cases.js';

export interface Checkpoint {
  through: number; phase: string; loop: number; day: number; elapsedMs: number;
  status: string; complete: boolean; candidates: Record<string, string[]>; verified: Record<string, string[]>;
  truthExcluded: string[]; reasons: string[]; stats: unknown; refined?: boolean;
}
export function trueLiterals(setup: GameSetup): CandidateLiteral[] {
  return [...setup.characters.map(c => ({ key: 'identity:' + c.id, value: setup.anniversaryFragment === c.id ? '因果残片' : c.identity })),
    { key: 'rule:Y', value: setup.y }, ...setup.x.map(value => ({ key: 'rule:X', value })),
    ...setup.incidents.map(i => ({ key: 'culprit:' + i.day, value: i.culprit }))];
}

async function main() {
  const c = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as CampaignCase;
  const which = process.argv[3], start = performance.now(), pack = compileOfficial(c.setup.module, c.setup.anniversary);
  const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
  const stage = (name: string, through: number) => emit({ type: 'stage', name, through, elapsedMs: Math.round(performance.now() - start) });
  stage('construct', 0);
  const one = which === '1' ? new LiveKnowledge(pack, c.opening, 4000) : undefined;
  const four = which === '4' ? new Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 }) : undefined;
  const truth = trueLiterals(c.setup);
  function snapshot(through: number, refined = false) {
    stage('snapshot', through);
    const last = c.history[through - 1];
    const out: Checkpoint = { through, phase: last?.phase ?? c.opening.phase, loop: last?.loop ?? 1, day: last?.day ?? 1,
      elapsedMs: Math.round(performance.now() - start), status: '', complete: false, candidates: {}, verified: {}, truthExcluded: [], reasons: [], stats: {}, refined };
    if (one) {
      const v = one.snapshot();
      Object.assign(out, { status: v.status, complete: v.status === 'exact', reasons: v.reasons, stats: v.propagation });
      for (const [id, values] of Object.entries(v.identities)) out.candidates['identity:' + id] = values;
      for (const [day, values] of Object.entries(v.culprits)) out.candidates['culprit:' + day] = values;
      for (const type of ['X', 'Y']) out.candidates['rule:' + type] = v.rules.filter(n => pack.plots[n]?.type === type);
      if (v.verified) {
        for (const [id, values] of Object.entries(v.verified.identities)) out.verified['identity:' + id] = values;
        for (const [day, values] of Object.entries(v.verified.culprits)) out.verified['culprit:' + day] = values;
        for (const type of ['X', 'Y']) out.verified['rule:' + type] = v.verified.rules.filter(n => pack.plots[n]?.type === type);
      }
      const actual = new Map<string, string[]>();
      for (const l of truth) actual.set(l.key, [...(actual.get(l.key) ?? []), l.value]);
      actual.set('rule', [c.setup.y, ...c.setup.x]);
      for (const i of c.setup.incidents) { actual.set('event:' + i.day, [i.name]); actual.set('schedule:' + i.day, [JSON.stringify([i.name, i.culprit])]); }
      const relation = v.candidateRelations;
      for (const p of relation?.pairs ?? []) if (p.excluded.some(e => e.left.some(x => actual.get(p.left)?.includes(x)) && e.right.some(x => actual.get(p.right)?.includes(x))))
        out.truthExcluded.push('pair:' + p.left + '/' + p.right);
      // Unknown projection fields must not be treated as a false literal.
      for (const clause of relation?.observations ?? []) if (clause.alternatives.length && clause.alternatives.every(alt => alt.some(l => actual.has(l.key) && (!!actual.get(l.key)!.includes(l.value) === !!l.negated))))
        out.truthExcluded.push('clause:' + clause.observation);
      if (v.ruleCombinations && !v.ruleCombinations.some(p => p.y === c.setup.y && [...p.x].sort().join('|') === [...c.setup.x].sort().join('|')))
        out.truthExcluded.push('joint-plots');
    } else if (four) {
      const v = four.snapshot();
      Object.assign(out, { status: v.status, complete: v.coverage.status === 'complete' && v.coverage.exhaustiveSources,
        reasons: v.coverage.reasons, stats: { ...v.stats, coverage: v.coverage, conclusions: v.conclusions.length, supports: v.supports.length } });
      for (const [key, values] of Object.entries(v.candidates)) out.candidates[key] = Object.entries(values).filter(([, flag]) => flag !== 'excluded').map(([value]) => value);
      stage('joint-probe', through);
      if (four.compatible(truth) === 'excluded') out.truthExcluded.push('joint-true-script');
    }
    for (const l of truth) if (out.candidates[l.key] && !out.candidates[l.key]!.includes(l.value)) out.truthExcluded.push(l.key + '=' + l.value);
    emit({ type: 'checkpoint', checkpoint: out });
  }
  snapshot(0);
  let through = 0, buffered: typeof c.history = [];
  const stopAt = Number(process.env.SOLVER14_STOP_AT ?? Infinity);
  const groups = completeObservationGroups(c.history, true).filter(g => g.at(-1)!.sequence <= stopAt);
  for (const [index, group] of groups.entries()) {
    buffered.push(...group);
    const milestone = process.env.SOLVER14_MODE === 'incremental' || index === groups.length - 1 ||
      group.length > 1 || group.some(o => ['incident', 'failure', 'victory', 'identity', 'refused', 'no-effect'].includes(o.type) ||
        o.completion && ['incident', 'day-end', 'loop-end', 'protagonist-abilities'].includes(o.completion.phase));
    if (!milestone) continue;
    stage('append-local', group.at(-1)!.sequence);
    if (one) one.append(buffered, through, through + buffered.length);
    four?.append(buffered);
    through += buffered.length; buffered = [];
    snapshot(through);
  }
  if (process.env.SOLVER14_NO_REFINE) { emit({ type: 'done', elapsedMs: Math.round(performance.now() - start) }); return; }
  stage('bounded-refinement', through);
  if (one) { one.verifyAll(); one.tick(150, 2000); }
  if (four) four.refine(128);
  snapshot(through, true);
  emit({ type: 'done', elapsedMs: Math.round(performance.now() - start) });
}
// Kept as a separate process: a synchronous solver step can exceed its soft work budget.
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-worker.ts')) main().catch(error => {
  process.stdout.write(JSON.stringify({ type: 'error', error: String(error?.stack ?? error) }) + '\n'); process.exitCode = 1;
});
