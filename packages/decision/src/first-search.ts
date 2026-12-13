import type {
  Actor,
  CardKind,
  CardPlacement,
  Choice,
  PlayerView,
} from '../../contracts/src/game.js';
import { LiveKnowledge } from '../../engine/src/runtime/knowledge-live.js';
import { advanceSearchBranch, legalCardTargets, resume } from '../../engine/src/runtime/engine.js';
import { canonical, type EngineState, type RulePack } from '../../engine/src/runtime/model.js';
import { replay } from '../../engine/src/runtime/replay.js';
import { destination } from '../../engine/src/runtime/expressions.js';
import { permitsMove } from '../../engine/src/runtime/settlement.js';
import { readSeat, type Mode } from './seat.js';
import type { FirstInput, Agreement } from './first-game.js';

type Draw = () => number;
type Cards = Extract<Choice, { kind: 'cards' }>;
export interface SearchInfo {
  checked: number;
  worlds: number;
  tested: number;
  finished: number;
  batches: number;
}
export type FirstReport = SearchInfo & {
  status: 'running' | 'ready' | 'waiting';
  message: string;
  choice?: Choice;
};
export const seeded =
  (value: number): Draw =>
  () =>
    (value = (Math.imul(1664525, value) + 1013904223) >>> 0) / 4294967296;
const pick = <T>(items: T[], draw: Draw) => items[Math.floor(draw() * items.length)]!;
function shuffle<T>(items: T[], draw: Draw) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(draw() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}
function step(pack: RulePack, s: EngineState, c: Choice) {
  const p = s.pending!;
  let r = advanceSearchBranch(pack, s, p.actor, {
    id: 'first-search-' + s.revision,
    expectedRevision: s.revision,
    decisionId: p.id,
    choice: c,
  });
  while (r.status === 'paused' && !r.state.diagnostic) r = resume(pack, r.state, 10000);
  return r.status === 'ok' ? r.state : undefined;
}
function hand(s: EngineState, actor: Actor) {
  return s.cards.filter((c) => c.owner === actor && c.status === 'hand');
}

// Fill unknown cards from their owners' remaining hands without replacement.
// No card in this function comes from the true hidden state.
function bindBacks(
  pack: RulePack,
  base: EngineState,
  v: PlayerView,
  draw: Draw,
  agreement?: Agreement,
) {
  const shown = v.observations.flatMap((o) =>
    o.type === 'cards' && o.phase === 'card-resolution'
      ? (o.data.placements as CardPlacement[])
      : [],
  );
  let s: EngineState | undefined = base;
  for (let i = 0; i < 4 && s?.pending?.kind === 'cards'; i++) {
    const actor: Actor = s.pending.actor;
    if (actor === v.decision?.actor) return s;
    const cards = hand(s, actor);
    const backs = v.placements.filter((p) => p.owner === actor);
    const placements: Cards['placements'] = [];
    for (const back of backs) {
      const fav = cards.filter((c) =>
        back.target in s!.boards
          ? c.kind.startsWith('intrigue')
          : c.kind === 'paranoia+1' || c.kind === 'intrigue+2' || c.kind === 'horizontal',
      );
      // Prior public flips and the stated plan bias the draw, but they never
      // exclude another card or constitute proof of a hidden action.
      const repeated = shown.flatMap((p) =>
        p.owner === actor && p.target === back.target ? cards.filter((c) => c.kind === p.kind) : [],
      );
      const planned =
        agreement?.day === v.day && agreement.blocker === actor
          ? cards.find((c) => c.kind === 'block-intrigue')
          : undefined;
      const card = back.card
        ? cards.find((c) => c.id === back.card)
        : planned && draw() < 0.75
          ? planned
          : repeated.length && draw() < 0.45
            ? pick(repeated, draw)
            : pick(fav.length && draw() < 0.43 ? fav : cards, draw);
      if (!card) return;
      placements.push({ card: card.id, target: back.target });
      cards.splice(cards.indexOf(card), 1);
    }
    if (!placements.length) return;
    s = step(pack, s, { kind: 'cards', placements });
  }
  return s;
}

/** FS-01G supply of possible states. Never import a fixture into this module. */
export function* sampledPositions(pack: RulePack, input: FirstInput, info: SearchInfo, draw: Draw) {
  const { seat, opening, evidence } = input;
  const key = canonical(seat);
  const matches = (s: EngineState) =>
    s.pending?.actor === seat.actor && canonical(readSeat(s, seat.actor, seat.mode)) === key;
  if (seat.actor === 'mastermind') {
    if (!input.known) return;
    const r = replay(pack, input.known);
    info.checked++;
    if (r.status !== 'replayed' || !matches(r.state)) return;
    // A single known script, with distinct responses in each paired trial.
    info.worlds = 1;
    while (true) yield r.state;
  }
  if (input.known || !opening.roster || !evidence.length) return;
  const solver = new LiveKnowledge(pack, opening, 360);
  solver.update(evidence, evidence.length);
  if (solver.reasons.length) return;
  const streams = shuffle(solver.proposedConfigurations(draw), draw);
  const seen = new Set<string>();
  // Interleave plot families instead of repeatedly using the first assignment.
  for (let round = 0; round < 80 && streams.length; round++) {
    for (const stream of [...streams]) {
      let next = stream.next(),
        work = 0;
      while (!next.done && !next.value && work++ < 128) next = stream.next();
      if (next.done) {
        streams.splice(streams.indexOf(stream), 1);
        continue;
      }
      if (!next.value) continue;
      const setup = next.value;
      setup.discussion = 'between-loops';
      if (seen.has(canonical(setup))) continue;
      seen.add(canonical(setup));
      if (info.checked >= 96) return;
      info.checked++;
      const result = solver.queryConfiguration(setup, true);
      if (result !== 'possible') continue;
      let branch = solver.copyConfigurationWitness(setup);
      if (!branch) continue;
      if (seat.view.phase === 'protagonist-cards') {
        branch = bindBacks(pack, branch, seat.view, draw, input.agreement);
      }
      if (!branch || !matches(branch)) continue;
      info.worlds++;
      yield branch;
    }
  }
}

// Score proposals, not rule effects. Only a real engine transition can remove
// a character or decide a game. The hero side reads public counters/areas only.
function interest(s: EngineState, actor: Actor, kind: CardKind, target: string, mode: Mode) {
  const mm = actor === 'mastermind',
    c = s.characters[target];
  const covered = s.placements.some(
    (p) => p.target === target && s.cards.find((x) => x.id === p.card)?.owner === 'mastermind',
  );
  if (
    !mm &&
    kind === 'block-intrigue' &&
    mode === 'team' &&
    s.placements.some((p) =>
      s.cards.some((k) => k.id === p.card && k.owner !== 'mastermind' && k.kind === kind),
    )
  )
    return -20;
  if (!c) return kind === 'block-intrigue' && covered ? 5 : kind.startsWith('intrigue') ? 1 : -5;
  const risk = c.counters.paranoia - c.paranoiaLimit;
  const group = Object.values(s.characters).filter(
    (x) => x.status === 'alive' && x.area === c.area,
  );
  const moving = kind === 'horizontal' || kind === 'vertical' || kind === 'diagonal';
  const to = moving ? destination(c.area, [kind]) : c.area;
  if (moving && !permitsMove(s, target, to)) return -12;
  if (mm) {
    const key = c.identity === '关键人物',
      killer = c.identity === '杀手';
    if (kind === 'intrigue+2' || kind === 'intrigue+1')
      return (key || killer ? 7 : 1) + (kind === 'intrigue+2' ? 2 : 0);
    if (kind === 'paranoia+1')
      return s.setup.incidents.some((i) => i.culprit === target && i.day >= s.day) ? 7 + s.day : 2;
    if (kind === 'block-goodwill') return c.counters.goodwill > 0 ? 4 : 1;
    if (moving) {
      const nearby = Object.values(s.characters).filter(
        (x) => x.status === 'alive' && x.area === to,
      );
      const ally = nearby[0]?.identity;
      if (
        nearby.length === 1 &&
        ((key && ally === '杀人狂') || (c.identity === '杀人狂' && ally === '关键人物'))
      )
        return 14;
      if (
        nearby.some((x) => (key && x.identity === '杀手') || (killer && x.identity === '关键人物'))
      )
        return 8;
      return c.identity === '杀人狂' ? 5 : 1;
    }
    return 0;
  }
  if (kind === 'paranoia-1')
    return (
      (risk >= 0 ? 10 : risk === -1 ? 5 : 0) + (covered ? 2 : 0) + (s.day === s.setup.days ? 2 : 0)
    );
  if (kind === 'block-intrigue') return covered ? 7 + c.counters.intrigue : 0;
  if (kind === 'block-movement') {
    const pastDeath = s.observations.public.some(
      (o) => o.type === 'character' && o.data.character === target && o.data.status === 'dead',
    );
    return covered ? (pastDeath ? 11 : 5) : 0;
  }
  if (kind === 'goodwill+2' || kind === 'goodwill+1')
    return (
      (c.revealed ? 1 : 4) + (kind === 'goodwill+2' ? 2 : 0) + (c.counters.goodwill === 2 ? 2 : 0)
    );
  if (kind === 'vertical' || kind === 'horizontal')
    return (group.length === 2 ? 5 : 2) + (c.counters.intrigue >= 2 ? 4 : 0);
  return -3;
}
function moves(s: EngineState, actor: Actor, mode: Mode, agreement?: Agreement) {
  const targets = legalCardTargets(s, actor);
  return hand(s, actor).flatMap((card) =>
    targets.map((target) => ({
      card: card.id,
      target,
      value:
        interest(s, actor, card.kind, target, mode) +
        (agreement?.day === s.day && card.kind === 'block-intrigue'
          ? actor === agreement.blocker
            ? 5
            : -8
          : 0),
    })),
  );
}
function placeFrom(
  pool: ReturnType<typeof moves>,
  count: number,
  noise: number,
  draw: Draw,
): Cards {
  const placements: Cards['placements'] = [];
  while (placements.length < count) {
    let score = -Infinity,
      best: (typeof pool)[number] | undefined;
    for (const m of pool) {
      if (placements.some((p) => p.card === m.card || p.target === m.target)) continue;
      const value = m.value + noise * draw();
      if (value > score) {
        score = value;
        best = m;
      }
    }
    if (!best) throw Error('没有合法的出牌组合。');
    placements.push({ card: best.card, target: best.target });
  }
  return { kind: 'cards', placements: placements.sort((a, b) => a.card.localeCompare(b.card)) };
}
function menuPolicy(s: EngineState, draw: Draw): Choice {
  const p = s.pending!,
    options = p.options;
  if (options.length === 1) return options[0]!;
  if (p.kind === 'refusal') {
    const refuse = draw() < 0.85;
    return options.find((c) => c.kind === 'refuse' && c.refuse === refuse) ?? options[0]!;
  }
  if (p.kind === 'ability') {
    const pass = options.find((c) => c.kind === 'pass');
    const usable = options.filter(
      (c) =>
        c.kind === 'ability' &&
        !s.observations.public.some(
          (o) =>
            o.loop === s.loop &&
            o.day === s.day &&
            o.phase === s.phase &&
            o.type === 'refused' &&
            o.data.character === c.owner,
        ),
    );
    const immediate = usable.find((c) => c.kind === 'ability' && c.ability.startsWith('killer-'));
    if (immediate) return immediate;
    if (pass && (!usable.length || draw() < 0.14)) return pass;
    return pick(usable.length ? usable : options, draw);
  }
  if (p.kind === 'choice') {
    const ranked = options.map((c) => {
      if (c.kind !== 'select') return { c, v: 0 };
      const x = s.characters[c.value],
        mm = p.actor === 'mastermind';
      let v = draw() * 3;
      if (x && mm) v += x.identity === '关键人物' ? 6 : x.identity === '杀手' ? 4 : 0;
      else if (x) v += x.counters.paranoia;
      if (c.value === (mm ? 'add' : 'remove')) v += 5;
      return { c, v };
    });
    return ranked.sort((a, b) => b.v - a.v)[0]!.c;
  }
  return pick(options, draw);
}
function rollout(
  pack: RulePack,
  root: EngineState,
  plan: Choice[],
  mode: Mode,
  seed: number,
  agreement?: Agreement,
) {
  let s: EngineState | undefined = root;
  const draw = seeded(seed);
  for (let n = 0; n < 240 && s; n++) {
    if (s.winner) return s.winner;
    const p = s.pending;
    if (!p || p.kind === 'guess') return;
    let c = plan[n];
    if (!c)
      c =
        p.kind === 'cards'
          ? placeFrom(
              moves(s, p.actor, mode, s.loop === root.loop ? agreement : undefined),
              p.actor === 'mastermind' ? 3 : 1,
              draw() < 0.25 ? 14 : 5,
              draw,
            )
          : menuPolicy(s, draw);
    s = step(pack, s, c);
  }
}
function proposals(root: EngineState, mode: Mode, seed: number, agreement?: Agreement) {
  const p = root.pending!;
  if (p.kind !== 'cards') return p.options.map((c) => [c]);
  const actors = [p.actor];
  if (p.actor !== 'mastermind' && mode === 'team') {
    const seats = ['p0', 'p1', 'p2'] as const;
    const start = seats.indexOf(p.actor);
    for (let i = 1; i < 3; i++) {
      const actor = seats[(start + i) % 3]!;
      if (actor === root.captain) break;
      actors.push(actor);
    }
  }
  const pools = actors.map((a) => moves(root, a, mode, agreement));
  const draw = seeded(seed);
  const result = new Map<string, Choice[]>();
  for (let n = 0; n < 36 && result.size < 6; n++) {
    const busy = new Set<string>(),
      plan: Cards[] = [];
    let hasBlock = false;
    for (let i = 0; i < actors.length; i++) {
      const pool = pools[i]!.filter(
        (m) =>
          !busy.has(m.target) &&
          (!hasBlock || !root.cards.some((k) => k.id === m.card && k.kind === 'block-intrigue')),
      );
      const c = placeFrom(
        pool,
        actors[i] === 'mastermind' ? 3 : 1,
        n === 0 ? 0 : n < 5 ? 5 : 14,
        draw,
      );
      for (const v of c.placements) {
        busy.add(v.target);
        if (root.cards.some((k) => k.id === v.card && k.kind === 'block-intrigue')) hasBlock = true;
      }
      plan.push(c);
    }
    // The two copies of +1 paranoia are interchangeable.
    const identity = plan.map((c) =>
      c.placements.map((p) => [p.target, root.cards.find((k) => k.id === p.card)!.kind]).sort(),
    );
    if (!result.has(canonical(identity))) result.set(canonical(identity), plan);
  }
  return [...result.values()];
}

const reviewWindow = 4;

// A shared plan contains the current play followed by tentative teammate plays.
// Count no votes for duplicate first plays. Every leader, including ties, must
// agree on both the card and the target, in each batch and in the aggregate.
export function unanimousFirstPlay(menu: Choice[][], batches: number[][], total: number[]) {
  if (batches.length !== reviewWindow || menu.some((p) => p.length < 2 || p[0]?.kind !== 'cards'))
    return;
  const keys = menu.map(([first]) => canonical(first));
  if (new Set(keys).size < 2) return;
  const lead = total.indexOf(Math.max(...total));
  for (const scores of [total, ...batches]) {
    const top = Math.max(...scores);
    if (top <= 0 || scores.some((score, i) => score === top && keys[i] !== keys[lead])) return;
  }
  return menu[lead]![0];
}

export function evaluateFirst(
  pack: RulePack,
  input: FirstInput,
  update: (r: FirstReport) => void = () => {},
  options: { seed?: number; batches?: number; size?: number } = {},
): FirstReport {
  const info: SearchInfo = { checked: 0, worlds: 0, tested: 0, finished: 0, batches: 0 };
  const wait = (message: string): FirstReport => ({ ...info, status: 'waiting', message });
  const v = input.seat.view;
  if (
    !v.decision ||
    v.phase === 'discussion' ||
    v.phase === 'final-guess' ||
    v.winner ||
    v.module !== 'FS' ||
    v.anniversary
  )
    return wait('当前无需建议。');
  const seed = options.seed ?? 5307,
    draw = seeded(seed);
  const roots = sampledPositions(pack, input, info, draw);
  const first = roots.next();
  if (first.done) return wait('尚未复现这一席看到的完整记录。');
  const menu = proposals(first.value, input.seat.mode, seed, input.agreement);
  info.tested = menu.length;
  if (!menu.length) return wait('当前没有可比较的操作。');
  if (menu.length === 1 && v.decision.kind !== 'cards')
    return {
      ...info,
      status: 'ready',
      message: '规则核验后只有这一项合法选择。',
      choice: menu[0]![0]!,
    };
  const side = input.seat.actor === 'mastermind' ? 'mastermind' : 'protagonists';
  const total = menu.map(() => 0);
  const size = options.size ?? 4;
  const recent: number[][] = [];
  const limit = options.batches ?? 12;
  for (let batch = 0; batch < limit; batch++) {
    const wins = menu.map(() => 0);
    for (let i = 0; i < size; i++) {
      const r = batch === 0 && i === 0 ? first : roots.next();
      if (r.done) return wait('可核验的独立样本不足，暂不推荐。');
      const trialSeed = Math.floor(draw() * 4294967296);
      const paired = menu.map((plan) =>
        rollout(pack, r.value, plan, input.seat.mode, trialSeed, input.agreement),
      );
      if (paired.some((x) => !x)) return wait('存在无法完整结算的分支。');
      for (let j = 0; j < paired.length; j++)
        if (paired[j] === side) {
          wins[j]!++;
          total[j]!++;
        }
      info.finished += paired.length;
      update({
        ...info,
        status: 'running',
        message:
          batch < reviewWindow
            ? '正在比较相同条件下的整局结果…'
            : '建议尚未稳定，正在追加第 ' + (batch + 1) + ' 批试算（最多 ' + limit + ' 批）…',
      });
    }
    info.batches++;
    const previous = recent.at(-1);
    recent.push(wins);
    if (recent.length > reviewWindow) recent.shift();
    if (input.seat.mode === 'team' && v.phase === 'protagonist-cards') {
      const choice = unanimousFirstPlay(menu, recent, total);
      if (choice)
        return {
          ...info,
          status: 'ready',
          choice,
          message: '连续四批的领先方案都建议本席这样出牌。下一席将根据实际出牌重新推演。',
        };
    }
    const lead = total.indexOf(Math.max(...total));
    if (
      previous &&
      previous[lead] === Math.max(...previous) &&
      wins[lead] === Math.max(...wins) &&
      total[lead]! > 0
    )
      return {
        ...info,
        status: 'ready',
        choice: menu[lead]![0]!,
        message: '两批整局试算均处于领先或并列。仅代表已模拟的对局。',
      };
  }
  if (!total.some(Boolean)) return wait('本次试算中所有方案都未获胜，暂不推荐。');
  return wait('各批次结果未稳定，暂不推荐。');
}
