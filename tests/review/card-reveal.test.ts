import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from './fixtures/btx-card-reveal-public.json' with { type: 'json' };
import type { PlayerView } from '../../packages/contracts/src/game.js';
import { awaitingCardReveal, deferredSolver4, pendingSolver4 } from '../../packages/contracts/src/solver4-review.js';
import { ReviewSolver4 } from '../../apps/server/src/solver4-runner.js';
import { solver4Service } from '../../apps/server/src/solver4-service.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';

const opening = fixture.opening as PlayerView;
const hidden = fixture.hidden as PlayerView[];
const revealed = fixture.revealed as PlayerView;

test('reported BTX hidden placements neither update nor refine solver4', (t) => {
  const update = t.mock.method(Solver4.prototype, 'update', () => { throw Error('must wait for reveal'); });
  const refine = t.mock.method(Solver4.prototype, 'refine', () => { throw Error('must not refine'); });
  const runner = new ReviewSolver4();
  for (const current of hidden) {
    const result = runner.update({ opening, current });
    assert.equal(result.status, 'awaiting-reveal');
    assert.equal(result.revision, current.revision);
    assert.equal(result.through, 0);
    assert.deepEqual(result.candidates, {});
    assert.equal(runner.refine(), result);
    assert.equal(runner.update({ opening, current }), result);
  }
  assert.equal(update.mock.callCount(), 0);
  assert.equal(refine.mock.callCount(), 0);
});

test('only the current day simultaneous reveal opens the card-resolution gate', () => {
  const reveal = revealed.observations.find(o => o.type === 'cards' && o.phase === 'card-resolution')!;
  const boundary = { ...hidden.at(-1)!, phase: 'card-resolution' as const };
  assert.equal(awaitingCardReveal(boundary), true);
  assert.equal(awaitingCardReveal({ ...boundary, observations: [...boundary.observations, { ...reveal, day: 0 }] }), true);
  assert.equal(awaitingCardReveal({ ...boundary, observations: [...boundary.observations, { ...reveal, loop: 0 }] }), true);
  assert.equal(awaitingCardReveal({ ...boundary, observations: [...boundary.observations, reveal] }), false);
  assert.equal(awaitingCardReveal(revealed), false);
});

test('reveal consumes the entire buffered history and preserves candidates, joint relations and sources', () => {
  const runner = new ReviewSolver4();
  for (const current of hidden) runner.update({ opening, current });
  const actual = runner.update({ opening, current: revealed });
  const reference = new ReviewSolver4().update({ opening, current: revealed });
  // The same logical result can consume different work in a time slice.
  assert.deepEqual({ ...actual, joint: undefined }, { ...reference, joint: undefined });
  assert.ok(actual.joint && reference.joint);
  assert.equal(actual.through, revealed.observations.length);
  assert.ok(actual.relation!.branches.length > 0);
  assert.ok(actual.sourceTrace!.length > 0);
  const next = { ...hidden[0]!, revision: revealed.revision + 1, day: 2 };
  const waiting = runner.update({ opening, current: next });
  assert.equal(waiting.status, 'awaiting-reveal');
  assert.equal(waiting.relation, actual.relation);
  assert.equal(waiting.candidates, actual.candidates);
  assert.equal(waiting.sourceTrace, actual.sourceTrace);
  assert.equal(waiting.through, actual.through);
  assert.equal(runner.refine(), waiting);
});

test('HTTP service returns waiting immediately and suppresses in-flight work at the next placement', async () => {
  const service = solver4Service();
  try {
    for (const current of hidden) assert.equal(service.get('game', { opening, current }).status, 'awaiting-reveal');
    assert.equal(service.get('game', { opening, current: revealed }).status, 'running');
    const next = { ...hidden[0]!, revision: revealed.revision + 1, day: 2 };
    const waiting = service.get('game', { opening, current: next });
    assert.equal(waiting.status, 'awaiting-reveal');
    await new Promise(r => setTimeout(r, 100));
    assert.equal(service.get('game', { opening, current: next }), waiting);
  } finally { service.close(); }
});

test('a deferred transport result keeps the evidence boundary and remains stable across polls', () => {
  const prior = { ...pendingSolver4(20, 'ready'), through: 17, candidates: { 'identity:a': { 平民: 'possible' as const } } };
  const waiting = deferredSolver4(22, prior);
  assert.equal(waiting.through, 17);
  assert.equal(waiting.candidates, prior.candidates);
  assert.equal(deferredSolver4(22, waiting), waiting);
});
