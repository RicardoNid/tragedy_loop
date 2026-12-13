import type { Actor, CardKind, Choice, PlayerView } from '../../contracts/src/game.js';
import { advanceSearchBranch, resume } from '../../engine/src/runtime/engine.js';
import { canonical, type EngineState, type RulePack } from '../../engine/src/runtime/model.js';
import { enumerateChoices } from '../../engine/src/runtime/replay.js';
import { readSeat, type SeatInput } from './seat.js';
import { restoreWorlds, type Hypothesis, type Verification } from './restore.js';

export interface FixedPlay {
  actor: Actor;
  kind: CardKind;
  target: string;
}
export interface Task {
  input: SeatInput;
  hypotheses: readonly Hypothesis[];
  /** Public exercise conditions for remaining plays of the current day only. */
  fixed?: readonly FixedPlay[];
  solverBudget?: number;
  maxSteps?: number;
  maxDepth?: number;
}
type Outcome = 'win' | 'fails' | 'unknown';
export interface Progress extends Verification {
  steps: number;
  tested: number;
}
export type Advice = { scope: 'finite'; stats: Progress } & (
  | { status: 'ready'; choice: Choice }
  | { status: 'waiting' | 'unavailable' | 'silent'; reason: string }
);

// Only a move-ordering heuristic. Winning lines must survive forward checks.
// Returning a score based on a secret identity here would bias the first proof.
function priority(view: PlayerView, choice: Choice) {
  if (choice.kind === 'pass') return 1;
  if (choice.kind !== 'cards') return 0;
  let score = 0;
  for (const placement of choice.placements) {
    const c = view.characters.find((x) => x.id === placement.target);
    const kind = view.hands[view.decision!.actor]?.find((card) => card.id === placement.card)?.kind;
    if (!c || !kind) continue;
    if (kind === 'goodwill+1' || kind === 'goodwill+2')
      score += c.counters.goodwill * 5 + (kind === 'goodwill+1' ? 1 : 0);
    if (
      (kind === 'horizontal' || kind === 'vertical') &&
      view.characters.filter((x) => x.status === 'alive' && x.area === c.area).length === 2
    )
      score += 10;
    if (kind === 'paranoia-1') score += c.counters.paranoia;
  }
  return score;
}

function fixedFor(state: EngineState, task: Task) {
  const actor = state.pending!.actor;
  if (
    state.pending!.kind !== 'cards' ||
    actor === 'mastermind' ||
    state.loop !== task.input.view.loop ||
    state.day !== task.input.view.day
  )
    return [];
  return task.fixed ?? [];
}

function permitted(s: EngineState, ch: Choice, task: Task) {
  if (ch.kind !== 'cards') return true;
  const fixed = fixedFor(s, task);
  const actor = s.pending!.actor;
  return fixed.every((f) =>
    f.actor === actor
      ? ch.placements.some(
          (p) => p.target === f.target && s.cards.some((c) => c.id === p.card && c.kind === f.kind),
        )
      : ch.placements.every((p) => p.target !== f.target),
  );
}

/** Small menus are ordered together. Large card products are lazy, so a
 * budget smaller than the number of legal combinations still buys search. */
function* proposed(state: EngineState, view: PlayerView, task: Task) {
  const batch: { choice: Choice; score: number; key: string }[] = [];
  function* drain() {
    batch.sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const item of batch) yield item.choice;
    batch.length = 0;
  }
  for (const choice of enumerateChoices(state)) {
    if (!permitted(state, choice, task)) continue;
    batch.push({ choice, score: priority(view, choice), key: canonical(choice) });
    if (batch.length === 256) yield* drain();
  }
  yield* drain();
}

const cap = Symbol('work limit');
/** Sound sufficient condition over a declared finite exercise.
 * Pick a common action for indistinguishable worlds. Only the team's
 * uninterrupted placement sequence may cooperate. Every other later choice
 * is universally quantified, including the opponent's optional pass. */
export function advise(pack: RulePack, task: Task, progress?: (message: Progress) => void): Advice {
  const { input } = task;
  const { view, actor, mode } = input;
  const stats: Progress = {
    checked: 0,
    excluded: 0,
    matched: 0,
    unresolved: 0,
    steps: 0,
    tested: 0,
  };
  const stop = (status: 'waiting' | 'unavailable' | 'silent', reason: string): Advice => ({
    scope: 'finite',
    status,
    reason,
    stats,
  });
  if (
    !view.decision ||
    view.decision.actor !== actor ||
    view.winner ||
    view.phase === 'final-guess' ||
    view.phase === 'discussion' ||
    view.phase === 'briefing' ||
    ['guess', 'continue'].includes(view.decision.kind)
  )
    return stop('silent', '此时不提供建议。');
  if (
    !['FS', 'BTX'].includes(pack.module) ||
    pack.module !== view.module ||
    pack.anniversary !== view.anniversary
  )
    return stop('unavailable', '规则版本不匹配。');
  if (!task.hypotheses.length) return stop('waiting', '还没有完整的候选记录。');
  if (
    [task.maxSteps, task.maxDepth, task.solverBudget].some(
      (n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
    )
  )
    return stop('unavailable', '计算预算无效。');
  const checked = restoreWorlds(pack, input, task.hypotheses, task.solverBudget);
  Object.assign(stats, checked.stats);
  progress?.({ ...stats });
  if (stats.unresolved) return stop('waiting', '求解器 1 或正向重放还有待核验的分支。');
  if (!stats.matched) return stop('unavailable', '题设候选中没有与当前记录一致的局面。');
  const side = actor === 'mastermind' ? 'mastermind' : 'protagonists';
  const limit = task.maxSteps ?? 24000;
  const depth = task.maxDepth ?? 32;
  const tick = () => {
    if (stats.steps >= limit) throw cap;
    if (++stats.steps % 128 === 0) progress?.({ ...stats });
  };
  const next = (state: EngineState, choice: Choice) => {
    tick();
    const p = state.pending!;
    let r = advanceSearchBranch(pack, state, p.actor, {
      id: 'decision-' + state.revision,
      expectedRevision: state.revision,
      decisionId: p.id,
      choice,
    });
    while (r.status === 'paused') {
      tick();
      if (r.state.diagnostic) return;
      r = resume(pack, r.state, 10000);
    }
    if (r.status !== 'rejected') return r.state;
  };
  function all(state: EngineState, left: number): Outcome {
    if (state.winner) return state.winner === side ? 'win' : 'fails';
    if (
      left <= 0 ||
      !state.pending ||
      state.phase === 'discussion' ||
      state.pending.kind === 'guess'
    )
      return 'unknown';
    let found = false;
    for (const choice of enumerateChoices(state)) {
      if (!permitted(state, choice, task)) continue;
      found = true;
      const child = next(state, choice);
      const value = child ? all(child, left - 1) : 'unknown';
      // One unproved legal reply already prevents a universal certificate.
      if (value !== 'win') return value;
    }
    return found ? 'win' : 'unknown';
  }
  function joint(
    worlds: EngineState[],
    left: number,
    root: boolean,
  ): { value: Outcome; choice?: Choice } {
    const first = worlds[0]!;
    const turn = first.pending!;
    if (left <= 0) return { value: 'unknown' };
    const current = readSeat(first, turn.actor, mode);
    const menuKey = canonical(current);
    if (
      !worlds.every(
        (s) =>
          s.pending?.actor === turn.actor && canonical(readSeat(s, turn.actor, mode)) === menuKey,
      )
    )
      return { value: 'unknown' };
    let unknown = false,
      found = false;
    for (const choice of proposed(first, current.view, task)) {
      found = true;
      if (root) stats.tested++;
      const children: EngineState[] = [];
      for (const s of worlds) {
        const child = next(s, choice);
        if (!child) break;
        children.push(child);
      }
      if (children.length !== worlds.length) {
        unknown = true;
        continue;
      }
      if (
        mode === 'team' &&
        side === 'protagonists' &&
        turn.kind === 'cards' &&
        children.every(
          (s) =>
            s.phase === 'protagonist-cards' &&
            s.pending?.kind === 'cards' &&
            s.pending.actor !== 'mastermind',
        )
      ) {
        const r = joint(children, left - 1, false);
        if (r.value === 'win') return { value: 'win', choice };
        if (r.value === 'unknown') unknown = true;
      } else {
        let safe = true;
        for (const child of children) {
          const v = all(child, left - 1);
          if (v !== 'win') {
            safe = false;
            if (v === 'unknown') unknown = true;
            break;
          }
        }
        if (safe) return { value: 'win', choice };
      }
    }
    return { value: !found || unknown ? 'unknown' : 'fails' };
  }
  try {
    const result = joint(checked.worlds, depth, true);
    if (result.value === 'win' && result.choice)
      return { scope: 'finite', stats, status: 'ready', choice: structuredClone(result.choice) };
    if (result.value === 'unknown')
      return stop('waiting', '仍有未决分支或需要进入最终决战，暂不推荐。');
    return stop('unavailable', '未找到覆盖题设全部回应的直接胜着。');
  } catch (e) {
    if (e === cap) return stop('waiting', '本批计算已达上限，尚无可靠建议。');
    throw e;
  }
}
