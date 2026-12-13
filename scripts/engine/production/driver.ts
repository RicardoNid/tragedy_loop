import { createHash } from 'node:crypto';
import { awaitingFirstPlacement, type PlayerView } from '../../../packages/contracts/src/game.js';
import { awaitingCardReveal, type Solver4ReviewView } from '../../../packages/contracts/src/solver4-review.js';
import { compileOfficial } from '../../../packages/content/src/official/compile.js';
import { initialize, initializeDiscussion, advance } from '../../../packages/engine/src/runtime/engine.js';
import { project } from '../../../packages/engine/src/runtime/ports.js';
import type { Solver4 } from '../../../packages/engine/src/solver4/index.js';
import { ReviewSolver4 } from '../../../apps/server/src/solver4-runner.js';
import type { CampaignCase } from '../solver14-cases.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
/** Same content-addressed DAG encoding as the core refinement probe. */
export function evidenceHasher() {
  type Item = { hash: string; immutable: boolean };
  const cache = new WeakMap<object, Item>(), primitives = new Map<unknown, Item>();
  const visit = (value: unknown, current: WeakMap<object, Item>): Item => {
    if (value === null || typeof value !== 'object') {
      let item = primitives.get(value);
      if (!item) { item = { hash: sha('p:' + (JSON.stringify(value) ?? 'null')), immutable: true }; primitives.set(value, item); }
      return item;
    }
    const known = cache.get(value) ?? current.get(value); if (known) return known;
    const pairs = Array.isArray(value)
      ? Array.from(value, child => ['', visit(child, current)] as const)
      : Object.entries(value).filter(([, child]) => child !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => [key, visit(child, current)] as const);
    const item = { hash: sha(JSON.stringify([Array.isArray(value) ? 'array' : 'object', pairs.map(([key, child]) => [key, child.hash])])),
      immutable: Object.isFrozen(value) && pairs.every(([, child]) => child.immutable) };
    if (item.immutable) cache.set(value, item); current.set(value, item); return item;
  };
  return (value: unknown) => visit(value, new WeakMap()).hash;
}
export interface Prepared {
  id: string; through: number; opening: PlayerView;
  frames: { command: number; choice: string; engineRevision: number; current: PlayerView;
    gate?: 'first-placement' | 'card-reveal' }[];
  truth: { key: string; value: string }[];
  note: string;
}
export function prepare(c: CampaignCase, through = c.history.length): Prepared {
  const pack = compileOfficial(c.setup.module, c.setup.anniversary), hash = evidenceHasher();
  const initial = (c.choices[0]?.choice.kind === 'start' ? initialize : initializeDiscussion)(pack, c.setup, 100000);
  if (!initial.state) throw Error('Forward initialization rejected');
  let state = initial.state;
  const frames: Prepared['frames'] = [];
  const retain = (command: number, choice: string) => {
    const current = project(state, 'p0');
    if (hash(current.observations) !== hash(c.history.slice(0, current.observations.length)))
      throw Error('Public history differs at command ' + command);
    if (current.observations.length <= through) frames.push({ command, choice, engineRevision: state.revision, current,
      gate: awaitingFirstPlacement(current) ? 'first-placement' : awaitingCardReveal(current) ? 'card-reveal' : undefined });
  };
  retain(-1, 'initialize');
  for (const [command, input] of c.choices.entries()) {
    if (!state.pending) throw Error('Missing decision at ' + command);
    const result = advance(pack, state, input.actor, { id: 'production-replay-' + command,
      expectedRevision: state.revision, decisionId: state.pending.id, choice: input.choice }, 100000);
    if (result.status === 'rejected' || result.status === 'paused') throw Error('Forward replay did not complete ' + command);
    state = result.state; retain(command, input.choice.kind);
  }
  if (state.observations.protagonists.length !== c.history.length || frames.at(-1)?.current.observations.length !== through)
    throw Error('Requested through must be an actual returned command boundary');
  return { id: c.id, through, opening: c.opening, frames,
    truth: [...c.setup.characters.map(c0 => ({ key: 'identity:' + c0.id, value: c.setup.anniversaryFragment === c0.id ? '因果残片' : c0.identity })),
      { key: 'rule:Y', value: c.setup.y }, ...c.setup.x.map(value => ({ key: 'rule:X', value })),
      ...c.setup.incidents.map(i => ({ key: 'culprit:' + i.day, value: i.culprit }))],
    note: 'Current views come from actual forward project(state,p0), including public revision and decision. Opening retains the campaign controlled public-roster assumption. Fixed slices model client dispatch/gates/restarts, not the real 100ms timer.' };
}
export interface RunOptions { work: number; slices: number; joint?: boolean }
/** One actual worker lifetime. Browser controller creates a fresh worker at
 * every recorded generation; Node uses fresh runner instances in one process. */
export function createWorkerSession(opening: PlayerView, truth: Prepared['truth'], options: RunOptions, emit: (event: any) => void) {
  if (!Number.isSafeInteger(options.work) || options.work < 1 || !Number.isSafeInteger(options.slices) || options.slices < 0)
    throw Error('Invalid fixed budget');
  const runner = new ReviewSolver4(), hash = evidenceHasher();
  let latest: Solver4ReviewView['status'] = 'waiting', revision = -1, generation = 0, frame = -1, through = 0, command = -1;
  const measure = <T>(name: string, action: () => T): T => {
    emit({ type: 'stage', name, frame, through, generation });
    const began = performance.now(); const value = action();
    emit({ type: 'measurement', measurement: { name, frame, through, generation, ms: performance.now() - began } }); return value;
  };
  const core = () => (runner as unknown as { solver?: Solver4 }).solver;
  function checkpoint(refined: boolean, slice: number) {
    const solver = core(); if (!solver) return;
    const view = measure('core-snapshot', () => solver.snapshot());
    const digests = measure('evidence-digest', () => ({ candidates: hash(view.candidates), relations: hash(view.relations),
      proof: hash({ conclusions: view.conclusions, supports: view.supports, assumptions: view.assumptions,
        inferences: solver.inferenceRules(), sources: solver.sourceTrace() }), coverage: hash(view.coverage) }));
    emit({ type: 'checkpoint', checkpoint: { frame, command, generation,
      through: view.through, revision, status: view.status, clientStatus: latest, refined, slice, work: options.work,
      coverage: view.coverage, digests,
      truthExcluded: truth.filter(l => view.candidates[l.key]?.[l.value] === 'excluded') } });
  }
  const instrumented = runner as any, publish = instrumented.publish;
  instrumented.publish = function (snapshot: unknown) {
    const began = performance.now();
    try { return publish.call(this, snapshot); }
    finally { emit({ type: 'measurement', measurement: { name: 'publish-inclusive', frame, through, generation, ms: performance.now() - began } }); }
  };
  return {
    step(item: Prepared['frames'][number], index: number, workerGeneration: number) {
      frame = index; generation = workerGeneration; command = item.command;
      through = item.current.observations.length; revision = item.current.revision;
      latest = measure('adapter-update-inclusive', () => runner.update({ opening, current: item.current })).status;
      checkpoint(false, 0);
      for (let slice = 1; slice <= options.slices && latest === 'partial'; slice++) {
        latest = measure('adapter-refine-inclusive', () => runner.refine(options.work)).status;
        checkpoint(true, slice);
      }
      return latest;
    },
    joint() {
      if (core()) emit({ type: 'joint', through, result: measure('terminal-joint-outside-timing', () => core()!.compatible(truth)) });
    },
  };
}
export function run(prepared: Prepared, options: RunOptions, emit: (event: any) => void) {
  let session: ReturnType<typeof createWorkerSession> | undefined;
  let latest: Solver4ReviewView['status'] = 'waiting', revision = -1, generation = 0;
  let frame = -1, through = 0; const start = performance.now();
  for (const [index, item] of prepared.frames.entries()) {
    frame = index; through = item.current.observations.length;
    const base = { type: 'dispatch', frame, command: item.command, choice: item.choice, through,
      engineRevision: item.engineRevision, publicRevision: item.current.revision, phase: item.current.phase };
    if (awaitingFirstPlacement(item.current)) {
      revision = item.current.revision; latest = 'waiting'; emit({ ...base, action: 'gate-first-placement', generation }); continue;
    }
    if (awaitingCardReveal(item.current)) {
      const terminated = !!session && (latest === 'running' || latest === 'partial');
      if (terminated) session = undefined;
      revision = item.current.revision; latest = 'awaiting-reveal';
      emit({ ...base, action: 'gate-card-reveal', terminated, generation }); continue;
    }
    let created = false;
    if (!session) {
      session = createWorkerSession(prepared.opening, prepared.truth, options, emit);
      generation++; revision = -1; created = true;
    }
    if (item.current.revision === revision) {
      emit({ ...base, action: 'skip-same-public-revision', generation }); continue;
    }
    revision = item.current.revision;
    emit({ ...base, action: 'deliver', created, generation, work: options.work, slices: options.slices });
    latest = session.step(item, frame, generation);
  }
  // Terminal query cannot warm any later update/refine in this fresh worker.
  if (options.joint) session?.joint();
  emit({ type: 'done', status: 'complete', through, generation, elapsedMs: performance.now() - start,
    note: 'Node diagnostic resets runner per generation within one process; browser controller physically recreates workers. Completion is not exhaustive native search.' });
}
