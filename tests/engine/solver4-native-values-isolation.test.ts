import assert from 'node:assert/strict';
import test from 'node:test';
import { ConstraintStore } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import {
  assignDerivedValue,
  copyStateValue,
  counterAmountValue,
  derivedStateValue,
  filterStateKeys,
  projectRelatedState,
  projectStateValue,
  readStateValue,
  sameStateStorage,
  someStateChecks,
} from '../../packages/engine/src/runtime/state-copy.js';
import { NativeDemand, NativeValues, NativeWorkLimit } from '../../packages/engine/src/solver4/native-values.js';

function store(...amounts: number[]) {
  return new ConstraintStore(new Map([['amount', new Set(amounts.map(String))]]));
}

function fixture(amount: number, offset: number) {
  const values = new NativeValues();
  const state = values.object({ amount: values.variable('amount', Number) as number, offset });
  const initial = store(amount);
  return {
    values, state, initial,
    run<T>(current: ConstraintStore, evaluate: () => T, budget = 1000) {
      return values.run(current, { remaining: budget }, evaluate);
    },
  };
}

test('native projections use their own instance and the current nested store', () => {
  const a = fixture(1, 10), b = fixture(7, 100);
  const project = (f: typeof a) => projectStateValue(f.state, 'total', s => s.amount + s.offset);
  a.run(a.initial, () => {
    assert.equal(project(a), 11);
    b.run(b.initial, () => {
      assert.equal(project(b), 107);
      assert.equal(project(a), 11);
      a.run(store(3), () => assert.equal(project(a), 13));
      assert.equal(project(b), 107);
    });
    assert.equal(project(a), 11);
  });
  a.run(store(5), () => assert.equal(project(a), 15));
  b.run(store(9), () => assert.equal(project(b), 109));

  // Related projections must use the supplied state, independent of which
  // adapted object supplied the adapter.
  const other = a.values.object({ amount: a.values.variable('amount', Number) as number, offset: 20 });
  a.run(store(2), () => {
    assert.equal(projectRelatedState(a.state, other, 'related-total', s => s.amount + s.offset), 22);
    assert.equal(projectRelatedState(other, a.state, 'related-total', s => s.amount + s.offset), 12);
  });
});

test('native deferred values retain snapshots and resolve in their owning instance current store', () => {
  const a = fixture(1, 10), b = fixture(7, 100);
  const deferred = (f: typeof a) => derivedStateValue(f.state, f.state, s => s.amount + s.offset, 'total');
  const left = deferred(a), right = deferred(b), leftCopy = copyStateValue(left);
  a.state.offset = 30;
  b.state.offset = 300;
  const laterLeft = deferred(a), laterRight = deferred(b);
  a.run(a.initial, () => b.run(b.initial, () => {
    assert.equal(readStateValue(left), 11);
    assert.equal(readStateValue(leftCopy), 11);
    assert.equal(readStateValue(right), 107);
    assert.equal(readStateValue(laterLeft), 31);
    assert.equal(readStateValue(laterRight), 307);
  }));
  a.run(store(2), () => {
    assert.equal(readStateValue(left), 12);
    assert.equal(readStateValue(laterLeft), 32);
  });
  b.run(store(8), () => assert.equal(readStateValue(right), 108));
});

test('native disjunction checks retain independent formulas across instances and stores', () => {
  const a = fixture(1, 0), b = fixture(7, 0);
  const some = (f: typeof a) => someStateChecks(f.state, [
    { key: 'large', evaluate: s => s.amount > 10 },
    { key: 'one', evaluate: s => s.amount === 1 },
  ]);
  a.run(a.initial, () => b.run(b.initial, () => {
    assert.equal(some(a), true);
    assert.equal(some(b), false);
    a.run(store(8), () => assert.equal(some(a), false));
    assert.equal(some(a), true);
    assert.equal(someStateChecks(a.state, []), false);
  }));
  b.run(store(11), () => assert.equal(some(b), true));
  b.run(b.initial, () => assert.equal(some(b), false));
});

test('native counter calculations invoke each supplied callback once without retaining another context', () => {
  const a = fixture(1, 10), b = fixture(7, 100);
  let calls = 0;
  const counter = (f: typeof a, delta: number) => counterAmountValue(f.state, {
    target: 'character', counter: 'paranoia', before: 0, unitParameter: false,
    independent: true, state: f.state,
  }, () => {
    calls++;
    return projectStateValue(f.state, 'counter-base', s => s.amount + s.offset) + delta;
  });
  a.run(a.initial, () => b.run(b.initial, () => {
    assert.equal(counter(a, -11), 0);
    assert.equal(counter(b, 2), 109);
    a.run(store(3), () => assert.equal(counter(a, 1), 14));
    assert.equal(counter(a, -12), -1);
  }));
  assert.equal(calls, 4);
});

for (const interruption of ['demand', 'budget'] as const)
  test(`native adapter reads restore outer store after ${interruption}`, () => {
    const a = fixture(1, 10), b = fixture(7, 100);
    const projected = (f: typeof a) => projectStateValue(f.state, 'interrupted-total', s => s.amount + s.offset);
    a.run(a.initial, () => {
      b.run(b.initial, () => {
        assert.throws(() => a.run(store(2, 3), () => projected(a), interruption === 'budget' ? 0 : 1000),
          interruption === 'budget' ? NativeWorkLimit : NativeDemand);
        assert.equal(projected(b), 107);
        assert.equal(projected(a), 11);
      });
      assert.equal(projected(a), 11);
    });
    a.run(store(4), () => assert.equal(projected(a), 14));
  });

test('native copies isolate repeated source subtrees, frozen inputs and symbolic branch snapshots', () => {
  const values = new NativeValues(), shared = { n: 1 };
  const frozen = Object.freeze({ child: Object.freeze({ n: 2 }) });
  const input = values.object({ amount: values.variable('amount', Number) as number,
    left: shared, right: shared, frozen: frozen as { child: { n: number } } });
  const first = copyStateValue(input), second = copyStateValue(input);
  shared.n = 30;
  first.left.n = 10;
  first.frozen.child.n = 20;
  assert.equal(first.right.n, 1);
  assert.equal(input.left.n, 1);
  assert.equal(second.left.n, 1);
  assert.equal(input.frozen.child.n, 2);
  assert.equal(second.frozen.child.n, 2);
  assert.equal(frozen.child.n, 2);

  input.left.n = 3;
  const later = copyStateValue(input);
  assert.equal(later.left.n, 3);
  assert.equal(first.left.n, 10);
  assert.equal(second.left.n, 1);
  values.run(store(4), { remaining: 1000 }, () => {
    assert.equal(projectStateValue(first, 'branch-total', s => s.amount + s.left.n), 14);
    assert.equal(projectStateValue(second, 'branch-total', s => s.amount + s.left.n), 5);
    assert.equal(projectStateValue(later, 'branch-total', s => s.amount + s.left.n), 7);
  });
  values.run(store(8), { remaining: 1000 }, () => {
    assert.equal(projectStateValue(first, 'branch-total', s => s.amount + s.left.n), 18);
    assert.equal(projectStateValue(second, 'branch-total', s => s.amount + s.left.n), 9);
  });
});

test('native object operations keep separate storage across copies and interpreters', () => {
  const a = fixture(2, 10), b = fixture(7, 100);
  const first = copyStateValue(a.state), second = copyStateValue(a.state);
  const firstRecord = first as unknown as Record<string, unknown>;
  const payload = { nested: { count: 3 } };
  firstRecord.extra = payload;
  payload.nested.count = 99;
  delete firstRecord.offset;
  assert.deepEqual(Object.keys(first), ['amount', 'extra']);
  assert.equal('offset' in first, false);
  assert.equal('offset' in second, true);
  assert.equal('extra' in b.state, false);
  assert.deepEqual(Object.getOwnPropertyDescriptor(first, 'amount'), {
    value: undefined, writable: true, enumerable: true, configurable: true,
  });
  assert.equal(Reflect.set(first, Symbol('unsupported'), 1), false);
  assert.equal((firstRecord.extra as typeof payload).nested.count, 3);
  a.run(a.initial, () => b.run(b.initial, () => {
    assert.equal(first.amount, 2);
    assert.equal(second.amount, 2);
    assert.equal(b.state.amount, 7);
    a.run(store(5), () => {
      assert.equal(first.amount, 5);
      assert.equal(b.state.amount, 7);
    });
    assert.equal(first.amount, 2);
  }));
  assert.equal(second.offset, 10);
  assert.equal(b.state.offset, 100);
});

test('native derived and filtered copies keep the receiver storage and interpreter', () => {
  const a = fixture(2, 10), b = fixture(7, 100);
  const first = copyStateValue(a.state), sibling = copyStateValue(a.state);
  assignDerivedValue(first, first, 'offset', s => s.amount + s.offset, 'offset-total');
  assignDerivedValue(b.state, b.state, 'offset', s => s.amount + s.offset, 'offset-total');
  const snapshot = copyStateValue(first);
  const filtered = filterStateKeys(first, key => key === 'offset');
  assert.deepEqual(Object.keys(filtered), ['offset']);
  assert.equal(sameStateStorage(first, snapshot), true);
  assert.equal(sameStateStorage(first, sibling), false);
  first.offset = 90;
  assert.equal(sameStateStorage(first, snapshot), false);
  a.run(a.initial, () => b.run(b.initial, () => {
    assert.equal(snapshot.offset, 12);
    assert.equal(filtered.offset, 12);
    assert.equal(sibling.offset, 10);
    assert.equal(b.state.offset, 107);
    a.run(store(5), () => {
      assert.equal(filtered.offset, 15);
      assert.equal(b.state.offset, 107);
    });
    assert.equal(snapshot.offset, 12);
  }));
  filtered.offset = 80;
  a.run(a.initial, () => assert.equal(snapshot.offset, 12));
  assert.equal(first.offset, 90);
  assert.equal(sibling.offset, 10);
});
