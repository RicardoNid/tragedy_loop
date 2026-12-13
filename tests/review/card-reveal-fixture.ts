import assert from 'node:assert/strict';
import type { Actor } from '../../packages/contracts/src/game.js';
import type { Session } from '../../apps/server/src/review-game.js';

/** Continue a first-placement fixture through the real forward card settlement. */
export function revealCards(game: Session) {
  for (const actor of ['mastermind', 'p0', 'p1', 'p2'] as Actor[]) {
    const port = actor === 'mastermind' ? game.mastermind : game.protagonists[actor];
    const view = port.view(), decision = view.decision!, menu = decision.cardPlacement!;
    assert.ok(menu);
    assert.notEqual(port.submit({
      id: crypto.randomUUID(), expectedRevision: view.revision, decisionId: decision.id,
      choice: { kind: 'cards', placements: menu.cards.slice(0, menu.count).map((card, i) => ({ card, target: menu.targets[i]! })) },
    }).status, 'rejected');
  }
}
