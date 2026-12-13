import assert from 'node:assert/strict';
import type { Choice, GameSetup, Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { completeObservationGroups } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { advance, initializeDiscussion, cardCount, legalCardTargets } from '../../packages/engine/src/runtime/engine.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import { replay, type RecordedChoice } from '../../packages/engine/src/runtime/replay.js';
import { validateSetup } from '../../packages/engine/src/runtime/setup.js';
import { initialRoleViolation, requiredAttribute } from '../../packages/engine/src/runtime/setup-rules.js';
import { BOARDS, type RulePack, type EngineState } from '../../packages/engine/src/runtime/model.js';
import { generator, choose } from '../comprehensive/random-choices.js';

export interface CampaignCase {
  id: string; script: number; seed: number; pathSeed: number; theme: string;
  setup: GameSetup; opening: PlayerView; choices: RecordedChoice[]; history: Observation[];
  winner?: EngineState['winner']; forward: string; replay: string;
  coverage: Record<string, number>;
}
function shuffle<T>(xs: readonly T[], draw: (n: number) => number) {
  const result = [...xs];
  for (let i = result.length - 1; i > 0; i--) { const j = draw(i + 1); [result[i], result[j]] = [result[j]!, result[i]!]; }
  return result;
}
const ordinary = ['男学生', '女学生', '住院患者', '巫女', '大小姐', '从者', '医生', '职员', '刑警', '黑猫', '教主', '护士', '学者', '军人', '偶像', '媒体人'];

export function randomSetup(pack: RulePack, seed: number, theme: number): GameSetup {
  const draw = generator(seed);
  for (let attempt = 0; attempt < 5000; attempt++) {
    const plots = shuffle(Object.values(pack.plots), draw);
    const y = plots.find(p => p.type === 'Y')!;
    let xs = plots.filter(p => p.type === 'X').slice(0, pack.setupRules.xSlots);
    if (pack.module === 'BTX' && theme === 2) xs = ['妄想扩大病毒', '因果线'].map(n => pack.plots[n]!);
    if (pack.module === 'FS' && theme === 2) xs = [pack.plots['开膛者的魔影']!];
    const x = xs.map(p => p.name), pool: Record<string, number> = {};
    if ([y, ...xs].some(p => p.pair)) continue;
    for (const p of [y, ...xs]) for (const [role, count] of Object.entries(p.identities))
      pool[role] = Math.min((pool[role] ?? 0) + count, pack.identities[role]!.max ?? Infinity);
    if (pack.setupRules.optionalQuota && pool[pack.setupRules.optionalQuota]) pool[pack.setupRules.optionalQuota] = draw(pool[pack.setupRules.optionalQuota]! + 1);
    const roles = shuffle([...Object.entries(pool).flatMap(([r, n]) => Array<string>(n).fill(r)), '平民'], draw);
    if (roles.length > 7 || roles.length < 3) continue;
    const preferred = theme === 0 ? ['神灵', '转校生'] : theme === 1 ? ['大人物', '从者'] : ['临时工', '教主'];
    const cards = [...preferred, ...shuffle(ordinary.filter(c => !preferred.includes(c)), draw)];
    const characters: GameSetup['characters'] = [];
    for (const [i, identity] of roles.entries()) {
      const at = cards.findIndex(c => pack.characters[c]?.supported &&
        !initialRoleViolation(pack, y.name, c, identity) &&
        (!requiredAttribute(pack, y.name, x, c, identity) || pack.characters[c]!.attributes.includes(requiredAttribute(pack, y.name, x, c, identity)!)));
      if (at < 0) break;
      const character = cards.splice(at, 1)[0]!, def = pack.characters[character]!;
      characters.push({ id: 'c' + i, character, identity, initialArea: def.initial[draw(def.initial.length)]!,
        ...(def.construction?.arrival?.parameter === 'enterLoop' && { enterLoop: 2 }),
        ...(def.construction?.arrival?.parameter === 'enterDay' && { enterDay: 2 + draw(2) }),
        ...(def.abilityArea && { territory: BOARDS[draw(BOARDS.length)]! }) });
    }
    if (characters.length !== roles.length) continue;
    if (theme === 2 && pack.characters['模仿犯']?.supported) {
      const target = characters[draw(characters.length)]!;
      const def = pack.characters['模仿犯']!;
      characters.push({ id: 'copy', character: '模仿犯', identity: target.identity, copiedFrom: target.id, initialArea: def.initial[draw(def.initial.length)]! });
    }
    const owners = shuffle(characters.filter(c => pack.identities[c.identity]?.culpritRequirement !== 'forbidden'), draw)
      .sort((a, b) => Number(pack.identities[b.identity]?.culpritRequirement === 'required') - Number(pack.identities[a.identity]?.culpritRequirement === 'required'));
    const names = shuffle(Object.values(pack.incidents).filter(e => e.supported && e.crowdThreshold === undefined).map(e => e.name), draw);
    const required = (pack.setupRules.requirements ?? []).filter(r => [y.name, ...x].includes(r.plot)).flatMap(r => r.incident ? [r.incident] : []);
    const scheduled = [...new Set([...required, ...(theme === 1 || theme === 2 ? ['医院事故'] : []), ...names])].slice(0, Math.min(3, owners.length));
    const setup: GameSetup = { module: pack.module, anniversary: pack.anniversary, loops: 2, days: 3,
      y: y.name, x, characters, captain: 'p0', discussion: 'allowed',
      incidents: scheduled.map((name, i) => ({ day: i + 1, name, culprit: owners[i]!.id })),
      ...(pack.anniversary && { anniversaryFragment: characters.find(c => c.identity === '平民' && c.character !== '模仿犯')!.id }) };
    if (!validateSetup(pack, setup).length) return setup;
  }
  throw Error(`No valid random setup: ${pack.module}/${seed}/${theme}`);
}

function action(s: EngineState, draw: (n: number) => number, mode: number): Choice {
  const p = s.pending!;
  if (p.kind === 'guess') {
    const result = choose(s, draw);
    if (result.kind === 'guess') {
      const actual = s.characters[result.character]!.initialIdentity;
      // Civilian-biased guesses can fail; the other modes use the actual role.
      result.identity = mode === 1 ? '平民' : actual;
    }
    return result;
  }
  if (p.kind !== 'cards') {
    const options = p.options.filter(o => o.kind !== 'request-final-guess' && o.kind !== 'vote-final-guess');
    const active = options.filter(o => o.kind !== 'continue');
    const choices = mode === 2 && active.length && draw(3) !== 0 ? active : options;
    return choices.length ? choices[draw(choices.length)]! : choose(s, draw);
  }
  if (mode === 0) return choose(s, draw);
  const targets = shuffle(legalCardTargets(s, p.actor), draw);
  const cards = shuffle(s.cards.filter(c => c.owner === p.actor && c.status === 'hand'), draw);
  const owner = s.setup.incidents.find(e => e.day === s.day)?.culprit;
  const favored = mode === 1 ? 'paranoia+1' : 'goodwill+1';
  const at = cards.findIndex(c => c.kind === favored);
  if (at >= 0) cards.unshift(...cards.splice(at, 1));
  if (mode === 1 && owner && targets.includes(owner)) targets.unshift(...targets.splice(targets.indexOf(owner), 1));
  return { kind: 'cards', placements: cards.slice(0, cardCount(s, p.actor)).map((c, i) => ({ card: c.id, target: targets[i]! })) };
}

export function generateCase(script: number, setup: GameSetup, seed: number, path: number, theme: string): CampaignCase {
  const pack = compileOfficial(setup.module, setup.anniversary), pathSeed = seed + 100003 * (path + 1), draw = generator(pathSeed);
  const initial = initializeDiscussion(pack, setup, 100000);
  assert.ok(initial.state, JSON.stringify(initial.diagnostics));
  let state = initial.state;
  const opening = initialPlacementView(state);
  // Controlled common assumption: public character names, including future arrivals; no secret role or arrival parameter.
  opening.roster = setup.characters.map(({ id, character }) => ({ id, character }));
  opening.observations = [];
  const choices: RecordedChoice[] = [], coverage: Record<string, number> = {};
  let forward = 'complete';
  const start = performance.now();
  while (!state.winner) {
    if (!state.pending || choices.length >= 1200 || performance.now() - start > 15000) { forward = 'generation-limit'; break; }
    const choice = action(state, draw, path % 3), actor = state.pending.actor;
    coverage['choice:' + choice.kind] = (coverage['choice:' + choice.kind] ?? 0) + 1;
    const result = advance(pack, state, actor, { id: `campaign-${choices.length}`, expectedRevision: state.revision, decisionId: state.pending.id, choice }, 100000);
    assert.notEqual(result.status, 'rejected', JSON.stringify(result));
    if (result.status === 'rejected') throw Error(result.reason);
    choices.push({ actor, choice }); state = result.state;
  }
  const history = state.observations.protagonists;
  for (const group of completeObservationGroups(history, true)) {
    if (group.length > 1) coverage.simultaneousGroups = (coverage.simultaneousGroups ?? 0) + 1;
    if (group.filter(o => o.type === 'character' && o.data.status === 'dead').length > 1) coverage.simultaneousDeaths = (coverage.simultaneousDeaths ?? 0) + 1;
    for (const o of group) {
      coverage['observation:' + o.type] = (coverage['observation:' + o.type] ?? 0) + 1;
      if (o.type === 'character' && o.data.status === 'alive') coverage.arrivalOrRevival = (coverage.arrivalOrRevival ?? 0) + 1;
    }
  }
  const check = replay(pack, { setup, choices, stepBudget: 100000, expectedObservations: { protagonists: history } });
  assert.equal(check.status, 'replayed', JSON.stringify(check));
  return { id: `s${script}-p${path}`, script, seed, pathSeed, theme, setup, opening, choices, history,
    winner: state.winner, forward, replay: check.status, coverage };
}
