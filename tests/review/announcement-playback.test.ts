import assert from 'node:assert/strict';
import test from 'node:test';
import { announcementPlayback } from '../../apps/web/src/announcement-playback.js';
import type { PlayerView } from '../../packages/contracts/src/game.js';

test('three simultaneous deaths remain ordered, then paranoia clears and failure is announced', () => {
  const before: PlayerView = {
    revision: 0, module: 'BTX', anniversary: false, loops: 2, days: 2, loop: 1, day: 1,
    phase: 'day-end', captain: 'p0', discussionAllowed: false,
    characters: ['a', 'b', 'c'].map(id => ({ id, character: id, area: 'hospital', status: 'alive',
      counters: { paranoia: 1, goodwill: 0, intrigue: 0, guard: 0, hope: 0, despair: 0 } })),
    boards: { hospital: 1, shrine: 0, school: 0, city: 0 }, placements: [], hands: {}, incidents: [], observations: [],
  };
  const after = structuredClone(before);
  after.characters.forEach(c => { c.status = 'dead'; });
  after.characters[0]!.counters.paranoia = 0;
  after.observations = before.characters.map((c, i) => ({ sequence: i + 1, loop: 1, day: 1,
    phase: 'day-end', type: 'character', simultaneousGroup: 1, simultaneousSize: 3,
    data: { character: c.id, area: c.area, status: 'dead', counters: structuredClone(c.counters) } }));
  after.observations.push({ sequence: 4, loop: 1, day: 1, phase: 'day-end', type: 'character',
    simultaneousGroup: 4, simultaneousSize: 2,
    data: { character: 'a', area: 'hospital', status: 'dead', counters: after.characters[0]!.counters } },
  { sequence: 5, loop: 1, day: 1, phase: 'day-end', type: 'failure',
    simultaneousGroup: 4, simultaneousSize: 2, data: { result: 'protagonist-failure' } });
  after.revision = 5;
  const frames = announcementPlayback(before, after);
  assert.deepEqual(frames.slice(0, 3).map(v => v.characters.filter(c => c.status === 'dead').length), [1, 2, 3]);
  assert.deepEqual(frames.slice(0, 4).map(v => v.characters[0]!.counters.paranoia), [1, 1, 1, 0]);
  assert.equal(frames[3]!.observations.at(-1)!.type, 'character');
  assert.equal(frames[4]!.observations.at(-1)!.type, 'failure');
  assert.equal(frames[0]!.observations[0]!.simultaneousSize, 3);
  assert.equal(frames.at(-1), after);
  assert.equal(before.characters[0]!.status, 'alive');
  assert.deepEqual(announcementPlayback(after, after), []);
});
