import type { CardKind, Choice, GameSetup } from '../../contracts/src/game.js';
import { compileOfficial } from '../../content/src/official/compile.js';
import { advance, initialize } from '../../engine/src/runtime/engine.js';
import type { EngineState, RulePack } from '../../engine/src/runtime/model.js';
import type { Task } from './advisor.js';
import type { Hypothesis } from './restore.js';
import { readSeat, type Mode } from './seat.js';

export type Exercise = 'FS' | 'BTX';
export type Defense = 'stay' | 'move' | 'double';
export interface Settings {
  exercise: Exercise;
  mode: Mode;
  defense: Defense;
  agreement: boolean;
}
export interface Play {
  kind: CardKind;
  target: string;
}
export const lastCard: Play = { kind: 'horizontal', target: 'school' };
export const agreement: Play = { kind: 'goodwill+1', target: 'clerk' };

export function makeSetup(exercise: Exercise, alternate = false): GameSetup {
  const base = {
    loops: 1,
    captain: 'p0' as const,
    discussion: 'allowed' as const,
    anniversary: false,
    incidents: [],
  };
  return exercise === 'FS'
    ? {
        ...base,
        module: 'FS',
        days: 1,
        y: '守护此地',
        x: ['开膛者的魔影'],
        characters: [
          { id: 'boy', character: '男学生', identity: '邪教徒' },
          { id: 'maiden', character: '巫女', identity: '传谣人' },
          { id: 'idol', character: '偶像', identity: '关键人物' },
          { id: 'doctor', character: '医生', identity: '杀人狂' },
        ],
      }
    : {
        ...base,
        module: 'BTX',
        days: 2,
        y: alternate ? '改变未来' : '和我签订契约吧！',
        x: ['潜伏的杀人狂', '因果线'],
        characters: [
          { id: 'transfer', character: '转校生', identity: '杀人狂', enterDay: 2 },
          { id: 'maiden', character: '巫女', identity: '亲友' },
          { id: 'girl', character: '女学生', identity: alternate ? '平民' : '关键人物' },
          { id: 'clerk', character: '职员', identity: alternate ? '时间旅者' : '平民' },
          { id: 'doctor', character: '医生', identity: alternate ? '邪教徒' : '平民' },
        ],
      };
}

export function submit(pack: RulePack, s: EngineState, choice: Choice) {
  const p = s.pending;
  if (!p) throw Error('当前没有等待中的选择。');
  const result = advance(pack, s, p.actor, {
    id: 'exercise-' + s.revision,
    expectedRevision: s.revision,
    decisionId: p.id,
    choice,
  });
  if (result.status !== 'ok') throw Error('题目中的行动无法由内核执行。');
  return result.state;
}
export function place(pack: RulePack, s: EngineState, ...plays: Play[]) {
  return submit(pack, s, {
    kind: 'cards',
    placements: plays.map(({ kind, target }) => {
      const card = s.cards.find(
        (c) => c.owner === s.pending?.actor && c.status === 'hand' && c.kind === kind,
      );
      if (!card) throw Error('该行动牌不在手中。');
      return { card: card.id, target };
    }),
  });
}

/** Fixture driver: only builds legal prefixes, never assigns a board directly. */
export function position(pack: RulePack, defense: Defense = 'stay', alternate = false) {
  if (pack.module !== 'FS' && pack.module !== 'BTX') throw Error('该模组没有练习题。');
  const initial = initialize(pack, makeSetup(pack.module, alternate));
  if (!initial.state) throw Error('无法初始化练习题。');
  let s = submit(pack, initial.state, { kind: 'start' });
  s = submit(pack, s, { kind: 'continue' });
  if (pack.module === 'FS') {
    s = place(
      pack,
      s,
      { kind: 'intrigue+2', target: 'school' },
      { kind: 'paranoia-1', target: 'doctor' },
      { kind: 'block-goodwill', target: 'maiden' },
    );
    s = place(pack, s, { kind: defense === 'stay' ? 'paranoia-1' : 'horizontal', target: 'boy' });
    s = place(pack, s, { kind: 'block-intrigue', target: 'school' });
    return place(pack, s, {
      kind: defense === 'double' ? 'block-intrigue' : 'block-movement',
      target: 'doctor',
    });
  }
  const cover = (s: EngineState) =>
    place(
      pack,
      s,
      { kind: 'horizontal', target: 'hospital' },
      { kind: 'vertical', target: 'city' },
      { kind: 'paranoia-1', target: 'school' },
    );
  s = cover(s);
  s = place(pack, s, { kind: 'goodwill+2', target: 'clerk' });
  s = place(pack, s, { kind: 'horizontal', target: 'hospital' });
  s = place(pack, s, { kind: 'vertical', target: 'city' });
  for (let i = 0; s.pending?.kind !== 'cards' && i < 12; i++) s = submit(pack, s, { kind: 'pass' });
  return cover(s);
}
export function hypothesis(s: EngineState): Hypothesis {
  return {
    setup: structuredClone(s.setup),
    choices: s.choices.map(({ actor, choice }) => ({ actor, choice: structuredClone(choice) })),
  };
}

/** Exercise domain is built without identifying a true BTX script. Only the
 * entitled next receiver's view is used to bind a previously played card. */
export function exerciseTask(settings: Settings, previous?: Play): { pack: RulePack; task: Task } {
  const { exercise, defense, mode } = settings;
  const pack = compileOfficial(exercise, false);
  if (exercise === 'FS') {
    const s = position(pack, defense);
    return { pack, task: { input: readSeat(s, 'mastermind', mode), hypotheses: [hypothesis(s)] } };
  }
  const roots = [position(pack, 'stay', false), position(pack, 'stay', true)];
  const current = previous ? place(pack, roots[0]!, previous) : roots[0]!;
  const input = readSeat(current, previous ? 'p2' : 'p1', mode);
  const hypotheses: Hypothesis[] = [];
  for (const s of roots) {
    if (!previous) {
      hypotheses.push(hypothesis(s));
      continue;
    }
    const p = input.view.placements.find((p) => p.owner === 'p1')!;
    // No inference from the actual teammate card in seat mode. Generate all
    // compatible faces at its observed location, including a broken agreement.
    for (const card of s.cards.filter(
      (c) => c.owner === 'p1' && c.status === 'hand' && (!p.card || c.id === p.card),
    )) {
      hypotheses.push(hypothesis(place(pack, s, { kind: card.kind, target: p.target })));
    }
  }
  return {
    pack,
    task: {
      input,
      hypotheses,
      fixed: [
        { actor: 'p0', ...lastCard },
        ...(!previous && mode === 'seat' && settings.agreement
          ? [{ actor: 'p2' as const, ...agreement }]
          : []),
      ],
    },
  };
}

/** Play out a manually chosen exercise response under the disclosed test policy.
 * Separate from the advisor, which must check every legal response. */
export function finishExercise(settings: Settings, choices: Choice[]) {
  const pack = compileOfficial(settings.exercise, false);
  return (settings.exercise === 'FS' ? [false] : [false, true]).map((alternate) => {
    let s = position(pack, settings.defense, alternate);
    for (const choice of choices) s = submit(pack, s, choice);
    if (settings.exercise === 'BTX') s = place(pack, s, lastCard);
    for (let i = 0; i < 32 && s.pending && s.phase !== 'final-guess'; i++) {
      const options = s.pending.options;
      const choice =
        options.find((c) => c.kind === 'ability' && c.ability === 'time-traveler') ??
        options.find((c) => c.kind === 'pass') ??
        (options.length === 1 ? options[0] : undefined);
      if (!choice) throw Error('存在未指定的后续选择。');
      s = submit(pack, s, choice);
    }
    if (!s.winner && s.phase !== 'final-guess') throw Error('结算尚未结束。');
    return {
      winner: s.winner ?? 'guess',
      school: s.boards.school,
      deaths: Object.values(s.characters)
        .filter((c) => c.status === 'dead')
        .map((c) => c.character),
      goodwill: s.characters['clerk']?.counters.goodwill,
    };
  });
}
