/** One bounded monitoring pass. The calling chat remains responsible for
 * diagnosing new failures; this never declares a semantic bug from a timeout. */
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
const out = resolve(process.argv[2]!);
const read = (name: string, fallback: any = null): any => existsSync(join(out, name))
  ? JSON.parse(readFileSync(join(out, name), 'utf8')) : fallback;
const state = read('summary.json'), heartbeat = read('heartbeat.json'), prior = read('monitor-state.json', { paths: 0 });
let alive = true;
try { process.kill(state.pid, 0); } catch { alive = false; }
const heartbeatAgeMs = heartbeat ? Date.now() - Date.parse(heartbeat.at) : null;
const timeouts = state.pathsSummary.filter((r: any) => r.one === 'timeout' || r.four === 'timeout').map((r: any) => {
  const c = read(`cases/${r.id}.json`), issue = read(`issues/${r.id}.json`);
  const stage = r.four === 'timeout' ? issue.timeout4.stage : issue.timeout1.stage;
  const from = r.four === 'timeout' ? r.through4 : r.through1;
  const status = new Map<string, string>((c.opening.roster ?? c.opening.characters).map((a: any) =>
    [a.id, c.opening.characters.find((b: any) => b.id === a.id)?.status ?? 'absent']));
  const arrivals: number[] = [];
  for (const o of c.history.slice(0, stage?.through ?? c.history.length)) {
    if (o.type !== 'character' || !o.data.status) continue;
    const card = c.setup.characters.find((a: any) => a.id === o.data.character)?.character;
    if (o.sequence > from && status.get(o.data.character) === 'absent' && o.data.status === 'alive' &&
      ['神灵', '转校生'].includes(card)) arrivals.push(o.sequence);
    status.set(o.data.character, o.data.status);
  }
  return { id: r.id, version: r.version, solver: r.four === 'timeout' ? '4' : '1', stage, through: from, arrivals,
    category: arrivals.length ? 'arrival-in-failed-input-scope-excluded' : 'needs-diagnosis' };
});
const record = { at: new Date().toISOString(), kind: 'monitor-check', status: state.status, alive, heartbeatAgeMs,
  elapsedHours: state.elapsedMs / 3600000, paths: state.paths, completed1: state.completed1, completed4: state.completed4,
  timeouts1: state.timeouts1, timeouts4: state.timeouts4, witnessRejections: state.witnessRejections,
  witnessConflictPaths: state.pathsSummary.filter((r: any) => r.witnessed > 0).length,
  candidateDifferencePaths: state.pathsSummary.filter((r: any) => r.differences > 0).length,
  generationFailures: state.generationFailures,
  version: state.versions.at(-1)?.version, active: state.active,
  needsAttention: state.status === 'running' && (!alive || heartbeatAgeMs === null || heartbeatAgeMs > 20000),
  newRejections: state.pathsSummary.slice(prior.paths).filter((r: any) => r.truth1 !== undefined || r.truth4 !== undefined),
  newWitnessConflicts: state.pathsSummary.slice(prior.paths).filter((r: any) => r.witnessed > 0),
  newErrors: state.pathsSummary.slice(prior.paths).filter((r: any) => r.one === 'error' || r.four === 'error'),
  newTimeouts: timeouts.filter((t: any) => state.pathsSummary.findIndex((r: any) => r.id === t.id) >= prior.paths),
};
appendFileSync(join(out, 'monitor-events.jsonl'), JSON.stringify(record) + '\n');
writeFileSync(join(out, 'timeout-review.json'), JSON.stringify(timeouts, null, 2));
writeFileSync(join(out, 'monitor-state.json'), JSON.stringify(record, null, 2));
console.log(JSON.stringify(record));
await import('./solver14-live-review.js');
