import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { CandidateMatrix } from '../../apps/web/src/CandidateMatrix.js';
import fixture from './fixtures/btx-key-death-public.json' with { type: 'json' };
import type { PlayerView, Observation } from '../../packages/contracts/src/game.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { ReviewSolver4 } from '../../apps/server/src/solver4-runner.js';

const opening = fixture.opening as PlayerView;
const records = fixture.current.observations as Observation[];
test('reported BTX #30 death alone stays possible; #31 failure immediately determines key person without native replay', () => {
  const solver = new Solver4(compileOfficial('BTX'), opening, 'protagonists', {
    nativeWorkLimit: 0,
  });
  solver.append(records.slice(0, 30));
  assert.equal(solver.snapshot().candidates['identity:popIdol']!['关键人物'], 'possible');
  solver.append(records.slice(30, 31));
  assert.equal(solver.snapshot().candidates['identity:popIdol']!['关键人物'], 'certain');
  assert.equal(solver.snapshot().candidates['identity:popIdol']!['平民'], 'excluded');
  solver.append(records.slice(31));
  assert.equal(solver.snapshot().candidates['identity:popIdol']!['关键人物'], 'certain');
  const windows = solver.snapshot().coverage.closedWindows;
  assert.equal(windows.length, new Set(windows).size);
  const replay = solver.reconstruct();
  assert.deepEqual(replay.snapshot().candidates, solver.snapshot().candidates);
  const ui = new ReviewSolver4().update({ opening, current: fixture.current as PlayerView });
  assert.equal(ui.candidates['identity:popIdol']!['关键人物'], 'certain');
  const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const React = require('react');
  Object.assign(globalThis, { React });
  const html = require('react-dom/server').renderToStaticMarkup(
    React.createElement(CandidateMatrix, {
      title: '身份',
      heading: '角色',
      columns: ['关键人物', '平民'],
      rows: [
        {
          id: 'popIdol',
          label: '偶像',
          values: ['关键人物'],
          verified: ['关键人物'],
          judgments: ui.candidates['identity:popIdol'],
        },
      ],
    }),
  );
  assert.match(html, /偶像 · 关键人物：确定是/);
  assert.match(html, /✓/);
  assert.match(html, /偶像 · 平民：确定不是/);
});
for (const interrupted of [false, true])
  test(`death without failure uses only a completed window, interrupted=${interrupted}`, () => {
    const solver = new Solver4(compileOfficial('BTX'), opening, 'protagonists', {
      nativeWorkLimit: 0,
    });
    solver.append(records.slice(0, 30));
    solver.append([
      {
        ...records[31]!,
        sequence: 31,
        completion: { scope: 'window', loop: 1, day: 1, phase: 'day-end', interrupted },
      },
    ]);
    assert.equal(
      solver.snapshot().candidates['identity:popIdol']!['关键人物'],
      interrupted ? 'possible' : 'excluded',
    );
  });
test('a native loop-end rule can explain failure without identifying any character as the key', () => {
  const view = structuredClone(opening);
  view.boards.shrine = 2;
  const solver = new Solver4(compileOfficial('BTX'), view, 'protagonists', { nativeWorkLimit: 0 });
  solver.append([
    records[0]!,
    { sequence: 2, loop: 1, day: 5, phase: 'loop-end', type: 'boundary', data: {} },
    {
      sequence: 3,
      loop: 1,
      day: 5,
      phase: 'loop-end',
      type: 'failure',
      data: { result: 'protagonist-failure' },
    },
  ]);
  assert.equal(solver.snapshot().status, 'consistent');
  assert.equal(solver.snapshot().candidates['identity:popIdol']!['关键人物'], 'excluded');
  assert.equal(solver.snapshot().candidates['identity:popIdol']!['平民'], 'possible');
  assert.notEqual(solver.snapshot().candidates['rule:Y']!['被封印的邪灵'], 'excluded');
});
