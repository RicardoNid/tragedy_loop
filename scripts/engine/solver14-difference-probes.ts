/** Independent conditional checks of saved marginal differences against the
 * retained joint constraints. This audit does not alter either solver. */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { Solver4 } from '../../packages/engine/src/solver4/index.js';
import type { Profile } from '../../packages/engine/src/runtime/knowledge-domain.js';
import type { ConstraintExecution } from '../../packages/engine/src/runtime/knowledge-constraints.js';
import type { CandidateLiteral } from '../../packages/contracts/src/candidate-relations.js';
import type { CampaignCase } from './solver14-cases.js';
const read = (path: string) => JSON.parse(gunzipSync(readFileSync(path)).toString());
type Compiler = typeof import('../../packages/engine/src/solver4/compiler.js');
/** Every executable dependency must come from one explicitly selected source.
 * Type-only imports above do not load the working tree into a frozen replay. */
export async function loadProbeSource(source: string) {
  const frozen = resolve(source);
  const load = (file: string) => import(pathToFileURL(join(frozen, file)).href);
  const [content, engine, compiler] = await Promise.all([
    load('packages/content/src/official/compile.ts') as Promise<typeof import('../../packages/content/src/official/compile.js')>,
    load('packages/engine/src/solver4/index.ts') as Promise<typeof import('../../packages/engine/src/solver4/index.js')>,
    load('packages/engine/src/solver4/compiler.ts') as Promise<Compiler>,
  ]);
  return { source: frozen, compileOfficial: content.compileOfficial, Solver4: engine.Solver4, compiler };
}
function probe(four: Solver4, literal: CandidateLiteral, compiler: Compiler) {
  const { executeHypotheses, branchAccepts, publicValue, nativeKey } = compiler;
  const access = four as unknown as { current: { profiles: Profile[] } };
  const proofs = [];
  for (const p of access.current.profiles) {
    if (!p.active || (literal.key.startsWith('rule:') && !branchAccepts(p, literal))) continue;
    const key = nativeKey(literal.key);
    if (!literal.key.startsWith('rule:') && ![...p.store.values(key)].some(v => publicValue(literal.key, v) === literal.value)) continue;
    const copy = { ...p, store: p.store.clone({ checks: 0, removed: 0, branches: 0 }) };
    const journal: ConstraintExecution[] = [];
    copy.store.onInference = e => {
      if (!e.consistent || Object.keys(e.outputs).some(k => e.outputs[k]!.length !== e.inputs[k]?.length)) journal.push(e);
    };
    executeHypotheses([copy], { kind: 'hypothesis', literals: [literal] });
    let extended: { complete: boolean; branches: number } | undefined;
    if (copy.active && copy.store.consistent) {
      // Audit only: bounded search over the existing connected relation. No
      // guessed rules or private actual setup enter this conditional check.
      // Plot choices select profiles rather than domain variables. Their
      // conditional check must still search the selected profile's identities.
      const seeds = copy.store.domains.has(key) ? [key] : [...copy.store.domains.keys()].filter(k => /^(identity:|culprit:)/.test(k));
      const related = [...copy.store.related(seeds, true)].filter(k => copy.store.values(k).size > 1);
      const inputs = related.length < 18 ? related : related.filter(k => /^(identity:|culprit:)/.test(k));
      if (inputs.length > 0 && inputs.length < 18) extended = (copy.store as unknown as {
        projectComponent(keys: string[], budget: number): { complete: boolean; branches: number }
      }).projectComponent(inputs, 4096);
    }
    proofs.push({ profile: p.id, ruledOut: !copy.active || !copy.store.consistent, extended,
      journal: journal.map(e => ({ name: e.name, program: e.program, origin: e.origin,
        inputs: e.inputs, outputs: e.outputs, consistent: e.consistent })) });
  }
  return { result: proofs.every(p => p.ruledOut) ? 'excluded' : 'not-ruled-out', proofs };
}
type ProbeView = ReturnType<Solver4['snapshot']>;
type HistoryVerification = Pick<ProbeView, 'coverage' | 'conclusions' | 'supports'> & {
  workLimit: number;
  result: ReturnType<Solver4['compatible']>;
};
type ProbeCheckpoint = ReturnType<typeof probe> & {
  through: number;
  refined: boolean;
  literal: CandidateLiteral;
  direct: ReturnType<Solver4['compatible']>;
  historyVerification?: HistoryVerification;
};
async function worker(root: string, output: string, id: string) {
  const saved = read(join(process.env.SOLVER14_RESULTS ?? join(root, 'results'), id + '.json.gz'));
  const c = JSON.parse(readFileSync(join(root, 'cases', id + '.json'), 'utf8')) as CampaignCase;
  if (!process.env.SOLVER14_SOURCE) throw Error('SOLVER14_SOURCE must name an explicit frozen source directory');
  const { source: frozen, Solver4: BaselineSolver, compileOfficial, compiler } = await loadProbeSource(process.env.SOLVER14_SOURCE);
  const four = new BaselineSolver(compileOfficial(c.setup.module, c.setup.anniversary), c.opening, 'protagonists', { nativeWorkLimit: 0 });
  let after = 0;
  const checked = new Set<string>();
  const results: ProbeCheckpoint[] = [];
  const inputSha256 = createHash('sha256').update(readFileSync(join(root, 'cases', id + '.json'))).digest('hex');
  const checkpoint = (status: 'partial' | 'complete', stage: string, literal?: CandidateLiteral) => {
    writeFileSync(join(output, id + (status === 'partial' ? '.partial' : '') + '.json.gz'),
      gzipSync(JSON.stringify({ id, source: frozen, inputSha256, status, stage, through: after,
        pendingLiteral: literal, results, note: 'Conditional audit adds query/search work; not a performance baseline. Checked prefix is an upper bound, not a proven earliest exclusion.' })));
  };
  checkpoint('partial', 'replay');
  const needed = new Set(saved.comparison.discrepancies.flatMap((p: { differences: { key: string; only4: string[] }[] }) =>
    p.differences.flatMap(d => d.only4.map(v => d.key + '=' + v))));
  for (const point of saved.four.checkpoints) {
    if (point.through > after) { four.append(c.history.slice(after, point.through)); after = point.through; }
    if (point.refined) four.refine(128);
    const difference = saved.comparison.discrepancies.find((p: { through: number; refined: boolean }) => p.through === after && p.refined === point.refined);
    for (const d of difference?.differences ?? []) for (const value of d.only4) {
      const signature = d.key + '=' + value;
      if (checked.has(signature)) continue;
      checked.add(signature);
      const literal = { key: d.key, value };
      checkpoint('partial', 'conditional-query', literal);
      const direct = four.compatible([literal]);
      const conditional = probe(four, literal, compiler);
      let historyVerification: HistoryVerification | undefined;
      if (point.refined && conditional.result !== 'excluded') {
        checkpoint('partial', 'history-refine-10000', literal);
        const history = new BaselineSolver(compileOfficial(c.setup.module, c.setup.anniversary), c.opening, 'protagonists', { nativeWorkLimit: 0 });
        history.setHypotheses([literal]);
        history.append(c.history.slice(0, after));
        history.refine(10000);
        const snapshot = history.snapshot();
        historyVerification = { workLimit: 10000, result: history.compatible([literal]),
          coverage: snapshot.coverage, conclusions: snapshot.conclusions, supports: snapshot.supports };
      }
      results.push({ through: after, refined: point.refined, literal, direct, ...conditional, historyVerification });
      checkpoint('partial', 'query-complete');
      process.stdout.write(JSON.stringify({ id, through: after, literal, direct, result: conditional.result }) + '\n');
    }
    // Every distinct value is checked at its first differing prefix. Later
    // history is irrelevant to that conditional proof and need not be replayed.
    if (checked.size === needed.size) break;
  }
  checkpoint('complete', 'complete');
}
async function main() {
  const [command, input, output, ...selected] = process.argv.slice(2), root = resolve(input!), out = resolve(output!);
  if (!process.env.SOLVER14_SOURCE) throw Error('SOLVER14_SOURCE must name an explicit frozen source directory');
  mkdirSync(out, { recursive: true });
  if (command === 'worker') return worker(root, out, selected[0]!);
  const resultsRoot = process.env.SOLVER14_RESULTS ?? join(root, 'results');
  const ids = selected.length ? selected : readdirSync(resultsRoot).filter(f => f.endsWith('.json.gz') && read(join(resultsRoot, f)).comparison?.discrepancies.some((p: { differences: { only4: string[] }[] }) => p.differences.some(d => d.only4.length))).map(f => f.replace('.json.gz', ''));
  let next = 0; const progress: unknown[] = [];
  async function lane() {
    while (next < ids.length) {
      const id = ids[next++]!;
      const destination = join(out, id + '.json.gz');
      if (existsSync(destination)) {
        if (resolve(read(destination).source) !== resolve(process.env.SOLVER14_SOURCE!))
          throw Error('Existing probe output belongs to a different source: ' + destination);
        continue;
      }
      const row = await new Promise(resolveDone => {
        const p = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'worker', root, out, id], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let detail = '', timeout = false;
        p.stdout.on('data', b => { detail = (detail + b).slice(-3000); });
        p.stderr.on('data', b => { detail = (detail + b).slice(-3000); });
        const timer = setTimeout(() => { timeout = true; p.kill(); }, 150000);
        p.on('close', code => { clearTimeout(timer); resolveDone({ id, code, timeout, detail }); });
      });
      progress.push(row); writeFileSync(join(out, 'progress.json'), JSON.stringify(progress, null, 2));
      console.log(JSON.stringify({ row, complete: progress.length, total: ids.length }));
    }
  }
  await lane();
}
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-difference-probes.ts')) main().catch(e => { console.error(e); process.exitCode = 1; });
