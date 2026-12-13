import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { advance, initializeDiscussion } from '../../packages/engine/src/runtime/engine.js';
import { canonical } from '../../packages/engine/src/runtime/model.js';
import { hash, type History } from './official-harness.js';
import { bridgeProtocolCheckpoint, buildOfficialProtocolManifest, migrateOfficialProtocolHistory,
  reviewedProtocolHistories } from './official-protocol-migration.js';

const source = JSON.parse(readFileSync(new URL('../../products/engine/tutorials/histories.json', import.meta.url), 'utf8')) as History[];
const sourceHash = '3f6fed8b016a399f4add880045cfb9bc929de584769befe0d337780dcbc70957';

test('reviewed protocol bridge preserves all 1124 original commands, 1140 old state anchors and 5700 old views', () => {
  assert.equal(hash(source), sourceHash, 'Review any change to the old evidence before migrating it');
  const manifest = buildOfficialProtocolManifest(source);
  assert.deepEqual([manifest.games, manifest.commands, manifest.checkpoints, manifest.views], [16, 1124, 1140, 5700]);
  assert.equal(manifest.entries.flatMap(entry => entry.checkpoints).filter(point => point.omitted.cardsComplete).length, 967);
  const snapshotPoints = manifest.entries.flatMap(entry => entry.checkpoints.filter(point => point.omitted.visibleBoardSnapshots.length)
    .map(point => ({ scenario: entry.history.scenario, step: point.step, snapshots: point.omitted.visibleBoardSnapshots })));
  assert.deepEqual(snapshotPoints.map(point => [point.scenario, point.step]),
    [10, 33, 53, 73].map(step => ['HSA-01G', step]));
  for (const point of snapshotPoints) {
    assert.equal(point.snapshots.length, 1);
    assert.equal(point.snapshots[0]!.path, 'batch.frames[0].bound.beforeVisible');
    assert.deepEqual(point.snapshots[0]!.fields, ['curses']);
    assert.notEqual(point.snapshots[0]!.previousHash, point.snapshots[0]!.currentHash);
  }
  const current = reviewedProtocolHistories(source, manifest);
  assert.equal(current.length, 16);
  for (const [index, history] of current.entries()) {
    const old = source[index]!;
    assert.deepEqual(history.steps.map(({ actor, command }) => ({ actor, command })),
      old.steps.map(({ actor, command }) => ({ actor, command })));
    assert.deepEqual([history.winner, history.loop, history.day, history.incidents],
      [old.winner, old.loop, old.day, old.incidents]);
    assert.notEqual(history.initial.state, old.initial.state, 'Current full-field checkpoints must not discard new protocol fields');
  }
  assert.equal(manifest.scope.semanticAcceptance, false);
  assert.deepEqual(manifest.scope.deferredModules, ['AHR', 'LL']);
  assert.equal(hash(source), sourceHash);

  const tampered = structuredClone(manifest);
  tampered.entries[0]!.history.steps[0]!.command.id += '-changed';
  tampered.entries[0]!.currentHistoryHash = hash(tampered.entries[0]!.history);
  tampered.historiesHash = hash(tampered.entries.map(entry => entry.history));
  assert.throws(() => reviewedProtocolHistories(source, tampered), /changed commands/);
  const alteredAnchor = structuredClone(manifest);
  alteredAnchor.entries[0]!.checkpoints[0]!.previous.state = '0'.repeat(64);
  assert.throws(() => reviewedProtocolHistories(source, alteredAnchor));
});

test('protocol bridge rejects changes to counters, private flags and public views instead of accepting another legal game', () => {
  const old = source[0]!, pack = compileOfficial(old.setup.module, old.setup.anniversary);
  const initial = initializeDiscussion(pack, old.setup).state!;
  const before = hash(initial);
  bridgeProtocolCheckpoint(initial, old.initial, old.ruleDigest);
  for (const change of ['counter', 'private-flag', 'card-receipt', 'premature-receipt', 'extra-completion-field'] as const) {
    const state = structuredClone(initial);
    if (change === 'counter') Object.values(state.characters)[0]!.counters.paranoia++;
    if (change === 'private-flag') state.flags['unreviewed-migration'] = 'yes';
    if (change === 'card-receipt') state.flags['cards-complete'] = 'no';
    if (change === 'premature-receipt') state.flags['cards-complete'] = 'yes';
    if (change === 'extra-completion-field') Object.assign(state.observations.public[0]!.completion!, { unreviewed: true });
    assert.throws(() => bridgeProtocolCheckpoint(state, old.initial, old.ruleDigest), change);
  }
  const wrongView = structuredClone(old.initial);
  wrongView.views[0] = '0'.repeat(64);
  assert.throws(() => bridgeProtocolCheckpoint(initial, wrongView, old.ruleDigest), /View differs/);
  assert.equal(hash(initial), before);
});

test('protocol migration rejects a changed original actor or old expected checkpoint without choosing another path', () => {
  const wrongActor = structuredClone(source[0]!);
  wrongActor.steps[0]!.actor = 'mastermind';
  assert.throws(() => migrateOfficialProtocolHistory(wrongActor), /original command 0/);
  const wrongCheckpoint = structuredClone(source[0]!);
  wrongCheckpoint.steps[0]!.expected.state = '0'.repeat(64);
  assert.throws(() => migrateOfficialProtocolHistory(wrongCheckpoint), /State differs/);
  assert.equal(hash(source), sourceHash);
});

test('visible-board bridge accepts only the unchanged pre-effect incident snapshot and rejects snapshot tampering', () => {
  const old = source.find(history => history.scenario === 'HSA-01G' && history.steps.length > 73)!;
  const pack = compileOfficial(old.setup.module, old.setup.anniversary);
  let current = initializeDiscussion(pack, old.setup).state!;
  for (const step of old.steps.slice(0, 11)) {
    const result = advance(pack, current, step.actor, step.command);
    assert.equal(result.status, 'ok'); current = result.state;
  }
  const anchor = old.steps[10]!.expected, before = hash(current);
  assert.deepEqual(bridgeProtocolCheckpoint(current, anchor, old.ruleDigest).omitted.visibleBoardSnapshots.map(point => point.fields), [['curses']]);
  for (const mode of ['missing-curses', 'empty-curses', 'wrong-target', 'wrong-id', 'extra-curse-field',
    'extra-snapshot-field', 'base-value', 'forged-attachment', 'noncanonical', 'advanced-step', 'wrong-kind',
    'changed-public-curse', 'extra-output'] as const) {
    const state = structuredClone(current), frame = state.batch!.frames[0]!;
    const snapshot = JSON.parse(frame.bound.beforeVisible!) as {
      curses?: { id: string; target: string; extra?: boolean }[];
      attachments?: string[][]; ex: number; unexpected?: boolean;
    };
    if (mode === 'missing-curses') delete snapshot.curses;
    if (mode === 'empty-curses') snapshot.curses = [];
    if (mode === 'wrong-target') snapshot.curses![0]!.target = 'hospital';
    if (mode === 'wrong-id') snapshot.curses![0]!.id = 'forged';
    if (mode === 'extra-curse-field') snapshot.curses![0]!.extra = true;
    if (mode === 'extra-snapshot-field') snapshot.unexpected = true;
    if (mode === 'base-value') snapshot.ex++;
    if (mode === 'forged-attachment') snapshot.attachments = [['', 'streamer-target', 'boyStudent']];
    if (mode === 'advanced-step') frame.step = 1;
    if (mode === 'wrong-kind') frame.kind = 'mandatory';
    if (mode === 'changed-public-curse') {
      state.curses![0]!.target = snapshot.curses![0]!.target = 'hospital';
    }
    if (mode === 'extra-output') state.observations.public.push({ sequence: 999, loop: state.loop, day: state.day,
      phase: 'incident', type: 'no-effect', data: { day: state.day } });
    frame.bound.beforeVisible = canonical(snapshot) + (mode === 'noncanonical' ? ' ' : '');
    assert.throws(() => bridgeProtocolCheckpoint(state, anchor, old.ruleDigest), mode);
  }
  assert.equal(hash(current), before); assert.equal(hash(source), sourceHash);
});
