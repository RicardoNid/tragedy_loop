/** Replay every saved discrepancy and separate source semantics, window closure,
 * propagation and bounded history search. Saved private setups are witnesses
 * checked after inference, never solver inputs. */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';
import { CausalScope } from '../../packages/engine/src/runtime/knowledge-scope.js';
import { shownIdentity, type Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import type { KnowledgeView } from '../../packages/contracts/src/knowledge.js';
import type { CampaignCase } from './solver14-cases.js';
import { trueLiterals } from './solver14-worker.js';

type Candidates = Record<string, string[]>;
interface Difference { key: string; only1: string[]; only4: string[]; witnessed: string[] }
interface Checkpoint { through: number; refined: boolean; candidates: Candidates; complete: boolean }
interface Saved { request: { id: string; version: string; module: string; mode: string }; one: { checkpoints: Checkpoint[] }; four: { checkpoints: Checkpoint[] }; comparison: { discrepancies: { through: number; refined: boolean; differences: Difference[] }[] } }
const readSaved = (root: string, id: string): Saved => JSON.parse(gunzipSync(readFileSync(join(root, 'results', id + '.json.gz'))).toString());
function projection(v: KnowledgeView, pack: ReturnType<typeof compileOfficial>): Candidates {
  return { ...Object.fromEntries(Object.entries(v.identities).map(([k, a]) => ['identity:' + k, a])),
    ...Object.fromEntries(Object.entries(v.culprits).map(([k, a]) => ['culprit:' + k, a])),
    'rule:X': v.rules.filter(n => pack.plots[n]?.type === 'X'), 'rule:Y': v.rules.filter(n => pack.plots[n]?.type === 'Y') };
}
function delta(a: Candidates, b: Candidates) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(key => {
    const only1 = (a[key] ?? []).filter(v => !b[key]?.includes(v)), only4 = (b[key] ?? []).filter(v => !a[key]?.includes(v));
    return only1.length || only4.length ? [{ key, only1, only4 }] : [];
  });
}
function worker(root: string, out: string, id: string) {
  const saved = readSaved(root, id), c = JSON.parse(readFileSync(join(root, 'cases', id + '.json'), 'utf8')) as CampaignCase;
  const pack = compileOfficial(c.setup.module, c.setup.anniversary), truth = trueLiterals(c.setup);
  const variants = ['legacy', 'closure', 'native', 'both'] as const;
  const results: Record<string, unknown> = {};
  for (const variant of variants) {
    const start = performance.now(), one = new LiveKnowledge(pack, c.opening, 4000);
    const access = one as unknown as { causal: CausalScope; profiles: Profile[] };
    access.causal = new CausalScope(pack, c.opening, {
      nativeConditions: ['native', 'both'].includes(variant) && ['FS', 'BTX'].includes(pack.module),
      explicitClosure: ['closure', 'both'].includes(variant), traceSources: variant === 'both',
    });
    const checkpoints: unknown[] = [], events: unknown[] = [];
    let after = 0;
    for (const old of saved.one.checkpoints.filter(p => !p.refined)) {
      const before = new Map(access.profiles.map(p => [p.id, p.store.constraints.length]));
      if (old.through > after) one.append(c.history.slice(after, old.through), after, old.through);
      after = old.through;
      const v = one.snapshot(), candidates = projection(v, pack);
      const baseline = saved.four.checkpoints.find(p => !p.refined && p.through === after);
      checkpoints.push({ through: after, candidates, status: v.status,
        vsOriginalOne: delta(old.candidates, candidates), vsOriginalFour: baseline && delta(candidates, baseline.candidates),
        truthExcluded: truth.filter(l => candidates[l.key] && !candidates[l.key]!.includes(l.value)),
        scope: variant === 'both' ? v.scope : undefined });
      if (variant === 'both' && saved.comparison.discrepancies.some(d => d.through === after)) {
        events.push({ through: after, observation: c.history[after - 1],
          activeProfiles: access.profiles.map(p => ({ id: p.id, y: p.y, x: p.x })),
          factors: access.profiles.flatMap(p => p.store.constraints.slice(before.get(p.id) ?? 0).map(f => ({
            profile: p.id, name: f.name, origin: f.origin, inputs: f.inputs ?? f.reads,
          }))),
        });
      }
    }
    results[variant] = { ms: performance.now() - start, checkpoints, events,
      sources: variant === 'both' ? access.causal.sourceTrace() : undefined,
      finalDomains: variant === 'both' ? access.profiles.map(p => ({ id: p.id, y: p.y, x: p.x,
        domains: Object.fromEntries([...p.store.domains].filter(([k]) => /^(identity:|culprit:)/.test(k)).map(([k, vs]) => [k, [...vs].map(v => k.startsWith('identity:') ? shownIdentity(v) : v)])),
      })) : undefined };
    process.stdout.write(JSON.stringify({ id, variant, ms: performance.now() - start }) + '\n');
  }
  writeFileSync(join(out, id + '.json.gz'), gzipSync(JSON.stringify({ id, request: saved.request, original: saved.comparison, variants: results })));
}
async function main() {
  const [command, input, output, ...selected] = process.argv.slice(2);
  const root = resolve(input!), out = resolve(output!);
  mkdirSync(out, { recursive: true });
  if (command === 'worker') return worker(root, out, selected[0]!);
  const all = readdirSync(join(root, 'results')).map(n => n.replace('.json.gz', '')).filter(id => readSaved(root, id).comparison?.discrepancies.length)
    .sort((a, b) => Number(a.split('-')[0]!.slice(1)) - Number(b.split('-')[0]!.slice(1)) || a.localeCompare(b));
  const ids = selected.length ? selected : all;
  writeFileSync(join(out, 'inventory.json'), JSON.stringify({ input: root, total: all.length, ids: all }, null, 2));
  let next = 0;
  const progress: unknown[] = [];
  async function lane() {
    while (next < ids.length) {
      const id = ids[next++]!;
      if (existsSync(join(out, id + '.json.gz'))) continue;
      const result = await new Promise<{ code: number | null; timedOut: boolean; detail: string }>(resolveDone => {
        const p = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'worker', root, out, id], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let detail = '', timedOut = false;
        p.stdout.on('data', b => { detail = (detail + b).slice(-5000); });
        p.stderr.on('data', b => { detail = (detail + b).slice(-5000); });
        const timer = setTimeout(() => { timedOut = true; p.kill(); }, 300000);
        p.on('close', code => { clearTimeout(timer); resolveDone({ code, timedOut, detail }); });
      });
      const row = { id, ...result }; progress.push(row);
      writeFileSync(join(out, 'progress.json'), JSON.stringify(progress, null, 2));
      console.log(JSON.stringify({ id, code: result.code, timedOut: result.timedOut, completed: progress.length, total: ids.length }));
    }
  }
  await Promise.all([lane(), lane()]);
}
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-difference-audit.ts')) main().catch(e => { console.error(e); process.exitCode = 1; });
