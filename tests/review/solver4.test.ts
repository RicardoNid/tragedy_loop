import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ReviewSolver4 } from '../../apps/server/src/solver4-runner.js';
import { buildReviewServer } from '../../apps/server/src/review.js';
import {
  openGame,
  reviewProfiles,
  solverInputs,
  type Session,
} from '../../apps/server/src/review-game.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { CandidateMatrix } from '../../apps/web/src/CandidateMatrix.js';
import type { Choice } from '../../packages/contracts/src/game.js';
import { revealCards } from './card-reveal-fixture.js';

function submit(game: Session, choice: Choice) {
  const port = game.protagonists.p0,
    v = port.view();
  assert.notEqual(
    port.submit({
      id: String(v.revision),
      expectedRevision: v.revision,
      decisionId: v.decision!.id,
      choice,
    }).status,
    'rejected',
  );
}
for (const profile of ['FS', 'BTX', 'FS-anniversary', 'BTX-anniversary'] as const) {
  test(`solver4 UI adapter preserves ${profile} candidates and complete relation programs`, () => {
    const game = openGame(reviewProfiles[profile]);
    assert.equal(game.status, 'ready');
    if (game.status !== 'ready') return;
    try {
      const runner = new ReviewSolver4();
      assert.equal(runner.update(solverInputs(game).solver4).status, 'waiting');
      submit(game, { kind: 'start' });
      assert.equal(runner.update(solverInputs(game).solver4).status, 'waiting');
      submit(game, { kind: 'continue' });
      assert.equal(runner.update(solverInputs(game).solver4).status, 'awaiting-reveal');
      revealCards(game);
      const input = solverInputs(game).solver4;
      assert(!JSON.stringify(input).includes('"secret"'));
      assert(input.current.characters.every((c) => !('identity' in c)));
      const core = new Solver4(
        compileOfficial(input.opening.module, input.opening.anniversary),
        input.opening,
        'protagonists',
        { nativeWorkLimit: 0 },
      );
      core.update(input.current);
      const initial = runner.update(input);
      assert.deepEqual(initial.candidates, core.snapshot().candidates);
      assert.deepEqual(initial.sourceTrace, core.sourceTrace());
      assert.equal(initial.rosterBasis, core.snapshot().coverage.rosterBasis);
      if (profile.startsWith('BTX')) {
        const contract = initial.relation!.branches.filter((b) => b.y === '和我签订契约吧！');
        assert(contract.length > 0);
        for (const id of ['doctor', 'boyStudent', 'patient', 'teacher']) {
          assert(contract.every((b) => !b.domains['identity:' + id]!.includes('关键人物')));
          assert.equal(initial.candidates['identity:' + id]!['关键人物'], 'possible');
        }
        assert.deepEqual(initial.setupRelations, [
          '若采用规则 Y「和我签订契约吧！」，「关键人物」必须具有「少女」属性。',
        ]);
      } else {
        assert.deepEqual(initial.setupRelations, []);
      }
      const expected = core.refine(1),
        actual = runner.refine(1);
      assert.deepEqual(actual.candidates, expected.candidates);
      const relation = expected.relations.at(-1)!.proposition;
      assert.equal(relation.kind, 'relation');
      if (relation.kind !== 'relation') return;
      assert.deepEqual(actual.relation, {
        ...relation,
        branches: relation.branches.map((b) => ({
          ...b,
          factors: b.factors.map(({ name, inputs, program }) => ({ name, inputs, program })),
        })),
      });
      assert.equal(actual.through, input.current.observations.length);
      assert.equal(actual.revision, input.current.revision);
      assert.equal('proofs' in actual, false);
      assert.deepEqual(
        runner.update({ ...input, current: { ...input.current, revision: 0 } }),
        actual,
      );
      // Refinement starts only after reveal and preserves the core's complete relation.
      assert.deepEqual(actual.sourceTrace, core.sourceTrace());
    } finally {
      game.host.close();
    }
  });
}

test('solver4 HTTP work stays asynchronous, public and revision-scoped', async () => {
  const app = buildReviewServer();
  try {
    const created = (await app.inject({ method: 'POST', url: '/api/games' })).json();
    let view = created.view;
    for (const kind of ['start', 'continue']) {
      view = (
        await app.inject({
          method: 'POST',
          url: `/api/games/${created.id}/p0`,
          payload: {
            id: kind,
            expectedRevision: view.revision,
            decisionId: view.decision.id,
            choice: { kind },
          },
        })
      ).json();
    }
    const url = `/api/games/${created.id}/solver4`;
    assert.equal((await app.inject(url)).json().status, 'awaiting-reveal');
    for (const actor of ['mastermind', 'p0', 'p1', 'p2']) {
      const current = (await app.inject(`/api/games/${created.id}/${actor}`)).json();
      const menu = current.decision.cardPlacement;
      const response = await app.inject({ method: 'POST', url: `/api/games/${created.id}/${actor}`, payload: {
        id: actor, expectedRevision: current.revision, decisionId: current.decision.id,
        choice: { kind: 'cards', placements: menu.cards.slice(0, menu.count).map((card: string, i: number) => ({ card, target: menu.targets[i] })) },
      } });
      assert.equal(response.statusCode, 200);
      view = response.json();
    }
    assert.equal((await app.inject(url)).json().status, 'running');
    assert.equal((await app.inject('/api/health')).statusCode, 200);
    let result;
    for (let i = 0; i < 200; i++) {
      result = (await app.inject(url)).json();
      if (result.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert(['ready', 'partial'].includes(result.status), JSON.stringify(result));
    assert.equal(result.revision, view.revision);
    assert.equal(result.through, view.observations.length);
    assert.equal(Object.keys(result.candidates).filter((k) => k.startsWith('identity:')).length, 6);
    assert(!JSON.stringify(result).includes('"secret"'));
    assert.equal((await app.inject('/api/games/missing/solver4')).statusCode, 404);
  } finally {
    await app.close();
  }
});

for (const anniversary of [false, true])
  test(`contract is excluded at the first reveal without a girl, anniversary=${anniversary}`, () => {
    const game = openGame({
      module: 'BTX',
      anniversary,
      loops: 2,
      days: 2,
      captain: 'p0',
      discussion: 'allowed',
      y: '谋杀计划',
      x: ['流言四起', '因果线'],
      incidents: [],
      characters: [
        { id: 'doctor', character: '医生', identity: '关键人物' },
        { id: 'boy', character: '男学生', identity: '杀手' },
        { id: 'patient', character: '住院患者', identity: '主谋' },
        { id: 'teacher', character: '教师', identity: '传谣人' },
        { id: 'office', character: '职员', identity: '平民' },
      ],
      ...(anniversary && { anniversaryFragment: 'office' }),
    });
    assert.equal(game.status, 'ready');
    if (game.status !== 'ready') return;
    try {
      submit(game, { kind: 'start' });
      submit(game, { kind: 'continue' });
      revealCards(game);
      const view = new ReviewSolver4().update(solverInputs(game).solver4);
      assert.equal(view.candidates['rule:Y']!['和我签订契约吧！'], 'excluded');
      assert.deepEqual(view.setupRelations, []);
      assert(view.relation!.branches.every((b) => b.y !== '和我签订契约吧！'));
    } finally {
      game.host.close();
    }
  });

test('shared matrix uses solver4 judgments verbatim without changing solver1 defaults', () => {
  const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const React = require('react');
  Object.assign(globalThis, { React });
  const { renderToStaticMarkup } = require('react-dom/server');
  const props = {
    title: '角色',
    heading: '角色',
    columns: ['甲', '乙', '丙'],
    rows: [
      {
        id: 'a',
        label: '男学生',
        values: ['甲', '乙'],
        verified: ['甲'],
        judgments: { 甲: 'certain', 乙: 'possible', 丙: 'excluded' },
      },
    ],
  };
  const rendered = renderToStaticMarkup(React.createElement(CandidateMatrix, props));
  assert.match(rendered, /男学生 · 甲：确定是/);
  assert.match(rendered, /男学生 · 乙：可能是/);
  assert.match(rendered, /男学生 · 丙：确定不是/);
  delete (props.rows[0] as { judgments?: unknown }).judgments;
  assert.match(
    renderToStaticMarkup(React.createElement(CandidateMatrix, props)),
    /男学生 · 甲：可能是/,
  );
});
