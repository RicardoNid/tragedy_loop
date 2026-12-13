import test from 'node:test';
import assert from 'node:assert/strict';
import { ReviewSolver4 } from '../../apps/server/src/solver4-runner.js';
import { nativeRecordRelations } from '../../apps/server/src/solver4-display.js';
import { openGame, solverInputs } from '../../apps/server/src/review-game.js';
import {
  compactRecordRelations,
  relationSentence,
} from '../../apps/web/src/solver4-relation-view.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { Choice } from '../../packages/contracts/src/game.js';

for (const module of ['FS', 'BTX'] as const)
  test(`${module} real public history ${module === 'FS' ? 'produces a short mastermind-or-rumor relation' : 'retains uncertainty while native work is pending'}`, () => {
    const game = openGame({
      module,
      anniversary: false,
      loops: 2,
      days: 2,
      captain: 'p0',
      discussion: 'allowed',
      y: module === 'FS' ? '复仇的火种' : '谋杀计划',
      x: module === 'FS' ? ['开膛者的魔影'] : ['流言四起', '因果线'],
      incidents: [],
      characters: [
        { id: 'a', character: '男学生', identity: '主谋' },
        { id: 'b', character: '住院患者', identity: module === 'FS' ? '杀人狂' : '关键人物' },
        { id: 'c', character: '巫女', identity: module === 'FS' ? '传谣人' : '杀手' },
        ...(module === 'BTX' ? [{ id: 'd', character: '刑警', identity: '传谣人' }] : []),
      ],
    });
    assert.equal(game.status, 'ready');
    if (game.status !== 'ready') return;
    try {
      let used = false;
      for (let i = 0; i < 40; i++) {
        const port = [game.mastermind, ...Object.values(game.protagonists)].find(
          (p) => p.view().decision,
        )!;
        const view = port.view(),
          decision = view.decision!;
        if (view.phase === 'mastermind-abilities' && view.boards.school === 1) break;
        let choice: Choice;
        if (decision.cardPlacement) {
          const menu = decision.cardPlacement;
          const cards = menu.cards.filter(
            (id) =>
              !['horizontal', 'vertical', 'diagonal'].includes(
                view.hands[decision.actor]!.find((c) => c.id === id)!.kind,
              ),
          );
          choice = {
            kind: 'cards',
            placements: cards.slice(0, menu.count).map((card, n) => ({
              card,
              target: menu.targets.filter((t) => ['a', 'b', 'c'].includes(t))[n]!,
            })),
          };
        } else if (
          !used &&
          decision.options.some((c) => c.kind === 'ability' && c.ability === 'brain')
        ) {
          choice = decision.options.find((c) => c.kind === 'ability' && c.ability === 'brain')!;
          used = true;
        } else if (
          decision.kind === 'choice' &&
          decision.options.some((c) => c.kind === 'select' && c.value === 'school')
        )
          choice = { kind: 'select', value: 'school' };
        else
          choice =
            decision.options.find((c) => c.kind === 'pass' || c.kind === 'continue') ??
            decision.options[0]!;
        assert.notEqual(
          port.submit({
            id: String(i),
            expectedRevision: view.revision,
            decisionId: decision.id,
            choice,
          }).status,
          'rejected',
        );
      }
      const input = solverInputs(game).solver4;
      assert.equal(input.current.boards.school, 1);
      const runner = new ReviewSolver4();
      let view = runner.update(input);
      if (module === 'BTX') {
        // This four-character native prefix is expensive. A bounded adapter check
        // must not pretend that pending continuations have already been ruled out.
        view = runner.refine(1);
        assert.equal(view.status, 'partial');
        assert.equal(view.candidates['identity:a']!['主谋'], 'possible');
        assert.equal(view.candidates['rule:X']!['流言四起'], 'possible');
        assert(
          compactRecordRelations(view.recordRelations!, view.candidates).some((r) =>
            relationSentence(r, input.current.characters).includes('主谋'),
          ),
        );
        return;
      }
      for (let i = 0; i < 5 && view.status === 'partial'; i++) view = runner.refine(10000);
      assert.equal(view.status, 'ready');
      assert(
        view.relation!.clauses.length > 0,
        'native history also retains immediate public source inference',
      );
      const result = compactRecordRelations(view.recordRelations!, view.candidates);
      assert.equal(result.length, 1);
      assert.equal(
        relationSentence(result[0]!, input.current.characters),
        '至少一项成立：采用规则 X「流言四起」；或男学生的配置身份是「主谋」。',
      );
      assert.equal(view.candidates['identity:a']!['主谋'], 'possible');
      assert.equal(view.candidates['rule:X']!['流言四起'], 'possible');
      // Widening one unfinished continuation must retract the joint assertion.
      const baseline = new Solver4(compileOfficial(module), input.opening, 'protagonists', {
        nativeWorkLimit: 0,
      });
      const setup = baseline
        .inferenceRules()
        .map((i) => i.rule)
        .find((r) => r.kind === 'setup')!;
      assert.equal(setup.kind, 'setup');
      if (setup.kind !== 'setup') return;
      const widened = structuredClone(view.relation!);
      const branch = widened.branches.find((b) => !b.x.includes('流言四起'))!;
      const initial = setup.branches.find((b) => b.id === branch.id)!;
      branch.factors.find((f) => f.name === 'native-history')!.program = {
        kind: 'alternatives',
        keys: Object.keys(initial.domains),
        branches: [{ domains: initial.domains, programs: [] }],
      };
      assert.deepEqual(
        nativeRecordRelations(widened, setup, view.candidates, input.current.observations),
        [],
      );
      assert.deepEqual(nativeRecordRelations(view.relation!, setup, view.candidates, []), []);
    } finally {
      game.host.close();
    }
  });
