import assert from 'node:assert/strict';
import test from 'node:test';
import type { GameSetup, Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { advance, initializeDiscussion } from '../../packages/engine/src/runtime/engine.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import { enumerateChoices } from '../../packages/engine/src/runtime/replay.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';
import { matchesOpeningRoster } from '../../packages/engine/src/runtime/knowledge-history.js';
import type { RulePack } from '../../packages/engine/src/runtime/model.js';

const pack = compileOfficial('FS', false);
const config: GameSetup = {
  module: 'FS', anniversary: false, loops: 2, days: 2, captain: 'p0', discussion: 'between-loops',
  y: '复仇的火种', x: ['流言四起'],
  characters: [
    { id: 'a', character: '男学生', identity: '主谋' },
    { id: 'b', character: '女学生', identity: '传谣人' },
    { id: 'late', character: '转校生', identity: '平民', enterDay: 2 },
  ], incidents: [],
};
function start(setup = config, rules: RulePack = pack) {
  const result = initializeDiscussion(rules, setup);
  assert.deepEqual(result.diagnostics, []); assert(result.state);
  return result.state;
}
function query(opening: PlayerView, setup = config, rules: RulePack = pack, budget = 10000) {
  const live = new LiveKnowledge(rules, opening, budget);
  live.update(opening.observations, opening.revision);
  return { live, result: live.queryConfiguration(setup) };
}

test('explicit partial-roster query retains an absent hypothesis without publishing or enumerating it', () => {
  const state = start(), opening = initialPlacementView(state), before = structuredClone(opening);
  assert.equal(opening.roster, undefined);
  assert.deepEqual(opening.characters.map(c => c.id), ['a', 'b']);
  assert(matchesOpeningRoster(state, opening));
  const live = new LiveKnowledge(pack, opening);
  live.update(opening.observations, opening.revision);
  const prior = live.snapshot();
  assert.equal(live.queryConfiguration(config), 'possible');
  assert.equal(live.queryConfiguration(config, false), 'possible');
  assert.deepEqual(opening, before);
  const after = live.snapshot();
  assert.deepEqual(after.identities, prior.identities);
  assert.deepEqual(after.rules, prior.rules);
  assert.deepEqual(after.culprits, prior.culprits);
  assert.equal(after.generated, prior.generated);
  assert(!Object.hasOwn(after.identities, 'late'));
});

test('FS 28102 first prefix accepts the absent culprit and role outside the visible profile', () => {
  const setup: GameSetup = { module: 'FS', anniversary: false, loops: 2, days: 3, captain: 'p0', discussion: 'between-loops',
    y: '复仇的火种', x: ['开膛者的魔影'], characters: [
      { id: 'girlStudent', character: '转校生', identity: '传谣人', enterDay: 3 },
      { id: 'officeWorker', character: '职员', identity: '平民' },
      { id: 'doctor', character: '教主', identity: '杀人狂' },
      { id: 'popIdol', character: '偶像', identity: '平民' },
      { id: 'shrineMaiden', character: '巫女', identity: '主谋' },
      { id: 'boyStudent', character: '男学生', identity: '平民' },
    ], incidents: [{ day: 1, name: '散播', culprit: 'girlStudent' }] };
  const opening = initialPlacementView(start(setup));
  assert.equal(opening.observations.length, 1);
  assert.equal(opening.observations[0]!.completion?.phase, 'briefing');
  assert.equal(query(opening, setup).result, 'possible');
  assert.equal(opening.roster, undefined);
  assert(!opening.characters.some(c => c.id === 'girlStudent'));
});

test('unknown roster does not license an omitted already-present piece or wrong public card and area', () => {
  const opening = initialPlacementView(start());
  const present = structuredClone(config);
  present.characters[2] = { id: 'late', character: '职员', identity: '平民' };
  assert.equal(query(opening, present).result, 'excluded');
  const wrongCard = structuredClone(config); wrongCard.characters[0]!.character = '巫女';
  assert.equal(query(opening, wrongCard).result, 'excluded');
  const wrongArea = structuredClone(opening); wrongArea.characters[0]!.area = 'hospital';
  assert.equal(query(wrongArea).result, 'excluded');
});

test('explicitly complete public roster rejects missing and wrong configured entries', () => {
  const opening = initialPlacementView(start());
  opening.roster = opening.characters.map(({ id, character }) => ({ id, character }));
  assert.equal(query(opening).result, 'excluded');
  opening.roster = config.characters.map(({ id, character }) => ({ id, character }));
  assert.equal(query(opening).result, 'possible');
  opening.roster[2]!.character = '神灵';
  assert.equal(query(opening).result, 'excluded');
});

test('explicit frontier follows real delayed arrival and appended evidence; correction uses a new observer', () => {
  let state = start();
  const opening = initialPlacementView(state), live = new LiveKnowledge(pack, opening, 20000);
  live.update(state.observations.protagonists, state.revision);
  assert.equal(live.queryConfiguration(config), 'possible');
  for (let n = 0; state.characters.late!.status === 'absent'; n++) {
    assert(n < 120 && state.pending, 'native trajectory must reach the second day');
    const choice = enumerateChoices(state).next().value; assert(choice);
    const result = advance(pack, state, state.pending.actor, { id: 'partial-arrival/' + n,
      expectedRevision: state.revision, decisionId: state.pending.id, choice });
    assert.equal(result.status, 'ok'); state = result.state;
  }
  assert.equal(state.day, 2);
  const history = state.observations.protagonists;
  assert(history.some(o => o.type === 'character' && o.data.character === 'late' && o.data.status === 'alive'));
  live.update(history, state.revision);
  assert.equal(live.queryConfiguration(config), 'possible');
  const budgeted = new LiveKnowledge(pack, opening, 1);
  budgeted.update(history, state.revision);
  let answer = budgeted.queryConfiguration(config);
  assert.equal(answer, 'unknown', 'one native step cannot certify the whole delivered prefix');
  for (let n = 0; n < 1000 && answer === 'unknown'; n++) answer = budgeted.queryConfiguration(config);
  assert.equal(answer, 'possible', 'retained explicit frontier resumes without restarting');
  assert.equal(opening.roster, undefined);
  assert(!opening.characters.some(c => c.id === 'late'));
  const wrong: Observation[] = structuredClone(history);
  const arrival = wrong.find(o => o.type === 'character' && o.data.character === 'late' && o.data.status === 'alive')!;
  arrival.data.character = 'not-configured';
  assert.throws(() => live.update(wrong, state.revision + 1), /追加|改写/);
  assert.throws(() => live.update(opening.observations, state.revision + 1), /追加|改写/);
  // The API is append-only: rewind/correction creates a new observer, never
  // reuses the previous private witness or changes its already consumed prefix.
  const corrected = new LiveKnowledge(pack, opening, 20000);
  corrected.update(wrong, state.revision + 1);
  assert.equal(corrected.queryConfiguration(config), 'excluded');
  const restored = new LiveKnowledge(pack, opening, 20000);
  restored.update(history, state.revision + 2);
  assert.equal(restored.queryConfiguration(config), 'possible');
});

test('wrong public identity cannot be rescued by a cached partial-roster witness', () => {
  const opening = initialPlacementView(start()), live = new LiveKnowledge(pack, opening);
  live.update(opening.observations, opening.revision);
  assert.equal(live.queryConfiguration(config), 'possible');
  const wrong: Observation = { sequence: 2, loop: 1, day: 1, phase: 'discussion', type: 'identity',
    data: { character: 'a', identity: '平民' } };
  live.append([wrong], 1, opening.revision + 1);
  assert.equal(live.queryConfiguration(config), 'excluded');
  const fresh = new LiveKnowledge(pack, opening);
  fresh.update(opening.observations, opening.revision);
  assert.equal(fresh.queryConfiguration(config), 'possible');
});

test('complete large hermit parameter is a hypothesis, not a finite numeric enumeration', () => {
  const setup = structuredClone(config);
  setup.characters[2] = { id: 'late', character: '仙人', identity: '平民', initialArea: 'hospital', x: 1_000_000_000_000 };
  const opening = initialPlacementView(start(setup));
  for (const knownRoster of [false, true]) {
    const input = structuredClone(opening);
    if (knownRoster) input.roster = setup.characters.map(({ id, character }) => ({ id, character }));
    const { live, result } = query(input, setup);
    assert.equal(result, 'possible');
    const illegal = structuredClone(setup); illegal.characters[2]!.x = -1;
    assert.equal(live.queryConfiguration(illegal), 'excluded');
    assert(live.reasons.some(reason => reason.includes('无界')));
    assert.equal(live.snapshot().status, 'unsupported', 'global finite domain remains unsupported');
  }
});

test('zero budget and genuinely unsupported opening or semantics stay unknown', () => {
  const opening = initialPlacementView(start());
  assert.equal(query(opening, config, pack, 0).result, 'unknown');
  const unsupported = structuredClone(pack); unsupported.characters['转校生']!.supported = false;
  assert.equal(query(opening, config, unsupported).result, 'unknown');
  const wrongWindow = structuredClone(opening); wrongWindow.phase = 'day-start';
  assert.equal(query(wrongWindow).result, 'unknown');
  const special = structuredClone(opening); special.publicSpecialRules = ['尚未编译的特别规则'];
  assert.equal(query(special).result, 'unknown');
  const specialCandidate = structuredClone(config); specialCandidate.publicSpecialRules = ['尚未编译的特别规则'];
  assert.equal(query(opening, specialCandidate).result, 'unknown');
});
