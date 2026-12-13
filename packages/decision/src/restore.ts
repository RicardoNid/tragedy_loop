import type { GameSetup } from '../../contracts/src/game.js';
import { LiveKnowledge } from '../../engine/src/runtime/knowledge-live.js';
import { canonical, type EngineState, type RulePack } from '../../engine/src/runtime/model.js';
import { initialPlacementView } from '../../engine/src/runtime/ports.js';
import { replay, type RecordedChoice } from '../../engine/src/runtime/replay.js';
import { readSeat, type SeatInput } from './seat.js';

/** A proposed explanation of the observed prefix, never the selected live game.
 * The caller declares the finite domain independently of the hidden answer. */
export interface Hypothesis {
  setup: GameSetup;
  choices: RecordedChoice[];
}
export interface Verification {
  checked: number;
  excluded: number;
  matched: number;
  unresolved: number;
}
export function restoreWorlds(
  pack: RulePack,
  input: SeatInput,
  hypotheses: readonly Hypothesis[],
  solverBudget = 4096,
) {
  const stats: Verification = { checked: 0, excluded: 0, matched: 0, unresolved: 0 };
  const worlds: EngineState[] = [];
  const solvers = new Map<string, LiveKnowledge>();
  const seen = new Set<string>();
  const key = canonical(input);
  for (const hypothesis of hypotheses) {
    const id = canonical(hypothesis);
    if (seen.has(id)) continue;
    seen.add(id);
    const { setup, choices } = hypothesis;
    if (
      setup.module !== pack.module ||
      setup.anniversary !== pack.anniversary ||
      setup.publicSpecialRules?.some((t) => t.trim())
    ) {
      stats.unresolved++;
      continue;
    }
    const boot = replay(pack, {
      setup,
      choices: choices.slice(0, choices[0]?.choice.kind === 'start' ? 1 : 0),
    });
    if (boot.status !== 'replayed') {
      stats.unresolved++;
      continue;
    }
    const opening = initialPlacementView(boot.state);
    // Solver 1 consumes a protagonist TEAM history. In seat mode never pass the
    // real team feed: test each hypothetical completion of private choices after
    // matching its public reports, local hand and receipts to the seat.
    const joint = input.mode === 'team' && input.actor !== 'mastermind';
    let state: EngineState | undefined;
    const restore = () => {
      const r = replay(pack, { setup, choices });
      if (r.status !== 'replayed') {
        stats.unresolved++;
        return;
      }
      if (canonical(readSeat(r.state, input.actor, input.mode)) !== key) {
        stats.excluded++;
        return;
      }
      return r.state;
    };
    if (!joint) {
      state = restore();
      if (!state) continue;
    }
    const observations = state ? state.observations.protagonists : input.view.observations;
    const solverKey = canonical([opening, observations]);
    let solver = solvers.get(solverKey);
    if (!solver) {
      solver = new LiveKnowledge(pack, opening, solverBudget);
      solver.update(observations, observations.length);
      solvers.set(solverKey, solver);
    }
    const result = solver.queryConfiguration(setup, false);
    stats.checked++;
    if (result === 'unknown') {
      stats.unresolved++;
      continue;
    }
    if (result === 'excluded') {
      // A matching forward witness contradicts an exclusion. Never strengthen
      // a recommendation by silently dropping that branch.
      if (state || restore()) stats.unresolved++;
      continue;
    }
    state ??= restore();
    if (!state) continue;
    worlds.push(state);
    stats.matched++;
  }
  return { worlds, stats };
}
