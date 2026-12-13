import assert from 'node:assert/strict';
import type { Observation } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { advance, initializeDiscussion } from '../../packages/engine/src/runtime/engine.js';
import { project } from '../../packages/engine/src/runtime/ports.js';
import { BOARDS, canonical, type EngineState } from '../../packages/engine/src/runtime/model.js';
import { checkpoint, hash, observers, type History } from './official-harness.js';

type Checkpoint = ReturnType<typeof checkpoint>;
export interface ProtocolCheckpoint {
  /** -1 is the initial state; subsequent indices address unchanged old commands. */
  step: number;
  previous: Checkpoint;
  current: Checkpoint;
  omitted: { completionFields: number; cardsComplete: boolean; visibleBoardSnapshots: {
    path: string; fields: ('attachments' | 'curses')[]; previousHash: string; currentHash: string;
  }[] };
}
export interface ProtocolMigration {
  history: History;
  sourceHistoryHash: string;
  currentHistoryHash: string;
  sourceRuleDigest: string;
  checkpoints: ProtocolCheckpoint[];
}
export interface OfficialProtocolManifest {
  schema: 2;
  protocol: 'public-window-card-receipt-and-visible-board-v2';
  sourceHistoriesHash: string;
  historiesHash: string;
  games: number;
  commands: number;
  checkpoints: number;
  views: number;
  entries: ProtocolMigration[];
  scope: { semanticAcceptance: false; deferredModules: ['AHR', 'LL']; meaning: string };
}

const phases = new Set(['briefing', 'discussion', 'loop-start', 'day-start', 'mastermind-cards',
  'protagonist-cards', 'card-resolution', 'mastermind-abilities', 'protagonist-abilities', 'incident',
  'captain-change', 'day-end', 'loop-end', 'final-guess', 'finished']);
function omitCompletion(rows: Observation[]) {
  let fields = 0;
  for (const row of rows) {
    if (row.completion === undefined) continue;
    assert.equal(row.type, 'boundary', 'Completion may only annotate a boundary');
    const completion = row.completion;
    assert.deepEqual(Object.keys(completion).sort(), ['day', 'interrupted', 'loop', 'phase', 'scope'],
      'Unreviewed completion fields');
    assert.equal(completion.scope, 'window');
    assert(Number.isSafeInteger(completion.loop) && completion.loop >= 1);
    assert(Number.isSafeInteger(completion.day) && completion.day >= 1);
    assert(phases.has(completion.phase));
    assert.equal(typeof completion.interrupted, 'boolean');
    delete row.completion; fields++;
  }
  return fields;
}

/** The four reviewed old HSA checkpoints stop at the first choice of an
 * occurred disappearance, before its first effect. The entry snapshot can
 * therefore be checked against the current physical board without guessing
 * historical state. No other frame path or completed/advanced scope is bridged. */
function omitVisibleBoardAdditions(state: EngineState): ProtocolCheckpoint['omitted']['visibleBoardSnapshots'] {
  const omitted: ProtocolCheckpoint['omitted']['visibleBoardSnapshots'] = [];
  const attachmentKeys = ['streamer-target', 'no-protagonist-cards', 'causal-ex', 'lockdown-area'];
  const expectedAttachments = [...attachmentKeys.flatMap(key => state.flags[key] ? [['', key, state.flags[key]]] : []),
    ...Object.values(state.characters).flatMap(character => attachmentKeys.flatMap(key =>
      character.flags[key] ? [[character.id, key, character.flags[key]]] : []))];
  for (const [index, frame] of (state.batch?.frames ?? []).entries()) {
    const encoded = frame.bound.beforeVisible;
    if (encoded === undefined) continue;
    const snapshot = JSON.parse(encoded) as Record<string, unknown>;
    const additions = (['attachments', 'curses'] as const).filter(key => Object.hasOwn(snapshot, key));
    if (state.setup.module === 'HSA' && state.phase === 'incident' && frame.kind === 'incident' && frame.incident === '失踪' &&
        frame.occurrence && frame.step === 0 && !frame.awaiting && !state.batch!.settled && state.pending?.kind === 'choice') {
      assert.equal(Object.hasOwn(snapshot, 'curses'), Boolean(state.curses?.length), 'Missing or empty native curse snapshot field');
      assert.equal(Object.hasOwn(snapshot, 'attachments'), expectedAttachments.length > 0, 'Missing or empty native attachment snapshot field');
    }
    if (!additions.length) continue;
    assert.equal(state.setup.module, 'HSA', 'Unreviewed visible-board snapshot module');
    assert.equal(state.phase, 'incident', 'Unreviewed visible-board snapshot phase');
    assert.equal(frame.kind, 'incident', 'Unreviewed visible-board frame kind');
    assert.equal(frame.incident, '失踪', 'Unreviewed visible-board incident');
    assert.equal(frame.occurrence, true, 'Only an occurred native incident entry is reviewed');
    assert.equal(frame.step, 0, 'Advanced incident snapshot is not reviewed');
    assert.equal(frame.awaiting, undefined, 'Awaiting incident snapshot is not reviewed');
    assert.equal(state.batch!.settled, undefined, 'Settled incident snapshot is not reviewed');
    assert.equal(state.pending?.kind, 'choice', 'Only the pre-effect native choice checkpoint is reviewed');
    assert.equal(canonical(snapshot), encoded, 'Noncanonical visible-board snapshot');
    assert.deepEqual(Object.keys(snapshot).sort(), ['characters', 'boards', 'ex', ...additions].sort(),
      'Unreviewed visible-board snapshot fields');
    const currentHash = hash(snapshot);
    if (Object.hasOwn(snapshot, 'attachments')) {
      const attachments = snapshot.attachments;
      assert(Array.isArray(attachments) && attachments.length > 0, 'Empty or invalid attachment snapshot');
      for (const attachment of attachments) {
        assert(Array.isArray(attachment) && attachment.length === 3 && attachment.every(value => typeof value === 'string'),
          'Invalid attachment snapshot tuple');
        const [owner, key, value] = attachment as [string, string, string];
        assert(owner === '' || Object.hasOwn(state.characters, owner));
        assert(attachmentKeys.includes(key) && value.length > 0, 'Unreviewed attachment key or value');
      }
      assert.deepEqual(attachments, expectedAttachments, 'Attachment snapshot does not match the untouched entry board');
      delete snapshot.attachments;
    }
    if (Object.hasOwn(snapshot, 'curses')) {
      const curses = snapshot.curses;
      assert(Array.isArray(curses) && curses.length > 0, 'Empty or invalid curse snapshot');
      const ids = new Set<string>();
      for (const curse of curses) {
        assert(curse && typeof curse === 'object' && !Array.isArray(curse), 'Invalid curse snapshot entry');
        assert.deepEqual(Object.keys(curse).sort(), ['id', 'target'], 'Unreviewed curse snapshot fields');
        assert(typeof curse.id === 'string' && curse.id.length > 0 && !ids.has(curse.id), 'Invalid curse snapshot id');
        assert(typeof curse.target === 'string' && ((BOARDS as readonly string[]).includes(curse.target) ||
          Object.hasOwn(state.characters, curse.target)), 'Invalid curse snapshot target');
        ids.add(curse.id);
      }
      assert.deepEqual(curses, state.curses, 'Curse snapshot does not match the untouched entry board');
      delete snapshot.curses;
    }
    assert.deepEqual(snapshot, { characters: Object.values(state.characters).map(character =>
      [character.id, character.area, character.status, character.counters]), boards: state.boards, ex: state.ex },
      'Historical snapshot is not the untouched native entry board');
    frame.bound.beforeVisible = canonical(snapshot);
    omitted.push({ path: `batch.frames[${index}].bound.beforeVisible`, fields: additions, previousHash: hash(snapshot), currentHash });
  }
  return omitted;
}

/** A narrowly reviewed protocol bridge. It never removes game data, arbitrary
 * flags, receipts, ordering, private state or unknown extension fields. New
 * protocol semantics require their own regressions; this proves old data equal. */
export function bridgeProtocolCheckpoint(state: EngineState, previous: Checkpoint, sourceRuleDigest: string) {
  assert.match(sourceRuleDigest, /^[a-f0-9]{64}$/);
  const before = hash(state), legacy = structuredClone(state);
  // Announcement delivery is now delayed for mastermind-owned windows. Compare
  // the same underlying game and the old immediate-delivery view here; the new
  // publication boundary is verified by phase-announcements.test.ts.
  if (legacy.announcementHold) {
    assert(['mastermind-abilities', 'day-end', 'loop-start', 'loop-end'].includes(legacy.phase));
    assert(legacy.announcementHold.publicLength <= legacy.observations.public.length);
    assert(legacy.announcementHold.protagonistLength <= legacy.observations.protagonists.length);
    delete legacy.announcementHold;
  }
  legacy.ruleDigest = sourceRuleDigest;
  const completionFields = Object.values(legacy.observations).reduce((sum, rows) => sum + omitCompletion(rows), 0);
  const cardsComplete = Object.hasOwn(legacy.flags, 'cards-complete');
  if (cardsComplete) {
    assert.equal(legacy.flags['cards-complete'], 'yes', 'Unreviewed card completion value');
    assert.equal(legacy.flags['cards-part'], '3', 'Card receipt before all three stages completed');
    delete legacy.flags['cards-complete'];
  }
  const visibleBoardSnapshots = omitVisibleBoardAdditions(legacy);
  assert.equal(hash(legacy), previous.state, 'State differs beyond reviewed protocol fields');
  for (const [index, observer] of observers.entries()) {
    const view = project({ ...state, announcementHold: undefined }, observer);
    omitCompletion(view.observations);
    assert.equal(hash(view), previous.views[index], 'View differs beyond reviewed completion field: ' + observer);
  }
  assert.equal(hash(state), before, 'Protocol bridge mutated native input');
  return { current: checkpoint(state), omitted: { completionFields, cardsComplete, visibleBoardSnapshots } };
}

/** Replay the original complete Commands; no generation, ID rebinding, retries
 * to find another path or alteration of old expected outcomes is allowed. */
export function migrateOfficialProtocolHistory(source: History): ProtocolMigration {
  const sourceHistoryHash = hash(source), history = structuredClone(source);
  const pack = compileOfficial(source.setup.module, source.setup.anniversary);
  const initialized = initializeDiscussion(pack, source.setup);
  assert.deepEqual(initialized.diagnostics, []);
  assert(initialized.state);
  let state = initialized.state;
  const checkpoints: ProtocolCheckpoint[] = [];
  const inspect = (step: number, expected: Checkpoint) => {
    const result = bridgeProtocolCheckpoint(state, expected, source.ruleDigest);
    checkpoints.push({ step, previous: structuredClone(expected), ...result });
    return result.current;
  };
  history.ruleDigest = pack.digest;
  history.initial = inspect(-1, source.initial);
  for (const [index, step] of source.steps.entries()) {
    const before = hash(state);
    const result = advance(pack, state, step.actor, step.command);
    assert.equal(result.status, 'ok', source.scenario + ' original command ' + index + ': ' + result.reason);
    assert.equal(hash(state), before, 'advance mutated previous checkpoint');
    state = result.state;
    history.steps[index]!.expected = inspect(index, step.expected);
  }
  assert.equal(state.phase, 'finished');
  assert.deepEqual({ winner: state.winner, loop: state.loop, day: state.day, incidents: state.incidents },
    { winner: source.winner, loop: source.loop, day: source.day, incidents: source.incidents },
    'Legacy outcome changed');
  assert.equal(hash(source), sourceHistoryHash, 'Source history was modified');
  return { history, sourceHistoryHash, currentHistoryHash: hash(history), sourceRuleDigest: source.ruleDigest, checkpoints };
}

export function buildOfficialProtocolManifest(histories: History[]): OfficialProtocolManifest {
  const sourceHistoriesHash = hash(histories), entries = histories.map(migrateOfficialProtocolHistory);
  const checkpoints = entries.reduce((sum, entry) => sum + entry.checkpoints.length, 0);
  assert.equal(hash(histories), sourceHistoriesHash);
  return { schema: 2, protocol: 'public-window-card-receipt-and-visible-board-v2', sourceHistoriesHash,
    historiesHash: hash(entries.map(entry => entry.history)), games: entries.length,
    commands: histories.reduce((sum, history) => sum + history.steps.length, 0), checkpoints,
    views: checkpoints * observers.length, entries,
    scope: { semanticAcceptance: false, deferredModules: ['AHR', 'LL'],
      meaning: 'Old command/protocol compatibility only; this is not independent semantic acceptance of every rule.' } };
}

/** Resolve a reviewed, persisted manifest while keeping old evidence pinned.
 * Actual execution is still checked by official-harness.verify against every
 * new full-field checkpoint, including the newly added protocol fields. */
export function reviewedProtocolHistories(histories: History[], manifest: OfficialProtocolManifest): History[] {
  assert.equal(manifest.schema, 2);
  assert.equal(manifest.protocol, 'public-window-card-receipt-and-visible-board-v2');
  assert.equal(manifest.sourceHistoriesHash, hash(histories));
  assert.equal(manifest.games, histories.length);
  assert.equal(manifest.entries.length, histories.length);
  for (const [index, entry] of manifest.entries.entries()) {
    const source = histories[index]!;
    assert.equal(entry.sourceHistoryHash, hash(source));
    assert.equal(entry.sourceRuleDigest, source.ruleDigest);
    assert.equal(entry.history.ruleDigest, compileOfficial(source.setup.module, source.setup.anniversary).digest,
      'Reviewed protocol manifest has a different current rule version');
    assert.equal(entry.currentHistoryHash, hash(entry.history));
    assert.equal(entry.checkpoints.length, source.steps.length + 1);
    const rest = (history: History) => ({ ...history, ruleDigest: undefined, initial: undefined,
      steps: history.steps.map(({ expected: _expected, ...step }) => step) });
    assert.deepEqual(rest(entry.history), rest(source), 'Reviewed manifest changed commands, setup or outcome');
    for (const [position, point] of entry.checkpoints.entries()) {
      assert.equal(point.step, position - 1);
      assert.deepEqual(point.previous, position === 0 ? source.initial : source.steps[position - 1]!.expected);
      assert.deepEqual(point.current, position === 0 ? entry.history.initial : entry.history.steps[position - 1]!.expected);
    }
  }
  const current = manifest.entries.map(entry => structuredClone(entry.history));
  assert.equal(manifest.historiesHash, hash(current));
  assert.equal(manifest.commands, histories.reduce((sum, history) => sum + history.steps.length, 0));
  assert.equal(manifest.checkpoints, manifest.commands + manifest.games);
  assert.equal(manifest.views, manifest.checkpoints * observers.length);
  return current;
}
