/** Recheck saved forward witnesses under one frozen revision; never infer
 * correctness from a difference in incomplete candidate projections alone. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { runProcess, comparePerformance } from './solver14-soak.js';

async function main() {
  const [output, mode = 'incremental', ...cases] = process.argv.slice(2);
  if (!output || !cases.length || !['incremental', 'windows'].includes(mode))
    throw Error('Use solver14-recheck.ts <output> <incremental|windows> <case.json>...');
  const out = resolve(output); mkdirSync(out, { recursive: true });
  const worker = process.env.SOLVER14_SOURCE
    ? resolve(process.env.SOLVER14_SOURCE, 'scripts/engine/solver14-soak-worker.ts')
    : fileURLToPath(new URL('./solver14-soak-worker.ts', import.meta.url));
  const summary: unknown[] = [];
  for (const [index, file] of cases.entries()) {
    const runs = new Map();
    for (const solver of index % 2 ? ['4', '1'] : ['1', '4']) runs.set(solver, await runProcess(
      ['--import', 'tsx', worker, 'solve', resolve(file), solver, mode], solver, mode,
      { perStageMs: 30000, perPathMs: 120000 }, Date.now() + 130000));
    const one = runs.get('1'), four = runs.get('4'), speed = comparePerformance(one, four);
    const core = speed.filter(s => ['construct', 'append-local'].includes(s.name));
    const row = { case: basename(file), source: worker, mode, at: new Date().toISOString(),
      one: one.status, four: four.status, joint1: one.joint, joint4: four.joint,
      trueRejections1: one.checkpoints.filter((p: { truthExcluded: string[] }) => p.truthExcluded.length).map((p: { through: number }) => p.through),
      trueRejections4: four.checkpoints.filter((p: { truthExcluded: string[] }) => p.truthExcluded.length).map((p: { through: number }) => p.through),
      core1: core.reduce((n, s) => n + s.oneMs, 0), core4: core.reduce((n, s) => n + s.fourMs, 0) };
    writeFileSync(join(out, basename(file) + '.gz'), gzipSync(JSON.stringify({ file, row, one, four, speed })));
    summary.push(row); writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(row));
  }
}
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-recheck.ts')) main().catch(error => {
  console.error(error); process.exitCode = 1;
});
