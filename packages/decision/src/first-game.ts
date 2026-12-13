import type {
  Actor,
  Choice,
  GameSetup,
  Observation,
  PlayerView,
  Protagonist,
} from '../../contracts/src/game.js';
import { compileOfficial } from '../../content/src/official/compile.js';
import { initialize, advance, resume } from '../../engine/src/runtime/engine.js';
import { initialPlacementView, project } from '../../engine/src/runtime/ports.js';
import type { EngineState } from '../../engine/src/runtime/model.js';
import { readSeat, type Mode, type SeatInput } from './seat.js';
import type { Hypothesis } from './restore.js';

// Only the game host imports the actual script. The analysis worker has no
// access to this module, the game session, or an index into a script catalog.
export type Agreement = { day: number; blocker: Protagonist };
export interface FirstInput {
  seat: SeatInput;
  opening: PlayerView;
  evidence: Observation[];
  known?: Hypothesis;
  agreement?: Agreement;
}
export interface Turn {
  number: number;
  actor: Actor | null;
  day: number;
  loop: number;
  mode: Mode;
  phase: PlayerView['phase'];
}
export interface Screen {
  turn: Turn;
  view: PlayerView;
  announcements: Observation[];
  analysis?: FirstInput;
  reference?: Record<
    string,
    { limit: number; abilities: { id: string; threshold: number }[]; forbidden: string[] }
  >;
  once?: string[];
  query?: { ability: string; owner?: string; target?: string };
}

export class FirstGame {
  readonly pack = compileOfficial('FS', false);
  private state: EngineState;
  private readonly opening: PlayerView;
  private n = 0;
  private agreement?: Agreement;
  constructor(
    setup: GameSetup,
    readonly mode: Mode,
  ) {
    if (setup.module !== 'FS' || setup.anniversary) throw Error('仅支持标准 FS。');
    const boot = initialize(this.pack, structuredClone(setup));
    if (!boot.state) throw Error('无法建立初学者剧本。');
    this.state = boot.state;
    this.apply({ kind: 'start' });
    this.opening = initialPlacementView(this.state);
    // All six cards are on the board at first placement in this scenario.
    this.opening.roster = this.opening.characters.map(({ id, character }) => ({ id, character }));
  }
  private apply(choice: Choice) {
    const s = this.state,
      p = s.pending;
    if (!p) throw Error('现在无需行动。');
    let r = advance(this.pack, s, p.actor, {
      id: 'manual-' + this.n,
      decisionId: p.id,
      expectedRevision: s.revision,
      choice,
    });
    while (r.status === 'paused' && !r.state.diagnostic) r = resume(this.pack, r.state, 10000);
    if (r.status !== 'ok') throw Error('该行动未通过当前规则核验。');
    this.state = r.state;
    this.n++;
  }
  get turn(): Turn {
    const s = this.state;
    return {
      number: this.n,
      actor: s.pending?.actor ?? null,
      day: s.day,
      loop: s.loop,
      mode: this.mode,
      phase: s.phase,
    };
  }
  submit(number: number, actor: Actor, choice: Choice, agreement?: Agreement) {
    if (number !== this.n || actor !== this.state.pending?.actor) throw Error('这一步已过期。');
    const discuss = this.state.phase === 'discussion' && this.mode === 'seat';
    if (
      agreement &&
      (!discuss ||
        !['p0', 'p1', 'p2'].includes(agreement.blocker) ||
        !Number.isInteger(agreement.day) ||
        agreement.day < 1 ||
        agreement.day > this.state.setup.days)
    )
      throw Error('当前不能登记此约定。');
    this.apply(choice);
    if (discuss) this.agreement = structuredClone(agreement);
    return this.turn;
  }
  screen(): Screen {
    const s = this.state,
      turn = this.turn,
      actor = turn.actor;
    const announcements = structuredClone(s.observations.public);
    if (!actor || s.phase === 'discussion') {
      const view = project(s, 'protagonists');
      view.hands = {};
      view.observations = announcements;
      return { turn, view, announcements };
    }
    const seat = readSeat(s, actor, this.mode);
    const view = seat.view;
    // At a card turn, cut BEFORE the mastermind submits. All private card
    // receipts in earlier days already correspond to publicly flipped cards.
    // The three visible backs and the current plays are rebound in simulation.
    const past = s.observations.protagonists;
    const before =
      actor !== 'mastermind' && s.phase === 'protagonist-cards'
        ? past.findIndex(
            (o) =>
              o.loop === s.loop &&
              o.day === s.day &&
              o.phase === 'mastermind-cards' &&
              o.type === 'boundary',
          )
        : -1;
    if (s.phase === 'protagonist-cards' && before < 0) throw Error('缺少当天出牌边界。');
    const evidence = structuredClone(before < 0 ? past : past.slice(0, before + 1));
    const analysis: FirstInput = { seat, opening: structuredClone(this.opening), evidence };
    if (actor !== 'mastermind' && this.agreement) analysis.agreement = { ...this.agreement };
    if (actor === 'mastermind') {
      if (
        s.placements.some((p) => s.cards.find((c) => c.id === p.card)?.owner !== 'mastermind') &&
        s.phase !== 'card-resolution'
      )
        throw Error('主人公牌面尚未公开。');
      // FS gives the mastermind a choice only before the team plays or after
      // public reveal. Copy only the replay commands, never audit or engine state.
      analysis.known = {
        setup: structuredClone(s.setup),
        choices: s.choices.map((c) => ({ actor: c.actor, choice: structuredClone(c.choice) })),
      };
    }
    const frame =
      s.refusal ??
      (s.pending?.kind === 'choice'
        ? [...(s.batch?.frames ?? []), ...s.frames].find((f) => f.actor === actor && f.ability)
        : undefined);
    const query = frame?.ability
      ? { ability: frame.ability.id, owner: frame.owner, target: frame.choices.target }
      : undefined;
    const reference = Object.fromEntries(
      view.characters.map((c) => {
        const spec = this.pack.characters[c.character]!;
        const abilities = spec.abilities.flatMap((a) =>
          typeof a.threshold === 'number' ? [{ id: a.id, threshold: a.threshold }] : [],
        );
        return [c.id, { limit: spec.paranoia, abilities, forbidden: spec.forbidden }];
      }),
    );
    const once = s.cards.filter((c) => c.owner === actor && c.once).map((c) => c.id);
    return { turn, view, announcements, analysis, query, reference, once };
  }
}
