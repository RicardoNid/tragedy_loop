import assert from 'node:assert/strict';
import test from 'node:test';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import type { PlayerView } from '../../packages/contracts/src/game.js';
import {
  publicCondition,
  publicValue,
  type PublicContext,
} from '../../packages/engine/src/runtime/knowledge-conditions.js';
import { PublicRegionIndex } from '../../packages/engine/src/runtime/knowledge-region.js';
import {
  zeroCounters,
  type Condition,
  type Value,
} from '../../packages/engine/src/runtime/model.js';

const pack = compileOfficial('BTX');
const ability = pack.identities['杀人狂']!.abilities[0]!;
const effect = ability.steps[0]!.effects[0]!;
assert.ok(effect.op === 'each');
const where = effect.selector.where!;
const count: Value = { count: { kind: 'alive', where } };
const areas = ['school', 'shrine', 'hospital', 'city'] as const;
function context(placement = 0, status = 0): PublicContext {
  const characters: PlayerView['characters'] = ['男学生', '女学生', '巫女', '大小姐'].map(
    (character, i) => ({
      id: String(i),
      character,
      area: areas[(placement >> (i * 2)) & 3]!,
      status:
        status === 1 && i === 0
          ? 'dead'
          : status === 2 && i === 0
            ? 'absent'
            : status === 3 && i % 2 === 0
              ? 'dead'
              : 'alive',
      counters: zeroCounters(),
    }),
  );
  return {
    pack,
    clock: { loop: 1, day: 1, phase: 'day-end' },
    days: 3,
    loops: 2,
    boards: { school: 0, shrine: 0, hospital: 0, city: 0 },
    characters: new Map(characters.map((c) => [c.id, c])),
    owner: '0',
  };
}

test('region selection matches native count, target order and ability conditions across 4096 contexts', () => {
  for (let placement = 0; placement < 256; placement++)
    for (let status = 0; status < 4; status++) {
      const base = context(placement, status);
      const regionIndex = new PublicRegionIndex(base.characters);
      for (const owner of base.characters.keys()) {
        const slow = { ...base, owner },
          fast = { ...slow, regionIndex };
        assert.equal(publicValue(count, fast), publicValue(count, slow));
        assert.equal(
          publicCondition(ability.condition, fast),
          publicCondition(ability.condition, slow),
        );
        const selected = [...base.characters.values()].filter(
          (c) =>
            c.status === 'alive' &&
            publicCondition(where, { ...slow, bindings: { it: c.id } }) === true,
        );
        assert.deepEqual(
          regionIndex.select(where, fast)?.map((c) => c.id),
          selected.map((c) => c.id),
        );
      }
    }
});

test('regional counts still execute changed native thresholds rather than a killer-name shortcut', () => {
  const base = context(),
    fast = { ...base, regionIndex: new PublicRegionIndex(base.characters) };
  for (const cmp of ['eq', 'ne', 'ge', 'gt', 'le', 'lt'] as const)
    for (let n = 0; n < 6; n++) {
      const condition: Condition = { cmp, left: count, right: n };
      assert.equal(publicCondition(condition, fast), publicCondition(condition, base));
    }
  const reversed: Condition = {
    all: [
      { cmp: 'ne', left: { ref: '$self' }, right: { ref: '$it' } },
      {
        cmp: 'eq',
        left: { field: 'area', target: '$self' },
        right: { field: 'area', target: '$it' },
      },
    ],
  };
  assert.equal(publicValue({ count: { kind: 'alive', where: reversed } }, fast), 3);
});

test('extra predicates, unknown identities, virtual areas and static snapshots retain the native path', () => {
  const base = context(),
    regionIndex = new PublicRegionIndex(base.characters);
  const predicates: Condition[] = [
    { all: [where, { cmp: 'ge', left: { counter: 'paranoia', target: '$it' }, right: 1 }] },
    { all: [where, { cmp: 'eq', left: { field: 'identity', target: '$it' }, right: '平民' }] },
    { any: [where, true] },
    { not: where },
    false,
    true,
  ];
  for (const predicate of predicates) {
    const fast = { ...base, regionIndex };
    assert.equal(regionIndex.select(predicate, fast), undefined);
    const value: Value = { count: { kind: 'alive', where: predicate } };
    assert.equal(publicValue(value, fast), publicValue(value, base));
  }
  for (const extra of [
    { virtualArea: true },
    { staticOnly: true },
    { owner: undefined },
  ]) {
    const slow = { ...base, ...extra },
      fast = { ...slow, regionIndex };
    assert.equal(regionIndex.select(where, fast), undefined);
    assert.equal(publicValue(count, fast), publicValue(count, slow));
  }
});

test('new settlement boards get fresh regional membership after movement and death', () => {
  const first = context(),
    oldIndex = new PublicRegionIndex(first.characters);
  assert.equal(publicValue(count, { ...first, regionIndex: oldIndex }), 3);
  const next = {
    ...first,
    characters: new Map([...first.characters].map(([id, c]) => [id, structuredClone(c)])),
  };
  next.characters.get('1')!.area = 'shrine';
  next.characters.get('2')!.status = 'dead';
  assert.equal(oldIndex.select(where, next), undefined);
  const fresh = new PublicRegionIndex(next.characters);
  assert.equal(publicValue(count, { ...next, regionIndex: fresh }), 1);
  assert.equal(publicValue(count, { ...first, regionIndex: oldIndex }), 3);
});
