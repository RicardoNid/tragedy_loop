import { lifecycle } from './shared-lifecycle.js';
import { initialRoleViolation, requiredAttribute, culpritRequirement } from './setup-rules.js';
import { officialModules, supportsAnniversary, type Actor, type Board, type CardKind, type GameSetup } from '../../../contracts/src/game.js';
import { setupSchema } from '../../../contracts/src/validation.js';
import {
  BOARDS,
  clone,
  zeroCounters,
  type Card,
  type CharacterState,
  type Diagnostic,
  type EngineState,
  type RulePack,
} from './model.js';

export function hasUnsupportedDiagnostic(diagnostics: Diagnostic[]) {
  return diagnostics.some((d) => d.code.startsWith('unsupported'));
}

export function validateSetup(pack: RulePack, setup: GameSetup): Diagnostic[] {
  const parsed = setupSchema.safeParse(setup);
  if (!parsed.success)
    return parsed.error.issues.map((issue) => ({
      code: 'invalid-setup',
      path: issue.path.join('.'),
      message: issue.message,
    }));
  const errors: Diagnostic[] = [];
  const fail = (code: string, path: string, message: string) =>
    errors.push({ code, path, message });
  if (setup.module !== pack.module || setup.anniversary !== pack.anniversary)
    fail('profile-mismatch', 'module', 'Setup and compiled rule profile differ.');
  if (!officialModules.includes(pack.module))
    fail(
      'unsupported-module-semantics',
      'module',
      'This module is inventoried but not yet executable.',
    );
  if (pack.anniversary && !supportsAnniversary(pack.module))
    fail(
      'invalid-overlay',
      'anniversary',
      'The anniversary overlay applies only to pre-anniversary modules.',
    );
  if (
    !Number.isSafeInteger(setup.days) ||
    setup.days < 1 ||
    !Number.isSafeInteger(setup.loops) ||
    setup.loops < 1
  )
    fail('invalid-duration', 'days', 'Days and loops must be positive integers.');
  if (!['p0', 'p1', 'p2'].includes(setup.captain))
    fail('invalid-captain', 'captain', 'Exactly three protagonist seats are supported.');
  if (!['allowed', 'between-loops'].includes(setup.discussion))
    fail('invalid-policy', 'discussion', 'Unknown discussion policy.');
  const xCount = pack.setupRules.xSlots;
  if (setup.x.length !== xCount || new Set(setup.x).size !== setup.x.length)
    fail('invalid-x-slots', 'x', `Exactly ${xCount} distinct X rules are required.`);
  const pool: Record<string, number> = {};
  const pairs: string[] = [],
    assignedPairs: string[] = [];
  for (const [name, type] of [[setup.y, 'Y'], ...setup.x.map((x) => [x, 'X'])]) {
    const plot = name ? pack.plots[name] : undefined;
    if (!plot || plot.type !== type) {
      fail('invalid-rule', 'rules', `Unknown ${type} rule: ${name}`);
      continue;
    }
    if (!plot.supported) fail('unsupported-rule', 'rules', `Pending translation: ${name}`);
    for (const [identity, n] of Object.entries(plot.identities))
      pool[identity] = (pool[identity] ?? 0) + n;
    if (plot.pair) pairs.push(plot.pair.join('/'));
  }
  for (const id of Object.keys(pool))
    pool[id] = Math.min(pool[id]!, pack.identities[id]?.max ?? Infinity);
  const inherentPool = { ...pool };
  const selected = new Set([setup.y, ...setup.x]);
  for (const extra of pack.setupRules.extraIdentity ?? [])
    if (selected.has(extra.plot) && !setup.characters.some((c) => c.identity === extra.unlessIdentity)) {
    if (!setup.secretAddition || pool[setup.secretAddition])
      fail(
        'invalid-secret-addition',
        'secretAddition',
        'Choose an absent killer, brain or causal fragment identity.',
      );
    else if (!extra.choices.includes(setup.secretAddition))
      fail('invalid-secret-addition', 'secretAddition', 'Identity is not in the native additional allocation choices.');
    else pool[setup.secretAddition] = 1;
  }
  if (
    pack.module === 'LL' &&
    (!setup.privateRoles ||
      Object.values(setup.privateRoles).sort().join('') !== 'ABC' ||
      !['p0', 'p1', 'p2'].every((p) => p in setup.privateRoles!))
  )
    fail(
      'missing-private-shuffle',
      'privateRoles',
      'The trusted host must supply a recorded permutation of A, B and C.',
    );
  const ids = new Set<string>(),
    names = new Set<string>(),
    actual: Record<string, number> = {};
  for (const c of setup.characters) {
    const path = `characters.${c.id}`;
    if (
      !/^[a-zA-Z0-9_-]+$/.test(c.id) ||
      BOARDS.includes(c.id as Board) ||
      ids.has(c.id) ||
      ['__proto__', 'constructor', 'prototype'].includes(c.id)
    )
      fail(
        'invalid-id',
        path,
        'Character IDs must be unique safe identifiers distinct from boards.',
      );
    ids.add(c.id);
    if (names.has(c.character))
      fail('duplicate-character', path, 'Each character card occurs once.');
    names.add(c.character);
    const def = pack.characters[c.character],
      identity = pack.identities[c.identity];
    if (!def?.supported)
      fail('unsupported-character', path, `Untranslated or unknown character: ${c.character}`);
    if (!identity?.supported)
      fail('unsupported-identity', path, `Untranslated or unknown identity: ${c.identity}`);
    if (c.reverseIdentity && !pack.identities[c.reverseIdentity]?.supported)
      fail(
        'unsupported-identity',
        path,
        `Untranslated or unknown reverse identity: ${c.reverseIdentity}`,
      );
    const construction = def?.construction;
    if (construction?.replacementOnly)
      fail('invalid-setup-card', path, 'Replacement card cannot be assigned at setup.');
    if (construction?.initialArea === 'any-board' && c.initialArea && !BOARDS.includes(c.initialArea as Board))
      fail('invalid-initial-area', path, 'Henchman can only start on a board.');
    if (
      def &&
      construction?.initialArea !== 'any-board' &&
      (def.initial.length > 1
        ? !c.initialArea
        : c.initialArea && !def.initial.includes(c.initialArea))
    )
      fail('invalid-initial-area', path, 'Initial area must match the character definition.');
    if (c.initialArea && construction?.initialArea !== 'any-board' && !def?.initial.includes(c.initialArea))
      fail('invalid-initial-area', path, 'Invalid initial area.');
    const arrival = construction?.arrival;
    if (arrival) {
      const value = c[arrival.parameter];
      if (!Number.isInteger(value) || value! < 1 || value! > setup[arrival.maximum])
        fail(arrival.parameter === 'enterDay' ? 'missing-enter-day' : 'missing-enter-loop', path,
          'Arrival parameter must be within the native configuration range.');
    }
    const parameter = construction?.parameter;
    if (parameter) {
      const value = c[parameter.key];
      if (!Number.isSafeInteger(value) || value! < parameter.minimum ||
        (parameter.maximum !== undefined && value! > parameter.maximum))
        fail('missing-x', path, 'Numeric parameter must be within the native configuration range.');
    }
    if (def?.abilityArea && !BOARDS.includes(c[def.abilityArea.publicMarker]!))
      fail('missing-territory', path, 'Boss requires a territory.');
    const violation = initialRoleViolation(pack, setup.y, c.character, c.identity, c.reverseIdentity);
    if (violation) fail(violation, path, {
      'ai-civilian': 'AI cannot be a civilian.',
      'sister-ignore': 'Little sister cannot have a goodwill-refusing initial identity.',
      'required-attribute': 'Key person must have the girl attribute.',
    }[violation]);
    if (construction?.allocation === 'outside-selected-pool') {
      if (
        inherentPool[c.identity] ||
        construction.forbiddenIdentities?.includes(c.identity) ||
        (construction.singleFaceOnly && c.reverseIdentity) ||
        pairs.some((p) => p.split('/').includes(c.identity))
      )
        fail(
          'outsider-pool',
          path,
          'Outsider must use a fixed module identity absent from both sides of selected rules.',
        );
    } else if (construction?.allocation === 'copy-other') {
      const copied = setup.characters.find((t) => t.id === c.copiedFrom && t.id !== c.id);
      if (!copied || copied.identity !== c.identity || copied.reverseIdentity !== c.reverseIdentity)
        fail(
          'copycat-identity',
          path,
          'Copycat must copy another complete configured identity pair.',
        );
    } else if (c.reverseIdentity) assignedPairs.push(`${c.identity}/${c.reverseIdentity}`);
    else actual[c.identity] = (actual[c.identity] ?? 0) + 1;
    if (
      culpritRequirement(pack,c.identity,c.reverseIdentity) === 'required' &&
      !setup.incidents.some((i) => i.culprit === c.id)
    )
      fail('required-culprit', path, 'Identity must be a scheduled culprit.');
    if (
      culpritRequirement(pack,c.identity,c.reverseIdentity) === 'forbidden' &&
      setup.incidents.some((i) => i.culprit === c.id)
    )
      fail('forbidden-culprit', path, 'Detective cannot be a culprit.');

  }
  if (JSON.stringify(pairs.sort()) !== JSON.stringify(assignedPairs.sort()))
    fail(
      'identity-pairs',
      'characters',
      'Paired identities must be allocated whole, with exact front/reverse pairing.',
    );
  for (const identity of new Set([...Object.keys(pool), ...Object.keys(actual)])) {
    if (identity === pack.setupRules.civilian) continue;
    const n = actual[identity] ?? 0,
      required = pool[identity] ?? 0;
    if (identity === pack.setupRules.optionalQuota && n <= required) continue;
    if (n !== required)
      fail('identity-pool', 'characters', `Expected ${required} ${identity}, got ${n}.`);
  }
  const days = new Set<number>();
  const culpritIncidents = new Map<string, string[]>();
  for (const i of setup.incidents) {
    if (!Number.isInteger(i.day) || i.day < 1 || i.day > setup.days || days.has(i.day))
      fail('invalid-incident-day', 'incidents', 'At most one incident per valid day.');
    days.add(i.day);
    if (ids.has(i.culprit))
      culpritIncidents.set(i.culprit, [...(culpritIncidents.get(i.culprit) ?? []), i.name]);
    if (
      pack.incidents[i.name]?.crowdThreshold !== undefined
        ? !BOARDS.includes(i.culprit as Board)
        : !ids.has(i.culprit)
    )
      fail(
        'invalid-culprit',
        'incidents',
        'Culprit must match the incident type (character or crowd board).',
      );
    if (!pack.incidents[i.name]?.supported)
      fail('unsupported-incident', 'incidents', `Pending incident: ${i.name}`);
    if (i.publicName && i.publicName !== i.name && i.name !== lifecycle.incident.disguised)
      fail(
        'invalid-public-name',
        'incidents',
        'Only a forged incident can use a different public name.',
      );
  }
  for (const [culprit, names] of culpritIncidents)
    if (names.length > 1 && names.some((name) => name !== lifecycle.incident.repeatCulprit))
      fail(
        'repeated-culprit',
        `incidents.${culprit}`,
        'Only actual serial murders can share a character culprit.',
      );
  for (const c of setup.characters) {
    const replacement = pack.characters[c.character]?.construction?.replacement;
    if (replacement && ids.has(c.id + replacement.idSuffix))
      fail('reserved-id', `characters.${c.id}`, 'Replacement character ID is reserved.');
  }
  for (const required of pack.setupRules.requirements ?? []) {
    if (!selected.has(required.plot)) continue;
    if (required.incident && !setup.incidents.some(i => i.name === required.incident))
      fail('required-incident', 'incidents', 'This plot requires incident: ' + required.incident);
    if ((required.character && !setup.characters.some(c => c.character === required.character)) ||
      (required.alternateY && (!setup.alternateY || pack.plots[setup.alternateY]?.type !== 'Y' || setup.alternateY === setup.y)))
      fail('missing-alternate-y', 'alternateY', 'Native plot requirements for character/alternate Y were not met.');
  }
  for (const c of setup.characters) {
    const attr = requiredAttribute(pack,setup.y,setup.x,c.character,c.identity);
    if (attr && !pack.characters[c.character]?.attributes.includes(attr))
      fail('required-attribute', `characters.${c.id}`, `${c.identity} requires the ${attr} attribute.`);
  }
  for (const rule of pack.setupRules.oppositeAttributes ?? []) if (selected.has(rule.plot)) {
    const keys = setup.characters.filter(
      (c) => c.identity === rule.identities[0] && !rule.except.includes(c.character),
    );
    const vampires = setup.characters.filter(
      (c) => c.identity === rule.identities[1] && !rule.except.includes(c.character),
    );
    for (const a of keys)
      for (const b of vampires) {
        const tags = (name: string, group: string[]) => group.some(t => pack.characters[name]?.attributes.includes(t));
        if (!((tags(a.character, rule.groups[0]) && tags(b.character, rule.groups[1])) ||
          (tags(a.character, rule.groups[1]) && tags(b.character, rule.groups[0]))))
          fail(
            'opposite-sex-required',
            'characters',
            'Vampire and key person must have opposite sex attributes.',
          );
      }
  }
  if (pack.anniversary) {
    const conversion = pack.setupRules.anniversaryConversion;
    const fragment = setup.characters.find((c) => c.id === setup.anniversaryFragment);
    if (!conversion || ((setup.anniversaryFragment !== undefined || setup.characters.some(c => c.identity === conversion.from)) &&
        fragment?.identity !== conversion.from))
      fail(
        'missing-anniversary-fragment',
        'anniversaryFragment',
        'Anniversary overlay requires one civilian after ordinary allocation.',
      );
  } else if (setup.anniversaryFragment)
    fail('unexpected-fragment', 'anniversaryFragment', 'No anniversary overlay is active.');
  return errors;
}
export function createCards(): Card[] {
  const cards: Card[] = [];
  const protagonist: CardKind[] = [
    'horizontal',
    'vertical',
    'block-movement',
    'goodwill+1',
    'goodwill+2',
    'paranoia+1',
    'paranoia-1',
    'block-intrigue',
  ];
  const mastermind: CardKind[] = [
    'horizontal',
    'vertical',
    'diagonal',
    'block-goodwill',
    'paranoia+1',
    'paranoia+1',
    'paranoia-1',
    'block-paranoia',
    'intrigue+1',
    'intrigue+2',
  ];
  for (const owner of ['mastermind', 'p0', 'p1', 'p2'] as Actor[])
    (owner === 'mastermind' ? mastermind : protagonist).forEach((kind, i) =>
      cards.push({
        id: `${owner}-${i}`,
        owner,
        kind,
        once: owner === 'mastermind'
          ? kind === 'diagonal' || kind === 'intrigue+2'
          : kind === 'goodwill+2' || kind === 'block-movement' || kind === 'paranoia-1',
        status: 'hand',
      }),
    );
  return cards;
}
export function initialState(pack: RulePack, setup: GameSetup): EngineState {
  const characters: Record<string, CharacterState> = {};
  for (const c of setup.characters) {
    const def = pack.characters[c.character]!;
    const initialArea = c.initialArea ?? def.initial[0] ?? 'hospital';
    const initialIdentity = setup.anniversaryFragment === c.id ? pack.setupRules.anniversaryConversion!.to : c.identity;
    characters[c.id] = {
      id: c.id,
      character: c.character,
      initialIdentity,
      identity: def.fixedIdentity ?? initialIdentity,
      initialArea,
      area: initialArea,
      status: c.enterDay || (c.enterLoop ?? 1) > 1 ? 'absent' : 'alive',
      counters: zeroCounters(),
      flags: {},
      forbidden: [...def.forbidden],
      attributes: [...def.attributes],
      paranoiaLimit: c.x ?? def.paranoia,
      revealed: false,
    };
  }
  for (const original of setup.characters) {
    const replacement = pack.characters[original.character]?.construction?.replacement;
    if (!replacement) continue;
    const id = original.id + replacement.idSuffix;
    if (characters[id]) throw new Error('Reserved replacement character identifier.');
    const def = pack.characters[replacement.character]!;
    const allocated = characters[original.id]!.initialIdentity;
    characters[id] = {
      id,
      character: replacement.character,
      initialIdentity: allocated,
      identity: allocated,
      initialArea: replacement.area,
      area: replacement.area,
      status: 'absent',
      counters: zeroCounters(),
      flags: {},
      forbidden: [],
      attributes: [...def.attributes],
      paranoiaLimit: replacement.paranoiaLimit,
      revealed: false,
    };
  }
  return {
    schema: 1,
    ruleDigest: pack.digest,
    publicTerritory: setup.characters.find(
      (c) => pack.characters[c.character]?.abilityArea?.publicMarker === 'territory',
    )?.territory,
    setup: clone(setup),
    revision: 0,
    loop: 1,
    day: 1,
    phase: 'discussion',
    phaseEntered: false,
    captain: setup.captain,
    characters,
    boards: { hospital: 0, shrine: 0, city: 0, school: 0 },
    ex: 0,
    cards: createCards(),
    placements: [],
    failed: false,
    protagonistDead: false,
    endRequested: false,
    protected: false,
    flags: {},
    uses: {},
    previousLoop: null,
    incidents: [],
    revealedIdentities: [],
    appeared: [],
    frames: [],
    batch: null,
    pending: null,
    refusal: null,
    observations: { public: [], protagonists: [], mastermind: [] },
    audit: [],
    choices: [],
    receipts: {},
    serial: 0,
    ll:
      pack.module === 'LL'
        ? {
            roles: clone(setup.privateRoles!),
            communicated: [],
            died: [],
            finalTraitorsDisabled: false,
          }
        : undefined,
  };
}
