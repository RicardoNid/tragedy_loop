import type {
  Actor,
  Choice,
  MastermindView,
  Observation,
  PlayerView,
} from '../../contracts/src/game.js';
import type { EngineState } from '../../engine/src/runtime/model.js';
import { project } from '../../engine/src/runtime/ports.js';

export type Mode = 'team' | 'seat';
export interface SeatInput {
  mode: Mode;
  actor: Actor;
  view: PlayerView | MastermindView;
  own: Choice[];
}

// The engine has a single team feed. Rebuild a seat feed on the host, before
// serializing anything. Team-only card reports lack owner in the wire format.
// Keep public reports and the holder's own receipts, never private team deltas.
function seatHistory(state: EngineState): Observation[] {
  if (state.announcementHold) throw Error('结算公告尚未完整发布。');
  const history = structuredClone(state.observations.public);
  // Public events retain their simultaneous groups and their own numbering.
  // Personal choices are kept separately in SeatInput.own.
  return history;
}

export function readSeat(state: EngineState, actor: Actor, mode: Mode): SeatInput {
  const view = project(state, actor);
  const team = mode === 'team' && actor !== 'mastermind';
  const own = state.choices
    .filter(
      (c) => (team ? c.actor !== 'mastermind' : c.actor === actor) && c.choice.kind !== 'start',
    )
    .map((c) => structuredClone(c.choice));
  if (actor !== 'mastermind' && !team) {
    view.hands = { [actor]: view.hands[actor]! };
    view.placements = view.placements.map((p) =>
      p.owner === actor || state.phase === 'card-resolution'
        ? p
        : { owner: p.owner, target: p.target },
    );
    view.observations = seatHistory(state);
    view.revision = view.observations.length + own.length;
    // This local nonce is for comparison only. It is never a transport command.
    if (view.decision)
      view.decision.id = [actor, view.revision, view.phase, view.decision.kind].join('/');
  }
  return { mode, actor, view, own };
}
