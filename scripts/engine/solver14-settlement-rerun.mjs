/** Problem-point replay, with complete simultaneous groups and closure follow-ups.
 * Uses original frozen solver sources. No rule/solver changes. */
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { serialize } from 'node:v8';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { freemem } from 'node:os';
const here=fileURLToPath(import.meta.url), root=resolve(dirname(here),'../..');
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const sha=b=>createHash('sha256').update(b).digest('hex');
const save=(p,v)=>writeFileSync(p,JSON.stringify(v,null,2));
const emit=v=>process.stdout.write(JSON.stringify(v)+'\n');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export function planTargets(history,differences){
  const targets=new Map();
  const add=(through,d,kind)=>{
    const t=targets.get(through)??{through,origins:[],kinds:[]};
    if(!t.origins.includes(d.batch))t.origins.push(d.batch);
    if(!t.kinds.includes(kind))t.kinds.push(kind);
    targets.set(through,t);
  };
  for(const d of differences){
    add(d.through,d,'original');
    const end=history.find(o=>o.sequence>=d.through&&o.completion?.scope==='window'&&!o.completion.interrupted);
    if(!end)continue;
    // Each complete public settlement group from the problem through closure.
    // A closure may introduce NEW evidence: these never replace same-prefix results.
    for(const o of history){
      if(o.sequence<=d.through||o.sequence>end.sequence)continue;
      if(o.simultaneousGroup!=null && o.sequence!==o.simultaneousGroup+(o.simultaneousSize??1)-1)continue;
      add(o.sequence,d,o.sequence===end.sequence?'window-closed':'follow-up');
    }
  }
  return [...targets.values()].sort((a,b)=>a.through-b.through);
}
export function comparePoints(a,b){
  if(!a||!b)return {classification:'missing',differences:[]};
  if(a.through!==b.through||a.inputHash!==b.inputHash)return {classification:'misaligned',differences:[]};
  const differences=[];
  for(const key of new Set([...Object.keys(a.candidates),...Object.keys(b.candidates)])){
    if(!/^(identity:|rule:|culprit:)/.test(key))continue;
    if(!a.candidates[key]||!b.candidates[key]){differences.push({key,unavailable:true});continue;}
    const only1=a.candidates[key].filter(x=>!b.candidates[key].includes(x));
    const only4=b.candidates[key].filter(x=>!a.candidates[key].includes(x));
    if(only1.length||only4.length)differences.push({key,only1,only4});
  }
  const only1=a.plots.filter(x=>!b.plots.includes(x)),only4=b.plots.filter(x=>!a.plots.includes(x));
  const joint=[];const bm=new Map(b.probes.map(p=>[JSON.stringify(p.literals),p]));
  for(const p of a.probes){const q=bm.get(JSON.stringify(p.literals));
    if(!q||p.result.judgment!==q.result.judgment)joint.push({literals:p.literals,one:p.result,four:q?.result});}
  const changed=!!(differences.length||only1.length||only4.length||joint.length);
  return {classification:changed?'different':'same',differences,plots:{only1,only4},joint,
    bothSearchComplete:a.searchComplete&&b.searchComplete,
    note:'完整结算组已消费；搜索完成状态另列。未排除不等于有合法见证。'};
}
async function worker(job,which){
  const cfg=read(join(job,'job.json')), c=read(cfg.caseFile);
  const load=p=>import(pathToFileURL(join(cfg.source,p)).href);
  const [{compileOfficial},{completeObservationGroups},common,helpers]=await Promise.all([
    load('packages/content/src/official/compile.ts'),load('packages/contracts/src/game.ts'),
    load('scripts/engine/solver14-parallel-common.ts'),load('scripts/engine/solver14-parallel-worker.ts')]);
  const compiler=await load('packages/engine/src/solver4/compiler.ts');
  const pack=compileOfficial(c.setup.module,c.setup.anniversary);
  emit({type:'stage',name:'construct',through:0});
  const solver=which==='1'?new (await load('packages/engine/src/runtime/knowledge-live.ts')).LiveKnowledge(pack,c.opening,4000):
    new (await load('packages/engine/src/solver4/index.ts')).Solver4(pack,c.opening,'protagonists',{nativeWorkLimit:0});
  const targets=new Map(cfg.targets.map(t=>[t.through,t]));
  const groups=completeObservationGroups(c.history,true), max=cfg.targets.at(-1).through;
  for(const t of cfg.targets)if(!groups.some(g=>g.at(-1).sequence===t.through))throw Error('Target bisects settlement: '+t.through);
  let through=0,ordinal=0;
  for(const group of groups){
    const end=group.at(-1).sequence;if(end>max)break;
    emit({type:'stage',name:'append-settlement',through:end});
    if(which==='1')solver.append(group,through,++ordinal);else solver.append(group);
    through=end;const target=targets.get(end);if(!target)continue;
    emit({type:'stage',name:'refine',through:end});
    let view=solver.snapshot(),slices=0;
    // All synchronous local propagation/settlement work has returned. Bounded
    // native search is separate; never call stable marginals an exhaustive proof.
    for(;slices<cfg.slices;slices++){
      if(which==='1'){
        if(solver.paused)break;
        solver.tick(15,4000);view=solver.snapshot();
      }else{
        if(view.status==='contradiction'||view.coverage.status!=='partial')break;
        view=solver.refine(128);
      }
    }
    const candidates={};
    if(which==='1'){
      for(const [k,v]of Object.entries(view.identities))candidates['identity:'+k]=v;
      for(const [k,v]of Object.entries(view.culprits))candidates['culprit:'+k]=v;
      for(const type of ['X','Y'])candidates['rule:'+type]=view.rules.filter(n=>pack.plots[n]?.type===type);
    }else for(const [k,v]of Object.entries(view.candidates))candidates[k]=Object.entries(v).filter(([,s])=>s!=='excluded').map(([n])=>n);
    emit({type:'stage',name:'joint-probe',through:end});
    const profiles=which==='1'?solver.profiles:solver.current.profiles;
    const literalMap=new Map(target.origins.flatMap(batch=>helpers.probesFor(c,batch)).map(ls=>[JSON.stringify(ls),ls]));
    const probes=[...literalMap.values()].map(literals=>({literals,result:common.jointProbe(profiles,literals,compiler)}));
    const plots=[...new Set(profiles.filter(p=>p.active).map(p=>JSON.stringify([p.y,[...p.x].sort()])))].sort();
    const point={through:end,kinds:target.kinds,origins:target.origins,inputHash:sha(JSON.stringify(c.history.slice(0,end))),
      window:group.at(-1),slices,candidates,plots,probes,status:view.status,
      coverage:which==='1'?{status:view.status,jointCount:view.jointCount,paused:solver.paused}:view.coverage,
      searchComplete:which==='1'?view.status==='exact':view.coverage.status==='complete'&&view.coverage.exhaustiveSources,
      settlementConsumed:true,evidence:`${which}-${end}.v8.gz`};
    // Emit decisions first so an evidence-export failure cannot erase them.
    emit({type:'point',point});
    emit({type:'stage',name:'save-evidence',through:end});
    // Preserve shared inference DAGs directly, avoiding inferenceRules/sourceTrace
    // deep copies and expensive recursive semantic hashes in the earlier probe.
    const evidence=which==='1'?{view,probes}: {view,probes,inferences:[...solver.inferences.values()]};
    const bytes=gzipSync(serialize(evidence),{level:1});writeFileSync(join(job,point.evidence),bytes);
    emit({type:'evidence',through:end,file:point.evidence,sha256:sha(bytes)});
  }
  emit({type:'done'});
}
async function child(job,which,cfg){
  const result={solver:which,status:'running',points:[],evidence:[],stage:null};
  return new Promise(resolveRun=>{
    const child=spawn(process.execPath,['--max-old-space-size=768','--import','tsx',here,'worker',job,which],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    let buf='',err='',start=Date.now(),progress=start,done=false;
    child.stdout.on('data',text=>{buf+=text;let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);try{const m=JSON.parse(line);
      if(m.type==='stage'){result.stage=m;progress=Date.now();}if(m.type==='point')result.points.push(m.point);
      if(m.type==='evidence')result.evidence.push(m);if(m.type==='done')done=true;
    }catch(e){result.protocolError=String(e);}}});
    child.stderr.on('data',t=>{err=(err+t).slice(-4000)});
    const timer=setInterval(()=>{const now=Date.now();if(now-start>cfg.pathMs||now-progress>cfg.stageMs){result.status='timeout';child.kill();}},200);
    child.on('error',e=>{result.error=String(e)});
    child.on('close',code=>{clearInterval(timer);if(result.status==='running')result.status=done&&code===0&&!result.protocolError?'complete':'error';result.stderr=err;result.exitCode=code;result.durationMs=Date.now()-start;
      writeFileSync(join(job,`solver-${which}.json.gz`),gzipSync(JSON.stringify(result)));resolveRun(result);});
  });
}
function report(out,manifest,results,status){
  const totals={paths:results.length,plannedPaths:manifest.tasks.length,points:0,same:0,different:0,missing:0,searchCompleteDifferent:0};
  const lines=[];
  for(const r of results)for(const p of r.comparisons){totals.points++;totals[p.classification]=(totals[p.classification]??0)+1;if(p.classification==='different'&&p.bothSearchComplete)totals.searchCompleteDifferent++;
    lines.push(`<tr><td>${r.index}</td><td>${r.version}</td><td>${p.through}</td><td>${p.kinds.join(' / ')}</td><td>${p.classification}</td><td>${p.bothSearchComplete?'双方单项搜索完成':'尚未全部搜索完成'}</td><td><a href="tasks/${r.index}/comparison.json">具体候选、联合假设及证据</a></td></tr>`);}
  save(join(out,'status.json'),{status,totals,updatedAt:new Date().toISOString()});
  writeFileSync(join(out,'index.html'),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>问题点位按结算步骤重测</title><style>body{font:15px/1.7 system-ui;max-width:1400px;margin:30px auto;padding:0 20px}table{border-collapse:collapse;width:100%;font-size:13px}td,th{padding:7px;border:1px solid #ccc;text-align:left}pre{white-space:pre-wrap}.scroll{overflow:auto}</style><h1>问题点位按结算步骤重测</h1><p>状态：${status}。仅原604条差异路径的问题位置与后续完整窗口；使用各路径原冻结版本。前缀用于恢复状态，不重复评判正常点位。逐完整同时结算公告组投递，返回后再取结果；后续公告逐组比较至首个未中断窗口闭合。不是实际UI调度测试。</p><p>结算组完成与全部隐藏历史搜索完成分别记录。different仅表示该结算位置实际输出不同，不能直接认定规则错误；same也不证明高阶联合解集相等。每个目标额外最多${manifest.slices}次有界续算，超时、内存退出和证据缺失单列。强制效果缺失只在完整闭合窗口解释。</p><pre>${JSON.stringify(totals,null,2)}</pre><p><a href="manifest.json">输入、预算与版本</a> · <a href="results.jsonl">全部结果索引</a></p><div class="scroll"><table><tr><th>路径</th><th>版本</th><th>公告</th><th>位置类型</th><th>输出对比</th><th>搜索完成度</th><th>明细</th></tr>${lines.join('')}</table></div><p>自动检查及人工验收：待完成。</p></html>`);
}
async function main(){
  const [mode,arg,third]=process.argv.slice(2);if(mode==='worker')return worker(arg,third);
  const campaign=resolve(arg),out=resolve(third);mkdirSync(out,{recursive:true});
  let manifest;
  if(existsSync(join(out,'manifest.json')))manifest=read(join(out,'manifest.json'));
  else{
    const all=readFileSync(join(campaign,'completed.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    const tasks=all.filter(r=>r.differences).map(r=>{const job=dirname(join(campaign,r.report)),c=read(join(job,'case.json')),d=read(join(job,'comparison.json')).differences;
      return {index:r.index,version:r.version,caseFile:join(job,'case.json'),caseHash:sha(readFileSync(join(job,'case.json'))),targets:planTargets(c.history,d)};});
    manifest={campaign,tasks,slices:1,stageMs:15000,pathMs:60000,createdAt:new Date().toISOString(),workerHash:sha(readFileSync(here))};save(join(out,'manifest.json'),manifest);
  }
  const results=existsSync(join(out,'results.jsonl'))?readFileSync(join(out,'results.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  report(out,manifest,results,'running');
  const verified=new Set();
  const stopAt=process.argv.includes('--stop-after')?results.length+Number(process.argv[process.argv.indexOf('--stop-after')+1]):Infinity;
  const concurrency=process.argv.includes('--concurrency')?Number(process.argv[process.argv.indexOf('--concurrency')+1]):1;
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>2)throw Error('Concurrency must be 1 or 2');
  manifest.executionSegments??=[];
  manifest.executionSegments.push({startedAt:new Date().toISOString(),startingCompleted:results.length,concurrency,runnerHash:sha(readFileSync(here))});
  save(join(out,'manifest.json'),manifest);
  const pending=manifest.tasks.filter(t=>!results.some(r=>r.index===t.index)).slice(0,stopAt-results.length);
  async function consume(){while(pending.length){
    const task=pending.shift();
    while(freemem()<1100*1024**2)await sleep(2000);
    if(sha(readFileSync(task.caseFile))!==task.caseHash)throw Error('Input changed');
    const job=join(out,'tasks',String(task.index));mkdirSync(job,{recursive:true});
    const cfg={...task,source:join(campaign,'versions',task.version,'source'),slices:manifest.slices,stageMs:manifest.stageMs,pathMs:manifest.pathMs};save(join(job,'job.json'),cfg);
    if(!verified.has(task.version)){
      for(const f of read(join(campaign,'versions',task.version,'source-fingerprint.json')).files)
        if(sha(readFileSync(join(cfg.source,f.path)))!==f.sha256)throw Error('Frozen source changed: '+f.path);
      verified.add(task.version);
    }
    const first=task.index%2?'4':'1',runs={};for(const s of [first,first==='1'?'4':'1'])runs[s]=await child(job,s,cfg);
    const maps=['1','4'].map(s=>new Map(runs[s].points.map(p=>[p.through,p])));
    const comparisons=task.targets.map(t=>{const a=maps[0].get(t.through),b=maps[1].get(t.through);const v=comparePoints(a,b);
      return {...t,...v,evidence1:a?.evidence,evidence4:b?.evidence,evidenceComplete:!!(a&&b&&runs['1'].evidence.some(e=>e.through===t.through)&&runs['4'].evidence.some(e=>e.through===t.through)),oneCoverage:a?.coverage,fourCoverage:b?.coverage};});
    const result={index:task.index,version:task.version,one:runs['1'].status,four:runs['4'].status,comparisons};save(join(job,'comparison.json'),result);
    appendFileSync(join(out,'results.jsonl'),JSON.stringify(result)+'\n');results.push(result);report(out,manifest,results,'running');emit({completed:results.length,total:manifest.tasks.length,index:task.index,one:result.one,four:result.four,differences:comparisons.filter(p=>p.classification==='different').length});
  }}
  await Promise.all(Array.from({length:concurrency},()=>consume()));
  report(out,manifest,results,results.length===manifest.tasks.length?'complete':'checkpoint');
}
if(process.argv[1]&&resolve(process.argv[1])===here)main().catch(e=>{console.error(e);process.exitCode=1});
