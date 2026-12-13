/** Fingerprint the entire retained proof graph of a saved public history.
 * Run once per revision in separate processes to avoid mixed module caches. */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import type { CampaignCase } from './solver14-cases.js';
const [source, file, output] = process.argv.slice(2);
if (!source || !file || !output) throw Error('Use solver14-proof-check.ts <source-root> <case.json> <output.json>');
const load = (path: string) => import(pathToFileURL(resolve(source, path)).href);
const { Solver4 } = await load('packages/engine/src/solver4/index.ts');
const { compileOfficial } = await load('packages/content/src/official/compile.ts');
const c = JSON.parse(readFileSync(file, 'utf8')) as CampaignCase;
const solver = new Solver4(compileOfficial(c.setup.module, c.setup.anniversary), c.opening, 'protagonists', { nativeWorkLimit: 0 });
solver.append(c.history);
const view = solver.snapshot();
const proof = { conclusions: view.conclusions, supports: view.supports, candidates: view.candidates,
  relations: view.relations, coverage: view.coverage, assumptions: view.assumptions };
// Emit the same canonical token sequence in bounded chunks. A retained graph
// can be much larger when flattened than its shared in-memory representation.
const hash = createHash('sha256');
let chunks: string[] = [], size = 0;
const emit = (token: string) => {
  chunks.push(token); size += token.length;
  if (size >= 65536) { hash.update(chunks.join('')); chunks = []; size = 0; }
};
const encode = (value: any): void => {
  if (Array.isArray(value)) {
    emit('[');
    for (let i = 0; i < value.length; i++) { if (i) emit(','); if (i in value) encode(value[i]); }
    emit(']');
  } else if (value !== null && typeof value === 'object') {
    emit('{');
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    entries.forEach(([k, v], i) => { if (i) emit(','); emit(JSON.stringify(k)); emit(':'); encode(v); });
    emit('}');
  } else emit(JSON.stringify(value) ?? 'null');
};
encode(proof); hash.update(chunks.join(''));
const record = { source: resolve(source), case: c.id, through: view.through,
  conclusions: view.conclusions.length, supports: view.supports.length,
  sha256: hash.digest('hex') };
writeFileSync(output, JSON.stringify(record, null, 2));
console.log(JSON.stringify(record));
