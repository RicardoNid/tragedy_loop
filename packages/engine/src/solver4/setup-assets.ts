import assets from '../../../content/src/generated/module-setup.json' with { type: 'json' };
import type { RulePack } from '../runtime/model.js';
import { immutableData } from '../runtime/immutable-data.js';
import { cachedModuleSetup, moduleSetupSignature, moduleSetupVersion, type ModuleSetup } from '../runtime/module-setup.js';

const loaded = new Map<string, ModuleSetup>();
export function loadModuleSetup(pack: RulePack): { source: 'local' | 'custom'; template: ModuleSetup } {
  const key = `${pack.module}:${pack.anniversary}`;
  const raw = (assets as unknown as Record<string, ModuleSetup>)[key];
  if (raw?.version === moduleSetupVersion && raw.signature === moduleSetupSignature(pack)) {
    let template = loaded.get(key);
    if (!template) { template = immutableData(raw); loaded.set(key, template); }
    return { source: 'local', template };
  }
  // Tests, rule editing and replaceRules may intentionally supply a modified
  // native pack. Never apply an official template to mismatched declarations.
  return { source: 'custom', template: cachedModuleSetup(pack) };
}
