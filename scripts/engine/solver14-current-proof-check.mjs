/** Replay learned joint refutations from the exact frozen source used by a test. */
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {deserialize,serialize} from 'node:v8';
import {createHash} from 'node:crypto';
const out=resolve(process.argv[2]),read=p=>JSON.parse(readFileSync(p,'utf8'));
const manifest=read(join(out,'manifest.json'));
const sha=x=>createHash('sha256').update(x).digest('hex');
for(const f of read(join(out,'source-fingerprint.json')).files)if(sha(readFileSync(join(manifest.source,f.path)))!==f.sha256)throw Error('Snapshot changed: '+f.path);
const previousFile=join(out,'joint-proof-validation.json');
const previous=existsSync(previousFile)?read(previousFile):{};
const cache=new Map(previous.sourceHash===manifest.sourceHash?Object.entries(previous.checks??{}).filter(([,v])=>v.status==='excluded'):[]);
let cachedProofs=0;
const {replayJoint}=await import(pathToFileURL(join(manifest.source,'packages/engine/src/solver4/joint-search.ts')));
const rows=readFileSync(join(out,'results.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const checked=new Map(),occurrences=[],failures=[],evidenceChecks={};
for(const task of rows){
  const job=join(out,'tasks',String(task.index));
  const run=JSON.parse(gunzipSync(readFileSync(join(job,'solver-4.json.gz'))));
  for(const e of run.evidence){
    const bytes=readFileSync(join(job,e.file));
    if(sha(bytes)!==e.sha256)throw Error('Changed evidence: '+task.index+'/'+e.file);
    const evidenceKey=task.index+'/'+e.file;
    evidenceChecks[evidenceKey]=e.sha256;
    const priorOccurrences=(previous.occurrences??[]).filter(o=>o.index===task.index&&o.mode===e.mode);
    if(previous.sourceHash===manifest.sourceHash&&previous.evidenceChecks?.[evidenceKey]===e.sha256&&priorOccurrences.every(o=>cache.has(o.hash))){
      for(const o of priorOccurrences){if(!checked.has(o.hash)){checked.set(o.hash,cache.get(o.hash));cachedProofs++;}occurrences.push(o);}
      continue;
    }
    let bundle=deserialize(gunzipSync(bytes));
    for(const inference of bundle.inferences??[]){
      const origin=inference.rule?.origin;if(origin?.kind!=='joint-refutation')continue;
      const hash=createHash('sha256').update(serialize(origin.basis)).digest('hex');
      if(!checked.has(hash)){
        const result=cache.get(hash)??replayJoint(origin.basis,4096);
        if(cache.has(hash))cachedProofs++;
        checked.set(hash,{status:result.status,complete:result.complete,reason:result.reason,work:result.work});
        if(result.status!=='excluded')failures.push({index:task.index,mode:e.mode,inference:inference.id,hash,result});
      }
      occurrences.push({index:task.index,mode:e.mode,through:inference.through,inference:inference.id,assumption:origin.assumption,hash});
    }
    bundle=null;
    globalThis.gc?.();
  }
}
const report={sourceHash:manifest.sourceHash,paths:rows.length,uniqueProofs:checked.size,cachedProofs,evidenceChecks,occurrences,checks:Object.fromEntries(checked),failures,
  scope:'Replay of learned joint-refutation certificates against bound machine constraints. Does not certify exhaustive hidden-history coverage or all rule translations.'};
writeFileSync(join(out,'joint-proof-validation.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify({paths:rows.length,uniqueProofs:checked.size,occurrences:occurrences.length,failures:failures.length}));
if(failures.length)process.exitCode=1;
