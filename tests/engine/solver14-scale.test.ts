import assert from 'node:assert/strict';
import test from 'node:test';
import {
  scaleRequests,
  expandSetup,
  type ScaleDependencies,
} from '../../scripts/engine/solver14-scale-campaign.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { randomSetup } from '../../scripts/engine/solver14-cases.js';
import { validateSetup } from '../../packages/engine/src/runtime/setup.js';
import {
  initialRoleViolation,
  requiredAttribute,
} from '../../packages/engine/src/runtime/setup-rules.js';
import { BOARDS } from '../../packages/engine/src/runtime/model.js';

const dependencies: ScaleDependencies = {
  randomSetup,
  validateSetup,
  initialRoleViolation,
  requiredAttribute,
  boards: BOARDS,
};

test('twelve-script plan covers all eight profiles with reproducible dimensions and distinct script seeds', () => {
  const requests = scaleRequests(12, 20261205);
  assert.deepEqual(requests, scaleRequests(12, 20261205));
  assert.equal(new Set(requests.map((r) => r.module + '/' + r.anniversary)).size, 8);
  assert.equal(new Set(requests.map((r) => r.seed)).size, 12);
  for (const r of requests) {
    assert.ok(r.targetCharacters >= 8 && r.targetCharacters <= 12);
    assert.ok(r.days >= 4 && r.days <= 6);
    assert.ok(r.loops >= 2 && r.loops <= 3);
  }
});

test('all eight profiles can reach twelve distinct legal characters without altering the base assignments', () => {
  for (const original of scaleRequests(8, 20261205)) {
    const request = { ...original, targetCharacters: 12, days: 6, loops: 3 };
    const pack = compileOfficial(request.module, request.anniversary);
    const record = expandSetup(pack, request, dependencies);
    assert.deepEqual(validateSetup(pack, record.setup), []);
    assert.equal(record.setup.characters.length, 12);
    assert.equal(new Set(record.setup.characters.map((c) => c.character)).size, 12);
    const base = randomSetup(pack, record.acceptedSeed, request.theme);
    for (const c of base.characters)
      assert.deepEqual(
        record.setup.characters.find((other) => other.id === c.id),
        c,
      );
    for (const c of record.setup.characters.filter(
      (c) => !base.characters.some((original) => original.id === c.id),
    ))
      assert.equal(c.identity, '平民');
    assert.deepEqual(
      record.setup.incidents.map((i) => `${i.name}/${i.culprit}`).sort(),
      base.incidents.map((i) => `${i.name}/${i.culprit}`).sort(),
    );
    assert.deepEqual(expandSetup(pack, request, dependencies).setup, record.setup);
  }
});

test('validator rejection is recorded and never bypassed to reach a requested size', () => {
  const request = scaleRequests(1, 7)[0]!,
    pack = compileOfficial(request.module, request.anniversary);
  const base = randomSetup(pack, request.seed, request.theme),
    rejected: unknown[] = [];
  assert.throws(
    () =>
      expandSetup(
        pack,
        request,
        {
          ...dependencies,
          randomSetup: () => base,
          validateSetup: () => [
            {
              code: 'test-module-size-limit',
              path: 'characters',
              message: 'Rejected by validator',
            },
          ],
        },
        (x) => rejected.push(x),
      ),
    /No legal expanded setup/,
  );
  assert.equal(rejected.length, 200);
});
