import test from 'node:test';
import assert from 'node:assert/strict';
import type { Choice, GameSetup } from '../../packages/contracts/src/game.js';
import script from '../../apps/server/src/fixtures/fs-01g.json' with { type: 'json' };
import { FirstGame, evaluateFirst, type Mode } from '../../packages/decision/src/index.js';
import {
  sampledPositions,
  seeded,
  unanimousFirstPlay,
} from '../../packages/decision/src/first-search.js';
import { readSeat } from '../../packages/decision/src/seat.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';

const fresh = (mode: Mode = 'team') => new FirstGame(script.setup as GameSetup, mode);
function submit(g: FirstGame, c: Choice) {
  const { number, actor } = g.turn;
  assert.ok(actor);
  return g.submit(number, actor, c);
}
function start(mode: Mode = 'team') {
  const game = fresh(mode);
  submit(game, { kind: 'continue' });
  return game;
}
function cards(g: FirstGame, plays: [number, string][]): Choice {
  return {
    kind: 'cards',
    placements: plays.map(([index, target]) => ({ card: g.turn.actor + '-' + index, target })),
  };
}
function place(g: FirstGame, plays: [number, string][]) {
  return submit(g, cards(g, plays));
}
function mm(g: FirstGame, danger = false) {
  return place(g, [
    [0, 'hospital'],
    [1, danger ? 'girlStudent' : 'city'],
    [6, 'shrine'],
  ]);
}
function day(g: FirstGame, danger = false) {
  mm(g, danger);
  for (const target of ['hospital', 'city', 'school']) place(g, [[0, target]]);
  submit(g, { kind: 'pass' });
}
function reconstitute(g: FirstGame) {
  const input = g.screen().analysis!;
  const info = { checked: 0, worlds: 0, tested: 0, finished: 0, batches: 0 };
  const first = sampledPositions(g.pack, input, info, seeded(5307)).next();
  assert.equal(first.done, false);
  assert.equal(info.worlds, 1);
  assert.deepEqual(readSeat(first.value!, input.seat.actor, input.seat.mode), input.seat);
  return first.value!;
}

test('FS-01G uses the three-day beginner setup, discussions and a real third-day incident', () => {
  const g = fresh();
  assert.equal(script.id, 'FS-01G');
  const { view, analysis } = g.screen();
  assert.deepEqual(
    [view.loop, view.days, view.loops, view.anniversary, view.phase],
    [1, 3, 3, false, 'discussion'],
  );
  assert.deepEqual(view.incidents, [{ day: 3, name: '自杀' }]);
  assert.equal(analysis, undefined);
  assert.equal(view.characters.length, 0);
  submit(g, { kind: 'continue' });
  for (const captain of ['p0', 'p1', 'p2']) {
    assert.equal(g.screen().view.captain, captain);
    assert.equal(g.screen().view.discussionAllowed, false);
    day(g);
  }
  assert.equal(g.screen().view.winner, 'protagonists');
  assert.equal(g.screen().analysis, undefined);
  assert.equal(g.screen().announcements.find((o) => o.type === 'incident')?.data.occurred, false);
});
test('FS-01G three failures reach a mastermind win, preserving past visible evidence', () => {
  const g = start('seat');
  for (let loop = 1; loop <= 3; loop++) {
    if (loop > 1) {
      assert.equal(g.turn.phase, 'discussion');
      submit(g, { kind: 'continue' });
    }
    assert.equal(g.turn.loop, loop);
    mm(g, true);
    if (loop === 3) {
      const root = reconstitute(g);
      assert.equal(root.loop, 3);
      assert.equal(root.observations.public.filter((o) => o.type === 'failure').length, 2);
    }
    for (const target of ['hospital', 'city', 'school']) place(g, [[0, target]]);
    submit(g, { kind: 'pass' });
  }
  assert.equal(g.screen().view.winner, 'mastermind');
  assert.equal(g.screen().announcements.filter((o) => o.type === 'failure').length, 3);
  assert.ok(!('secret' in g.screen().view));
});
test('FS-01G rejects stale, wrong-seat and invalid placements without changing the turn', () => {
  const g = start(),
    t = g.turn;
  const invalid = cards(g, [
    [0, 'city'],
    [1, 'city'],
    [2, 'hospital'],
  ]);
  assert.throws(() => submit(g, invalid));
  assert.throws(() => g.submit(t.number, 'p0', invalid));
  assert.deepEqual(g.turn, t);
  mm(g);
  assert.throws(() => g.submit(t.number, 'mastermind', invalid));
  assert.equal(g.turn.actor, 'p0');
});
test('solver 1 suggestions do not prune the live domain and only a retained match can be copied', () => {
  const g = start();
  mm(g);
  const { opening, evidence } = g.screen().analysis!;
  const solver = new LiveKnowledge(g.pack, opening, 360);
  solver.update(evidence, evidence.length);
  const snapshot = () => ({ ...structuredClone(solver.snapshot()), elapsedMs: 0 });
  const before = snapshot();
  const stream = solver.proposedConfigurations(seeded(3))[0]!;
  let next = stream.next();
  while (!next.done && !next.value) next = stream.next();
  const setup = next.value;
  assert.ok(setup);
  setup.discussion = 'between-loops';
  assert.deepEqual(snapshot(), before);
  assert.equal(solver.copyConfigurationWitness(setup), undefined);
  assert.equal(solver.queryConfiguration(setup, true), 'possible');
  const first = solver.copyConfigurationWitness(setup)!;
  assert.equal(first.phase, 'mastermind-cards');
  first.day = 99;
  assert.equal(solver.copyConfigurationWitness(setup)?.day, 1);
});
test('FS-01G hidden card substitutions and changed secret assignment cannot change the same hero input', () => {
  const a = start('seat');
  const alt = structuredClone(script.setup) as GameSetup;
  const [girl, boy] = ['girlStudent', 'boyStudent'].map(
    (id) => alt.characters.find((c) => c.id === id)!,
  );
  [girl!.identity, boy!.identity] = [boy!.identity, girl!.identity];
  const b = new FirstGame(alt, 'seat');
  submit(b, { kind: 'continue' });
  mm(a);
  place(b, [
    [4, 'hospital'],
    [3, 'city'],
    [7, 'shrine'],
  ]);
  assert.deepEqual(a.screen().analysis, b.screen().analysis);
  place(a, [[0, 'doctor']]);
  place(b, [[4, 'doctor']]);
  const v = a.screen().analysis!;
  assert.deepEqual(v, b.screen().analysis);
  assert.equal(v.known, undefined);
  assert.deepEqual(Object.keys(v.seat.view.hands), ['p1']);
  assert.ok(v.seat.view.placements.every((p) => !p.kind && !p.card));
  assert.doesNotMatch(JSON.stringify(v), /谋杀计划|杀人狂|关键人物|FS-01G|mastermind-[0-9]/);
  reconstitute(a);
  const opts = { seed: 47, size: 1, batches: 2 };
  assert.deepEqual(
    evaluateFirst(a.pack, v, undefined, opts),
    evaluateFirst(b.pack, b.screen().analysis!, undefined, opts),
  );
});
test('FS-01G team sees teammates, while strict cooperation is optional, private and expires between loops', () => {
  const a = start();
  mm(a);
  place(a, [[0, 'doctor']]);
  assert.equal(a.screen().view.placements.at(-1)?.kind, 'horizontal');
  assert.equal(a.screen().analysis?.seat.own.at(-1)?.kind, 'cards');
  reconstitute(a);
  const b = fresh('seat');
  const deal = { day: 1, blocker: 'p1' } as const;
  b.submit(b.turn.number, 'p0', { kind: 'continue' }, deal);
  assert.equal(b.screen().analysis?.agreement, undefined);
  mm(b, true);
  assert.deepEqual(b.screen().analysis?.agreement, deal);
  assert.throws(() => b.submit(b.turn.number, 'p0', cards(b, [[0, 'hospital']]), deal));
  for (const target of ['hospital', 'city', 'school']) place(b, [[0, target]]);
  submit(b, { kind: 'pass' });
  submit(b, { kind: 'continue' });
  mm(b);
  assert.equal(b.screen().analysis?.agreement, undefined);
});
test('FS-01G compares completed paired games for both sides, without auto-playing or using an unverified script', () => {
  const g = start(),
    input = g.screen().analysis!;
  const result = evaluateFirst(g.pack, input);
  assert.equal(result.choice?.kind, 'cards');
  assert.ok(result.batches >= 2 && result.finished >= 48);
  assert.equal(g.turn.actor, 'mastermind');
  submit(g, result.choice!);
  const hero = g.screen().analysis!;
  const response = evaluateFirst(g.pack, hero);
  assert.equal(response.status, 'ready');
  assert.ok(response.worlds >= 8 && response.choice?.kind === 'cards');
  assert.equal(g.turn.actor, 'p0');
  submit(g, response.choice);
  for (const broken of [
    { ...hero, evidence: [] },
    { ...hero, known: input.known },
  ]) {
    const noProof = evaluateFirst(g.pack, broken);
    assert.equal(noProof.status, 'waiting');
    assert.equal(noProof.choice, undefined);
  }
});
test('FS-01G shared plans must agree on the exact current play, including all tied leaders', () => {
  const g = start();
  mm(g);
  const first = cards(g, [[2, 'girlStudent']]);
  const other = cards(g, [[2, 'officeWorker']]);
  const menu = [
    [first, other],
    [structuredClone(first), first],
    [other, first],
  ];
  const batches = [
    [4, 2, 1],
    [1, 4, 2],
    [4, 4, 3],
    [3, 4, 3],
  ];
  const total = [12, 14, 9];
  assert.deepEqual(unanimousFirstPlay(menu, batches, total), first);
  assert.equal(unanimousFirstPlay(menu, batches.slice(1), total), undefined);
  assert.equal(unanimousFirstPlay(menu, [...batches.slice(1), [4, 3, 4]], total), undefined);
  assert.equal(unanimousFirstPlay(menu, batches, [12, 14, 14]), undefined);
  assert.equal(unanimousFirstPlay(menu, [...batches.slice(1), [0, 0, 0]], total), undefined);
  assert.equal(
    unanimousFirstPlay(
      menu.map(([play]) => [play!]),
      batches,
      total,
    ),
    undefined,
  );
});

test('FS-01G loop 2 day 1 after adopting the shared opening: changing continuations still agree for p1', () => {
  const g = start();
  place(g, [
    [1, 'girlStudent'],
    [5, 'doctor'],
    [8, 'officeWorker'],
  ]);
  place(g, [[7, 'girlStudent']]);
  place(g, [[4, 'boyStudent']]);
  place(g, [[4, 'officeWorker']]);
  submit(g, { kind: 'pass' });
  const publicLog = g.screen().announcements;
  assert.ok(
    publicLog.some(
      (o) =>
        o.phase === 'day-end' &&
        o.type === 'character' &&
        o.data.character === 'girlStudent' &&
        o.data.status === 'dead',
    ),
  );
  assert.ok(publicLog.some((o) => o.phase === 'day-end' && o.type === 'failure'));
  submit(g, { kind: 'continue' });
  place(g, [
    [0, 'shrineMaiden'],
    [1, 'girlStudent'],
    [9, 'officeWorker'],
  ]);
  const { analysis, turn, view } = g.screen();
  assert.deepEqual(
    [turn.loop, turn.day, turn.actor, turn.phase],
    [2, 1, 'p1', 'protagonist-cards'],
  );
  assert.ok(view.placements.every((p) => !p.card && !p.kind));
  assert.equal(analysis?.known, undefined);
  const report = evaluateFirst(g.pack, analysis!, undefined, { batches: 4 });
  assert.deepEqual([report.worlds, report.finished, report.status], [16, 96, 'ready']);
  assert.deepEqual(report.choice, cards(g, [[2, 'girlStudent']]));
  submit(g, report.choice!);
  assert.equal(g.turn.actor, 'p2');
  assert.equal(g.screen().view.placements.length, 4);
  place(g, [[7, 'officeWorker']]);
  // The last player has no joint plan. It needs further trials, not a
  // recommendation inferred from the previous seat's proposed follow-ups.
  const progress: number[] = [];
  const next = evaluateFirst(g.pack, g.screen().analysis!, (r) => progress.push(r.finished));
  assert.ok(progress.some((n) => n > 96));
  assert.equal(next.status, 'ready');
  assert.ok(next.batches > 4 && next.batches <= 12);
  submit(g, next.choice!);
  assert.equal(g.turn.phase, 'mastermind-abilities');
});

test('FS-01G interactive ability, target and optional refusal survive replay and handoff', () => {
  const g = start('seat');
  for (const index of [4, 3]) {
    mm(g);
    for (const target of ['doctor', 'officeWorker', 'popIdol']) place(g, [[index, target]]);
    if (index === 4) {
      submit(g, { kind: 'ability', owner: 'popIdol', ability: 'gossip' });
      assert.equal(g.screen().query?.ability, 'gossip');
      reconstitute(g);
      submit(g, { kind: 'select', value: 'officeWorker' });
    }
    submit(g, { kind: 'pass' });
  }
  assert.equal(g.turn.actor, 'p1');
  reconstitute(g);
  submit(g, { kind: 'ability', owner: 'doctor', ability: 'doctor-release' });
  assert.equal(g.turn.actor, 'mastermind');
  assert.equal(g.screen().view.decision?.kind, 'refusal');
  reconstitute(g);
  submit(g, { kind: 'refuse', refuse: true });
  assert.equal(g.turn.actor, 'p1');
  assert.ok(g.screen().announcements.some((o) => o.type === 'refused'));
  reconstitute(g);
});
