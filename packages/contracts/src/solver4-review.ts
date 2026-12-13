import type { PlayerView } from './game.js';
import type { Solver4View, Solver4Proposition, Solver4SourceTrace } from './solver4.js';
import type { CandidateClause } from './candidate-relations.js';

/** Review transport contains only the player's opening and current visible history. */
export interface Solver4ReviewInput {
  opening: PlayerView;
  current: PlayerView;
}
export interface Solver4ReviewView {
  revision: number;
  through: number;
  status: 'waiting' | 'awaiting-reveal' | 'running' | 'ready' | 'partial' | 'contradiction' | 'unsupported' | 'error';
  message?: string;
  candidates: Solver4View['candidates'];
  relation?: Extract<Solver4Proposition, { kind: 'relation' }>;
  /** Read-only display summaries. The complete solver relation above is unchanged. */
  setupRelations?: string[];
  recordRelations?: CandidateClause[];
  sourceTrace?: Solver4SourceTrace[];
  sourceRules?: Record<string, { owner: string; path: string; evidence: string[];
    deity: boolean; transferStudent: boolean }>;
  rosterBasis?: Solver4View['coverage']['rosterBasis'];
  pendingArrivalCharacters?: string[];
  joint?: Solver4View['coverage']['joint'];
}
export function pendingSolver4(
  revision: number,
  status: Solver4ReviewView['status'] = 'running',
): Solver4ReviewView {
  return { revision, through: 0, status, candidates: {} };
}

/** Review scheduling only: keep the complete history for the next revealed input. */
export function awaitingCardReveal(view: PlayerView): boolean {
  if (view.phase === 'mastermind-cards' || view.phase === 'protagonist-cards') return true;
  if (view.phase !== 'card-resolution') return false;
  return !view.observations.some((o) =>
    o.loop === view.loop && o.day === view.day && o.phase === 'card-resolution' &&
    o.type === 'cards' && Array.isArray(o.data.placements) &&
    o.data.placements.length > 0 && o.data.placements.every((p) => typeof p.kind === 'string'),
  );
}

export function deferredSolver4(revision: number, previous = pendingSolver4(-1)): Solver4ReviewView {
  if (previous.revision === revision && previous.status === 'awaiting-reveal') return previous;
  // `through` stays at the last computed evidence; the new revision only labels the display.
  return { ...previous, revision, status: 'awaiting-reveal', message: undefined };
}
