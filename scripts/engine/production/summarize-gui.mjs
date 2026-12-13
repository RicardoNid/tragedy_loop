import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const [folder, attempt = 'r1'] = process.argv.slice(2);
if (!folder) throw Error('Use summarize-gui.mjs <independent-production-build>');
const base = resolve(folder), versions = [];
for (const version of ['v5', 'v1']) {
  const directory = join(base, 'gui', version + '-' + attempt), file = join(directory, 'report.json');
  if (!existsSync(file)) { versions.push({ version, status: 'pending' }); continue; }
  const report = JSON.parse(readFileSync(file, 'utf8')), tests = [];
  function walk(suite, titles = []) {
    const path = [...titles, suite.title].filter(Boolean);
    for (const spec of suite.specs ?? []) for (const test of spec.tests ?? []) {
      const last = test.results?.at(-1);
      tests.push({ title: [...path, spec.title].join(' / '), file: spec.file, line: spec.line,
        expectation: test.status, status: last?.status ?? 'not-executed', attempts: test.results?.length ?? 0,
        durationMs: last?.duration, errors: (last?.errors ?? []).map(error => error.message ?? error.value),
        attachments: last?.attachments ?? [] });
    }
    for (const child of suite.suites ?? []) walk(child, path);
  }
  for (const suite of report.suites ?? []) walk(suite);
  const metadata = existsSync(join(directory, 'run-config.json')) ? JSON.parse(readFileSync(join(directory, 'run-config.json'), 'utf8')) : undefined;
  versions.push({ version, status: tests.length === 7 && tests.every(test => test.status === 'passed') ? 'passed' : 'not-passed',
    metadata, report: file, expected: 7, tests, stats: report.stats, errors: report.errors });
}
const summary = { status: versions.every(version => version.status === 'passed') ? 'passed' : 'incomplete-or-failed', attempt, versions,
  scope: 'Seven existing GUI behavior checks per frozen version, offline headless Edge with one worker. Main campaign may be active: no performance conclusion.',
  sharedSourceReport: 'The source-report test opens shared docs/architecture/solver4-source-tracing.html; the other six tests open the selected frozen GUI HTML.' };
writeFileSync(join(base, 'gui-summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ status: summary.status, versions: versions.map(version => ({ version: version.version, status: version.status, tests: version.tests?.length })) }));
if (summary.status !== 'passed') process.exitCode = 1;
