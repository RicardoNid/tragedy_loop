import { readFileSync, writeFileSync } from 'node:fs';
const [beforeFile, afterFile, output] = process.argv.slice(2);
if (!beforeFile || !afterFile || !output) throw Error('Use compare.mjs <before-summary.json> <after-summary.json> <comparison.json>');
const before = JSON.parse(readFileSync(beforeFile, 'utf8')), after = JSON.parse(readFileSync(afterFile, 'utf8'));
const errors = [], check = (test, message) => { if (!test) errors.push(message); };
check(before.status === 'complete' && after.status === 'complete', 'One run is incomplete');
check(before.metadata.inputSha256 === after.metadata.inputSha256, 'Inputs differ');
check(JSON.stringify(before.metadata.options) === JSON.stringify(after.metadata.options), 'Budgets differ');
const dispatchKeys = ['frame', 'command', 'choice', 'through', 'engineRevision', 'publicRevision', 'phase', 'action', 'generation', 'created', 'terminated', 'work', 'slices'];
const dispatch = run => run.dispatch.map(point => Object.fromEntries(dispatchKeys.map(key => [key, point[key]])));
check(JSON.stringify(dispatch(before)) === JSON.stringify(dispatch(after)), 'Client dispatch/restart mapping differs');
check(before.checkpoints.length === after.checkpoints.length, 'Checkpoint count differs');
const rows = before.checkpoints.map((point, index) => {
  const next = after.checkpoints[index];
  const identity = value => ['frame', 'command', 'generation', 'through', 'revision', 'refined', 'slice', 'work'].map(key => value?.[key]);
  check(JSON.stringify(identity(point)) === JSON.stringify(identity(next)), 'Checkpoint identity differs at ' + index);
  const fields = Object.fromEntries(['candidates', 'relations', 'proof', 'coverage'].map(field => {
    const exact = typeof point.digests?.[field] === 'string' && point.digests[field] === next?.digests?.[field];
    check(exact, 'Digest differs at ' + index + ': ' + field); return [field, exact];
  }));
  return { index, frame: point.frame, through: point.through, generation: point.generation, refined: point.refined, fields };
});
const result = { before: beforeFile, after: afterFile, exact: errors.length === 0, errors, rows,
  note: 'Full core candidates, joint relations, all proofs/inferences/sourceTrace and coverage; identical public-view dispatch/restart mapping and fixed work. Platform timings must be reported separately.' };
writeFileSync(output, JSON.stringify(result, null, 2)); console.log(JSON.stringify({ exact: result.exact, points: rows.length, errors }));
if (!result.exact) process.exitCode = 1;
