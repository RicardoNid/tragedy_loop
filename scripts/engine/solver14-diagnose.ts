import { readFileSync, writeFileSync } from 'node:fs';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';
import { replay } from '../../packages/engine/src/runtime/replay.js';
import { currentIdentity } from '../../packages/engine/src/runtime/expressions.js';
import { trueLiterals } from './solver14-worker.js';
import type { CampaignCase } from './solver14-cases.js';

// Reproduce a first-divergence prefix without supplying the true script to either solver.
const c = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as CampaignCase;
const through = Number(process.argv[3]);
const fullPack = compileOfficial(c.setup.module, c.setup.anniversary);
const mode = process.argv[5] ?? 'full';
const pack = mode === 'plots' ? { ...fullPack, plots: Object.fromEntries([c.setup.y, ...c.setup.x].map(n => [n, fullPack.plots[n]!])) } : fullPack;
const four = mode === 'one' ? undefined : new Solver4(pack, c.opening, 'protagonists', { nativeWorkLimit: 0 });
const one = new LiveKnowledge(pack, c.opening, 4000);
const start = Math.max(0, through - 2), truth = trueLiterals(c.setup);
four?.append(c.history.slice(0, start)); one.append(c.history.slice(0, start), 0, start);
const checkpoints = [];
for (let end = start; end <= through; end++) {
  if (end > start) { four?.append([c.history[end - 1]!]); one.append([c.history[end - 1]!], end - 1, end); }
  const a = one.snapshot(), b = four?.snapshot();
  checkpoints.push({ through: end, one: { status: a.status, identities: a.identities, rules: a.rules, ruleCombinations: a.ruleCombinations, scope: a.scope },
    oneTrueConfiguration: end === through ? one.queryConfiguration(c.setup, false) : undefined,
    four: b && { status: b.status, candidates: b.candidates, compatible: four!.compatible(truth), coverage: b.coverage }, observation: c.history[end - 1] });
}
const result = replay(fullPack, { setup: c.setup, choices: c.choices, expectedObservations: { protagonists: c.history }, stepBudget: 100000 });
const nativeState = replay(pack, { setup: c.setup, choices: c.choices.slice(0, c.choices.findIndex((_, i) => {
  const p = replay(pack, { setup: c.setup, choices: c.choices.slice(0, i + 1), stepBudget: 100000 });
  return p.status === 'replayed' && p.state.observations.protagonists.length >= through;
}) + 1), stepBudget: 100000 });
const state = nativeState.status === 'replayed' ? nativeState.state : undefined;
const output = { case: c.id, seed: c.seed, pathSeed: c.pathSeed, mode, scope: mode === 'plots' ? 'conditional diagnostic with main and subplots fixed, not the full-module campaign' : 'full module', trueJoint: truth, replay: result.status,
  checkpoints, sourceTrace: four?.sourceTrace().filter(t => t.observation >= start),
  native: state && { through: state.observations.protagonists.length, boards: state.boards,
    incidentAreas: Object.fromEntries(Object.entries(state.flags).filter(([key]) => key.startsWith('incident-trigger-area:'))),
    characters: Object.values(state.characters).map(x => ({ id: x.id, character: x.character, status: x.status, identity: x.identity, currentIdentity: currentIdentity(state, x.id), initialArea: x.initialArea, area: x.area, counters: x.counters })) } };
writeFileSync(process.argv[4]!, JSON.stringify(output, null, 2));
console.log(JSON.stringify({ case: c.id, mode, checkpoints: checkpoints.map(p => ({ through: p.through, result4: p.four?.compatible, query1: p.oneTrueConfiguration })), native: output.native }));
