import { createHash } from 'node:crypto';
import type { GameSetup } from '../../../contracts/src/game.js';
import type { RulePack } from './model.js';
import { initialRoleViolation, requiredAttribute } from './setup-rules.js';
import { immutableData } from './immutable-data.js';

// Derived finite-domain data, not another rule language. RulePack remains the
// authority. Increment this when compilation/binding semantics change.
export const moduleSetupVersion = 1;
export interface ModuleSetupProfile {
  id: string;
  y: string;
  x: string[];
  counts: Record<string, number>;
  required: number;
  pairs: string[];
  secretAddition?: GameSetup['secretAddition'];
  roles: number;
}
export interface ModuleSetup {
  version: number;
  signature: string;
  module: RulePack['module'];
  anniversary: boolean;
  ys: string[];
  // Two domains: no extra civilian slot / at least one extra civilian slot.
  // Interning shares identical role lists and character layouts across plots.
  domains: string[][];
  layouts: Record<string, [number, number]>[];
  profiles: ModuleSetupProfile[];
}

export function moduleSetupSignature(pack: RulePack) {
  // Do not trust pack.digest alone: callers can edit a cloned pack without
  // updating that field. Entry order is retained because it orders proof data.
  return createHash('sha256').update(JSON.stringify({
    version: moduleSetupVersion, module: pack.module, anniversary: pack.anniversary,
    setupRules: pack.setupRules,
    plots: Object.entries(pack.plots).map(([name, p]) => [name, p.name, p.type, p.identities, p.pair]),
    identities: Object.entries(pack.identities).map(([name, r]) => [name, r.max, r.supported, r.ignore]),
    characters: Object.entries(pack.characters).map(([name, c]) => [name, c.attributes, c.forbiddenInitial]),
  })).digest('hex');
}

/** Build-time compilation; independent of roster, schedule, days and evidence. */
export function compileModuleSetup(pack: RulePack): ModuleSetup {
  const ys = Object.values(pack.plots).filter(p => p.type === 'Y');
  const xs = Object.values(pack.plots).filter(p => p.type === 'X');
  const xSets = pack.setupRules.xSlots === 1 ? xs.map(x => [x])
    : xs.flatMap((x, i) => xs.slice(i + 1).map(z => [x, z]));
  const result: ModuleSetup = { version: moduleSetupVersion, signature: moduleSetupSignature(pack),
    module: pack.module, anniversary: pack.anniversary, ys: ys.map(y => y.name),
    domains: [], layouts: [], profiles: [] };
  const domainIds = new Map<string, number>(), layoutIds = new Map<string, number>();
  const intern = <T>(value: T, values: T[], ids: Map<string, number>) => {
    const key = JSON.stringify(value), prior = ids.get(key);
    if (prior !== undefined) return prior;
    const index = values.push(value) - 1; ids.set(key, index); return index;
  };
  const allRoles = Object.keys(pack.identities).filter(id => pack.identities[id]!.supported);
  for (const y of ys) for (const xSet of xSets) {
    const x = xSet.map(p => p.name), pool: Record<string, number> = {};
    for (const p of [y, ...xSet]) for (const [name, count] of Object.entries(p.identities))
      pool[name] = Math.min((pool[name] ?? 0) + count, pack.identities[name]?.max ?? Infinity);
    const pairs = [y, ...xSet].flatMap(p => p.pair ? [p.pair.join('/')] : []);
    const inherent = { ...pool };
    for (const pair of pairs) pool[pair] = (pool[pair] ?? 0) + 1;
    const additions: GameSetup['secretAddition'][] = x.includes('捏造的秘密')
      ? [undefined, '杀手', '主谋', '因果残片'] : [undefined];
    for (const secretAddition of additions) {
      if (secretAddition && (pool[secretAddition] || !pack.identities[secretAddition])) continue;
      for (let mobs = 0; mobs <= (pool[pack.setupRules.optionalQuota] ?? 0); mobs++) {
        const counts = { ...pool, ...(secretAddition && { [secretAddition]: 1 }), [pack.setupRules.optionalQuota]: mobs };
        const layout: Record<string, [number, number]> = {};
        for (const character of Object.keys(pack.characters)) {
          layout[character] = [0, 1].map(extra => {
            const allocated = { ...counts, 平民: (counts['平民'] ?? 0) + extra };
            let roles = character === '局外人'
              ? allRoles.filter(r => r !== '平民' && r !== '因果残片' && !inherent[r] && !pairs.some(p => p.split('/').includes(r)))
              : character === '模仿犯' ? [...allRoles, ...pairs]
                : Object.entries(allocated).filter(([, n]) => n > 0).map(([r]) => r);
            if (pack.anniversary && allocated['平民'] && roles.includes('平民')) roles = [...roles, '@anniversary-fragment'];
            roles = [...new Set(roles.filter(role => {
              const identity = role === '@anniversary-fragment' ? '平民' : role.split('/')[0]!;
              const reverse = role.split('/')[1];
              const attr = requiredAttribute(pack, y.name, x, character, identity);
              return (!attr || pack.characters[character]?.attributes.includes(attr)) &&
                !initialRoleViolation(pack, y.name, character, identity, reverse);
            }))];
            return intern(roles, result.domains, domainIds);
          }) as [number, number];
        }
        result.profiles.push({ id: `${y.name}|${x.join('|')}|${mobs}|${secretAddition ?? ''}`,
          y: y.name, x, counts, required: Object.values(counts).reduce((sum, n) => sum + n, 0),
          pairs, ...(secretAddition && { secretAddition }), roles: intern(layout, result.layouts, layoutIds) });
      }
    }
  }
  return result;
}

// Custom/native callers also reuse their compilation, while mutable inputs are
// fingerprinted on every call. Bound game state never enters this cache.
const compiled = new Map<string, ModuleSetup>();
export function cachedModuleSetup(pack: RulePack) {
  const signature = moduleSetupSignature(pack);
  let result = compiled.get(signature);
  if (!result) {
    result = immutableData(compileModuleSetup(pack));
    if (compiled.size >= 32) compiled.delete(compiled.keys().next().value!);
    compiled.set(signature, result);
  }
  return result;
}
