import assert from 'node:assert/strict';
import test from 'node:test';
import { ConclusionStore } from '../../packages/engine/src/solver4/proof-store.js';
import type { Solver4Dependency } from '../../packages/contracts/src/solver4.js';

// Independent least-fixed-point oracle: a cycle is true only if reachable from
// a satisfied proof. It does not use the production reverse index or caches.
test('proof activation and evidence revisions match grounded AND/OR semantics', () => {
  let activations = 0, retractions = 0, validSupports = 0;
  for (let seed = 1; seed <= 20; seed++) {
    let random = seed;
    const draw = (n: number) => {
      random ^= random << 13; random ^= random >>> 17; random ^= random << 5;
      return (random >>> 0) % n;
    };
    const graph = new ConclusionStore();
    const ids = Array.from({ length: 10 }, (_, i) => graph.define({
      kind: 'candidate', key: 'identity:' + i, value: 'role', judgment: 'excluded',
    }));
    const external = new Map<string, string>();
    let previous = new Set<string>();
    const address = (d: Solver4Dependency) => JSON.stringify([d.kind, d.id]);
    const check = (step: number) => {
      const view = graph.snapshot(), active = new Set<string>();
      const holds = (d: Solver4Dependency) => d.kind === 'conclusion'
        ? active.has(d.id) : d.version !== undefined && external.get(address(d)) === d.version;
      let changed = true;
      while (changed) {
        changed = false;
        for (const support of view.supports) if (!active.has(support.conclusion) && support.dependencies.every(holds)) {
          active.add(support.conclusion); changed = true;
        }
      }
      for (const node of view.conclusions)
        assert.equal(node.active, active.has(node.id), `seed ${seed} step ${step} ${node.id}`);
      for (const support of view.supports)
        assert.equal(support.valid, support.dependencies.every(holds), `seed ${seed} step ${step} ${support.id}`);
      activations += [...active].filter(id => !previous.has(id)).length;
      retractions += [...previous].filter(id => !active.has(id)).length;
      validSupports += view.supports.filter(support => support.valid).length;
      previous = active;
    };
    for (let step = 0; step < 100; step++) {
      if (step % 3 === 0) {
        const changes: Solver4Dependency[] = Array.from({ length: 1 + draw(3) }, () => ({
          kind: draw(2) ? 'record' : 'coverage', id: 'e' + draw(5), version: [undefined, '1', '2'][draw(3)],
        }));
        for (const d of changes) {
          if (d.version === undefined) external.delete(address(d)); else external.set(address(d), d.version);
        }
        graph.setMany(changes);
      } else {
        const dependencies: Solver4Dependency[] = Array.from({ length: 1 + draw(3) }, () => draw(3) === 0
          ? { kind: 'conclusion', id: ids[draw(ids.length)]! }
          : { kind: draw(2) ? 'record' : 'coverage', id: 'e' + draw(5), version: draw(2) ? '1' : '2' });
        graph.support(ids[draw(ids.length)]!, { dependencies, rules: [], binding: {
          observer: 'protagonists', through: step, producer: 'settlement', subjects: [],
        } });
      }
      check(step);
    }
  }
  // Keep the randomized oracle from silently degenerating into all-false graphs.
  assert.ok(activations > 100, 'exercise repeated conclusion activation');
  assert.ok(retractions > 100, 'exercise repeated evidence loss');
  assert.ok(validSupports > 1000, 'exercise supported and unsupported alternatives');
});
