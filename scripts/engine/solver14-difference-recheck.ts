/** Recheck the entire discrepancy inventory using the current implementations
 * and each path's original delivery mode. Two isolated lanes are for coverage,
 * not uncontended performance benchmarking. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { runProcess, comparePerformance, type MeasuredRun } from './solver14-soak.js';
import { compare } from './solver14-campaign.js';

async function main() {
  const [input, output, ...selected] = process.argv.slice(2), root = resolve(input!), out = resolve(output!);
  mkdirSync(out, { recursive: true });
  const inventory = JSON.parse(readFileSync(join(out, '../ablation/inventory.json'), 'utf8')) as { ids: string[] };
  const ids = selected.length ? selected : inventory.ids;
  const worker = fileURLToPath(new URL('./solver14-soak-worker.ts', import.meta.url));
  let next = 0; const summary: unknown[] = [];
  async function lane() {
    while (next < ids.length) {
      const index = next++, id = ids[index]!;
      if (existsSync(join(out, id + '.json.gz'))) continue;
      const original = JSON.parse(gunzipSync(readFileSync(join(root, 'results', id + '.json.gz'))).toString());
      const mode = original.request.mode, file = join(root, 'cases', id + '.json');
      const runs = new Map<string, MeasuredRun>();
      for (const solver of index % 2 ? ['4', '1'] : ['1', '4']) {
        runs.set(solver, await runProcess(['--import', 'tsx', worker, 'solve', file, solver, mode], solver, mode,
          { perStageMs: 90000, perPathMs: 300000 }, Date.now() + 310000));
      }
      const one = runs.get('1')!, four = runs.get('4')!, comparison = compare(one, four), speed = comparePerformance(one, four);
      const truth = (run: MeasuredRun) => run.checkpoints.filter(p => p.truthExcluded.length).map(p => ({ through: p.through, refined: p.refined, excluded: p.truthExcluded }));
      const row = { id, mode, one: one.status, four: four.status, joint1: one.joint, joint4: four.joint,
        truth1: truth(one), truth4: truth(four), different: comparison.different, witnessedConflict: comparison.witnessedConflict };
      writeFileSync(join(out, id + '.json.gz'), gzipSync(JSON.stringify({ request: original.request, row, one, four, comparison, speed })));
      summary.push(row); writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
      console.log(JSON.stringify({ ...row, completed: summary.length, total: ids.length }));
    }
  }
  await Promise.all([lane(), lane()]);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
