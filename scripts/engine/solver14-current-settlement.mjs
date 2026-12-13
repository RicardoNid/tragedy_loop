/** Replay only the recorded problem checkpoints against an immutable current-source snapshot. */
import {readFileSync,writeFileSync,mkdirSync,existsSync,readdirSync,copyFileSync,appendFileSync} from 'node:fs';
import {resolve,join,dirname,relative} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {serialize} from 'node:v8';
import {spawn} from 'node:child_process';
import {freemem} from 'node:os';
import {comparePoints} from './solver14-settlement-rerun.mjs';
const here=fileURLToPath(import.meta.url),root=resolve(dirname(here),'../..');
const read=p=>JSON.parse(readFileSync(p,'utf8')),sha=x=>createHash('sha256').update(x).digest('hex');
const save=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2)),emit=x=>process.stdout.write(JSON.stringify(x)+'\n');
const unzip=p=>JSON.parse(gunzipSync(readFileSync(p)));
function files(dir){return readdirSync(dir,{withFileTypes:true}).flatMap(d=>d.isDirectory()?files(join(dir,d.name)):[join(dir,d.name)]);}
export function searchStop(side,view,paused,slices,elapsed,cfg){
  if(view.status==='contradiction')return 'contradiction';
  if(side==='1'&&view.status==='exact')return 'complete';
  if(side==='1'&&paused)return 'solver-paused';
  if(side==='4'&&!view.coverage.canRefine)return view.coverage.joint?.unknown?'joint-limited':'no-refinable-work';
  if(slices>=cfg.maxSlices)return 'slice-limit';
  if(elapsed>=cfg.stepMs)return 'time-limit';
  return null;
}
function prepare(baseline,out){
  if(existsSync(join(out,'manifest.json')))throw Error('Output already prepared; use run to resume');
  const old=read(join(baseline,'manifest.json')),validation=read(join(baseline,'validation.json'));
  mkdirSync(join(out,'source'),{recursive:true});
  const selected=new Set(['package.json','tsconfig.base.json','pnpm-lock.yaml','pnpm-workspace.yaml']);
  for(const part of ['packages/engine','packages/contracts','packages/content','scripts/engine','scripts/comprehensive'])
    for(const f of files(join(root,part)))if(!f.includes('node_modules')&&!f.includes('dist')&&!f.includes('.tsbuildinfo'))selected.add(relative(root,f));
  // Reuse the installed pnpm-locked dependency, copying it into the snapshot.
  // No network install and no symlink back to mutable workspace source.
  for(const f of files(join(root,'packages/contracts/node_modules/zod')))selected.add(relative(root,f));
  const fingerprint=[];
  for(const p of [...selected].sort()){
    const bytes=readFileSync(join(root,p)),to=join(out,'source',p);mkdirSync(dirname(to),{recursive:true});writeFileSync(to,bytes);
    fingerprint.push({path:p,sha256:sha(bytes)});
  }
  save(join(out,'source-fingerprint.json'),{createdAt:new Date().toISOString(),files:fingerprint});
  const tasks=old.tasks.map(t=>{
    const baselineJob=join(baseline,...(validation.acceptedRetries.includes(t.index)?['retries']:[]),'tasks',String(t.index));
    const a=unzip(join(baselineJob,'solver-1.json.gz')),b=unzip(join(baselineJob,'solver-4.json.gz'));
    return {...t,baselineJob,targets:t.targets.map(target=>{
      const probes=new Map([a,b].flatMap(r=>r.points.filter(p=>p.through===target.through).flatMap(p=>p.probes)).map(p=>[JSON.stringify(p.literals),p.literals]));
      return {...target,probes:[...probes.values()]};
    })};
  });
  const priority=[10187,99,3466,4726,4798,6652,8021,8956,9353,25];
  const rank=t=>priority.includes(t.index)?priority.indexOf(t.index):priority.length;
  tasks.sort((a,b)=>rank(a)-rank(b));
  const manifest={baseline,createdAt:new Date().toISOString(),source:join(out,'source'),sourceHash:sha(JSON.stringify(fingerprint)),runnerHash:sha(readFileSync(here)),
    sourceDescription:'Current workspace snapshot, not the old campaign versions',maxSlices:32,stepMs:1000,probeCalls:8,probeMs:250,probeWork:4096,stageMs:60000,pathMs:300000,tasks};
  save(join(out,'manifest.json'),manifest);emit({prepared:tasks.length,points:tasks.reduce((n,t)=>n+t.targets.length,0),sourceHash:manifest.sourceHash});
}
async function worker(job,side){
  const cfg=read(join(job,'job.json')),c=read(cfg.caseFile),load=p=>import(pathToFileURL(join(cfg.source,p)).href);
  const [{compileOfficial},{completeObservationGroups},common,compiler]=await Promise.all([
    load('packages/content/src/official/compile.ts'),load('packages/contracts/src/game.ts'),load('scripts/engine/solver14-parallel-common.ts'),load('packages/engine/src/solver4/compiler.ts')]);
  const pack=compileOfficial(c.setup.module,c.setup.anniversary),groups=completeObservationGroups(c.history,true);
  const targetMap=new Map(cfg.targets.map(t=>[t.through,t])),max=cfg.targets.at(-1).through;
  for(const t of cfg.targets)if(!groups.some(g=>g.at(-1).sequence===t.through))throw Error('Split settlement');
  for(const mode of cfg.modes??['matched','continued']){
    const timing={},evidence=[];
    const stage=(name,through)=>emit({type:'stage',mode,name,through});
    const measure=(name,through,fn)=>{stage(name,through);const start=performance.now();const result=fn();timing[name]=(timing[name]??0)+performance.now()-start;return result;};
    stage('construct',0);
    const solver=side==='1'?new (await load('packages/engine/src/runtime/knowledge-live.ts')).LiveKnowledge(pack,c.opening,4000):
      new (await load('packages/engine/src/solver4/index.ts')).Solver4(pack,c.opening,'protagonists',{nativeWorkLimit:0});
    let through=0,ordinal=0;
    for(const group of groups){
      const end=group.at(-1).sequence;if(end>max)break;
      measure('append',end,()=>side==='1'?solver.append(group,through,++ordinal):solver.append(group));through=end;
      const target=targetMap.get(end);if(!target)continue;
      let view=solver.snapshot(),slices=0,stop='matched-budget';const start=performance.now();
      measure('refine',end,()=>{
        const limit=mode==='matched'?1:cfg.maxSlices;
        while(slices<limit){
          const reason=searchStop(side,view,side==='1'&&solver.paused,slices,performance.now()-start,{...cfg,maxSlices:limit});
          if(reason){stop=reason;break;}
          if(side==='1'){solver.tick(15,4000);view=solver.snapshot();}else view=solver.refine(128);
          slices++;
        }
        stop=searchStop(side,view,side==='1'&&solver.paused,slices,performance.now()-start,{...cfg,maxSlices:limit})??stop;
      });
      const candidates={};
      if(side==='1'){
        for(const [k,v] of Object.entries(view.identities))candidates['identity:'+k]=v;
        for(const [k,v] of Object.entries(view.culprits))candidates['culprit:'+k]=v;
        for(const type of ['X','Y'])candidates['rule:'+type]=view.rules.filter(n=>pack.plots[n]?.type===type);
      }else for(const [k,v] of Object.entries(view.candidates))candidates[k]=Object.entries(v).filter(([,s])=>s!=='excluded').map(([n])=>n);
      const profiles=side==='1'?solver.profiles:solver.current.profiles;
      const legacyProbes=measure('legacy-probe',end,()=>target.probes.map(literals=>({literals,result:common.jointProbe(profiles,literals,compiler)})));
      const certificates=[];
      const probes=side==='1'?legacyProbes:measure('public-joint-check',end,()=>target.probes.map(literals=>{
        const query=solver.beginJointCheck(literals),begin=performance.now();let answer,calls=0;
        do{answer=query.advance(cfg.probeWork);calls++;}while(!answer.complete&&calls<cfg.probeCalls&&performance.now()-begin<cfg.probeMs);
        certificates.push({literals,answer});
        return {literals,result:{judgment:answer.status,complete:answer.complete,calls,
          certificates:answer.certificates.map(c=>({profile:c.profile,status:c.result.status,reason:c.result.reason,complete:c.result.complete,work:c.result.work}))}};
      }));
      const plots=[...new Set(profiles.filter(p=>p.active).map(p=>JSON.stringify([p.y,[...p.x].sort()])))].sort();
      const coverage=side==='1'?{status:view.status,paused:solver.paused,jointCount:view.jointCount}:view.coverage;
      const point={mode,through:end,kinds:target.kinds,origins:target.origins,inputHash:sha(JSON.stringify(c.history.slice(0,end))),window:group.at(-1),
        candidates,plots,probes,legacyProbes,status:view.status,coverage,slices,stop,
        searchComplete:side==='1'?view.status==='exact':view.coverage.status==='complete'&&view.coverage.exhaustiveSources&&view.coverage.joint?.status==='finished',
        evidence:`${side}-${mode}.v8.gz`};
      emit({type:'point',point});evidence.push({through:end,view,certificates});
    }
    measure('save-evidence',through,()=>{
      const bytes=gzipSync(serialize({mode,points:evidence,inferences:side==='4'?[...solver.inferences.values()]:undefined}),{level:1});
      const file=`${side}-${mode}.v8.gz`;writeFileSync(join(job,file),bytes);emit({type:'evidence',mode,file,sha256:sha(bytes),bytes:bytes.length});
    });
    emit({type:'timing',mode,timing});
  }
  emit({type:'done'});
}
async function child(job,side,cfg){
  const result={side,status:'running',points:[],evidence:[],timings:[]};
  return new Promise(done=>{
    const p=spawn(process.execPath,['--max-old-space-size=1536','--import','tsx',here,'worker',job,side],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
    p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');let buf='',err='',finished=false;const begin=Date.now();let progress=begin;
    p.stdout.on('data',s=>{buf+=s;let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);try{const x=JSON.parse(line);
      if(x.type==='stage'){result.stage=x;progress=Date.now();}if(x.type==='point')result.points.push(x.point);
      if(x.type==='evidence')result.evidence.push(x);if(x.type==='timing')result.timings.push(x);if(x.type==='done')finished=true;
    }catch(e){result.protocolError=String(e);}}});
    p.stderr.on('data',s=>err=(err+s).slice(-6000));p.on('error',e=>result.error=String(e));
    const timer=setInterval(()=>{if(Date.now()-begin>cfg.pathMs||Date.now()-progress>cfg.stageMs){result.status='timeout';p.kill();}},250);
    p.on('close',code=>{clearInterval(timer);if(result.status==='running')result.status=finished&&code===0&&!result.protocolError?'complete':'error';
      result.durationMs=Date.now()-begin;result.stderr=err;result.exitCode=code;writeFileSync(join(job,`solver-${side}.json.gz`),gzipSync(JSON.stringify(result)));done(result);});
  });
}
function comparisons(task,runs){
  const baseline={};for(const side of ['1','4'])baseline[side]=new Map(unzip(join(task.baselineJob,`solver-${side}.json.gz`)).points.map(p=>[p.through,p]));
  return task.targets.map(t=>{
    const modes={};
    for(const mode of ['matched','continued']){
      const a=runs['1'].points.find(p=>p.mode===mode&&p.through===t.through),b=runs['4'].points.find(p=>p.mode===mode&&p.through===t.through);
      modes[mode]={...comparePoints(a,b),oneCoverage:a?.coverage,fourCoverage:b?.coverage,oneStop:a?.stop,fourStop:b?.stop,
        evidenceComplete:['1','4'].every(side=>runs[side].evidence.some(e=>e.mode===mode)),
        beforeAfter1:comparePoints(baseline['1'].get(t.through),a&&{...a,probes:a.legacyProbes}),
        beforeAfter4:comparePoints(baseline['4'].get(t.through),b&&{...b,probes:b.legacyProbes}),
        apiVsLegacy4:b?comparePoints({...b,probes:b.legacyProbes},b):{classification:'missing'},
        probeReasons:b?.probes.filter(p=>p.result.judgment!=='excluded').flatMap(p=>p.result.certificates?.map(c=>c.reason).filter(Boolean)??[])};
    }
    return {through:t.through,kinds:t.kinds,origins:t.origins,old:comparePoints(baseline['1'].get(t.through),baseline['4'].get(t.through)),...modes};
  });
}
function report(out,manifest,results,status){
  const totals={paths:results.length,plannedPaths:manifest.tasks.length,points:0,matched:{},continued:{}};
  for(const r of results)for(const p of r.comparisons){totals.points++;for(const mode of ['matched','continued'])totals[mode][p[mode].classification]=(totals[mode][p[mode].classification]??0)+1;}
  save(join(out,'status.json'),{status,totals,updatedAt:new Date().toISOString()});
  const data=JSON.stringify({status,totals,results}).replaceAll('<','\\u003c');
  writeFileSync(join(out,'index.html'),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>当前版本问题点位重测</title><style>body{font:15px/1.7 system-ui;margin:25px auto;max-width:1400px;padding:0 18px}pre{white-space:pre-wrap;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%;font-size:13px}td,th{padding:8px;border:1px solid #ccd;text-align:left;vertical-align:top}.scroll{overflow:auto}input,select,button{font:inherit;margin:5px;padding:5px}</style><h1>当前版本问题点位重测</h1><p>状态：${status}。仅原604条问题路径及4475个结算检查点。当前源码快照：${manifest.sourceHash.slice(0,16)}。</p><p>两套独立重放：①沿用旧测试每目标最多一次续算，比较版本变化；②从相同开局重新运行，每目标最多${manifest.maxSlices}次／${manifest.stepMs}毫秒续算，另查预算影响。完整公告组处理后比较；不宣称已穷尽隐藏行动。当前4号调用公开联合检查接口，同时保留旧式检查结果以区分接口变化。1号继续使用其原有约束假设检查。</p><p>每条路径每个模式集中保存一次完整证据，避免逐点重复压缩。超时、搜索限制、联合检查未知和结果缺失分别记录。此次仅测试，不修改求解器。人工验收：待人类验收。</p><pre>${JSON.stringify(totals,null,2)}</pre><p><a href="manifest.json">输入与预算</a> · <a href="source-fingerprint.json">实际执行源码指纹</a></p><select id="mode"><option value="matched">同次数续算</option><option value="continued">持续续算</option></select><select id="state"><option value="">全部</option><option value="different">仍有差异</option><option value="same">输出一致</option><option value="missing">结果缺失</option></select><input id="query" placeholder="搜索案例或候选"><button id="prev">上一页</button><button id="next">下一页</button><p id="count"></p><div class="scroll"><table><thead><tr><th>案例／公告</th><th>原比较</th><th>当前比较</th><th>具体结果</th><th>证据</th></tr></thead><tbody id="rows"></tbody></table></div><script id="data" type="application/json">${data}</script><script>const d=JSON.parse(document.getElementById('data').textContent),$=id=>document.getElementById(id),names={same:'一致',different:'有差异',missing:'缺少结果',misaligned:'未对齐'};let page=0;const all=d.results.flatMap(r=>r.comparisons.map(p=>({...p,index:r.index})));function draw(reset=false){if(reset)page=0;const mode=$('mode').value,q=$('query').value.trim();const rows=all.filter(p=>(!$('state').value||p[mode].classification===$('state').value)&&(!q||JSON.stringify(p).includes(q)));page=Math.min(page,Math.max(0,Math.ceil(rows.length/50)-1));$('rows').replaceChildren();for(const p of rows.slice(page*50,page*50+50)){const tr=document.createElement('tr');for(const value of [p.index+' / #'+p.through,names[p.old.classification],names[p[mode].classification]]){const td=document.createElement('td');td.textContent=value;tr.append(td)}const td=document.createElement('td'),details=document.createElement('details'),title=document.createElement('summary'),pre=document.createElement('pre');title.textContent='候选、组合、停止原因和新旧差异';pre.textContent=JSON.stringify(p[mode],null,2);details.append(title,pre);td.append(details);tr.append(td);const linkcell=document.createElement('td'),a=document.createElement('a');a.href='tasks/'+p.index+'/comparison.json';a.textContent='完整明细';linkcell.append(a);tr.append(linkcell);$('rows').append(tr)}$('count').textContent='共 '+rows.length+' 个位置，第 '+(page+1)+' / '+Math.max(1,Math.ceil(rows.length/50))+' 页';$('prev').disabled=page===0;$('next').disabled=(page+1)*50>=rows.length;}for(const id of ['mode','state','query'])$(id).oninput=()=>draw(true);$('prev').onclick=()=>{page--;draw()};$('next').onclick=()=>{page++;draw()};draw();</script></html>`);
}
async function run(out){
  const manifest=read(join(out,'manifest.json'));
  for(const f of read(join(out,'source-fingerprint.json')).files)if(sha(readFileSync(join(manifest.source,f.path)))!==f.sha256)throw Error('Snapshot changed: '+f.path);
  const results=existsSync(join(out,'results.jsonl'))?readFileSync(join(out,'results.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  const workers=process.argv.includes('--workers')?Number(process.argv[process.argv.indexOf('--workers')+1]):2;
  if(!Number.isInteger(workers)||workers<1||workers>4)throw Error('Worker count must be 1 through 4');
  manifest.executionSegments??=[];
  manifest.executionSegments.push({startedAt:new Date().toISOString(),startingCompleted:results.length,workers,pathMs:manifest.pathMs,stageMs:manifest.stageMs,runnerHash:sha(readFileSync(here))});
  save(join(out,'manifest.json'),manifest);
  const n=process.argv.includes('--stop-after')?Number(process.argv[process.argv.indexOf('--stop-after')+1]):Infinity;
  const pending=manifest.tasks.filter(t=>!results.some(r=>r.index===t.index)).slice(0,n);report(out,manifest,results,'running');
  async function consume(){while(pending.length){const task=pending.shift();while(freemem()<1600*1024**2)await new Promise(r=>setTimeout(r,1000));
    if(sha(readFileSync(task.caseFile))!==task.caseHash)throw Error('Input changed');
    const job=join(out,'tasks',String(task.index));mkdirSync(job,{recursive:true});const cfg={...manifest,...task,tasks:undefined};save(join(job,'job.json'),cfg);
    const runs={};for(const side of ['1','4'])runs[side]=await child(job,side,cfg);
    const r={index:task.index,originalVersion:task.version,one:runs['1'].status,four:runs['4'].status,comparisons:comparisons(task,runs)};
    save(join(job,'comparison.json'),r);appendFileSync(join(out,'results.jsonl'),JSON.stringify(r)+'\n');results.push(r);report(out,manifest,results,'running');
    emit({completed:results.length,total:manifest.tasks.length,index:task.index,one:r.one,four:r.four,matched:r.comparisons.filter(p=>p.matched.classification==='different').length,continued:r.comparisons.filter(p=>p.continued.classification==='different').length});
  }}
  await Promise.all(Array.from({length:workers},()=>consume()));report(out,manifest,results,results.length===manifest.tasks.length?'complete':'checkpoint');
}
async function retry(out){
  const manifest=read(join(out,'manifest.json'));
  for(const f of read(join(out,'source-fingerprint.json')).files)if(sha(readFileSync(join(manifest.source,f.path)))!==f.sha256)throw Error('Snapshot changed: '+f.path);
  const results=readFileSync(join(out,'results.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const pending=results.filter(r=>r.comparisons.some(p=>!p.matched.evidenceComplete||!p.continued.evidenceComplete||p.matched.classification==='missing'||p.continued.classification==='missing'));
  manifest.retrySegments??=[];
  manifest.retrySegments.push({startedAt:new Date().toISOString(),paths:pending.map(r=>r.index),workers:4,pathMs:900000,stageMs:120000,runnerHash:sha(readFileSync(here)),note:'Replay only incomplete modes; preserve per-point budgets and completed modes.'});
  save(join(out,'manifest.json'),manifest);
  report(out,manifest,results,'retrying');
  async function consume(){while(pending.length){
    const r=pending.shift(),task=manifest.tasks.find(t=>t.index===r.index),job=join(out,'tasks',String(r.index));
    if(sha(readFileSync(task.caseFile))!==task.caseHash)throw Error('Input changed');
    const runs={};
    for(const side of ['1','4']){
      const file=join(job,`solver-${side}.json.gz`),old=unzip(file);
      const modes=['matched','continued'].filter(m=>!old.evidence.some(e=>e.mode===m)||task.targets.some(t=>!old.points.some(p=>p.mode===m&&p.through===t.through)));
      if(!modes.length){runs[side]=old;continue;}
      const attempt=(old.retryAttempts?.length??0)+1;copyFileSync(file,join(job,`solver-${side}-before-retry-${attempt}.json.gz`));
      const cfg={...manifest,...task,tasks:undefined,modes,pathMs:900000,stageMs:120000};save(join(job,'job.json'),cfg);
      const fresh=await child(job,side,cfg);
      const merged={...fresh,points:[...old.points.filter(p=>!modes.includes(p.mode)),...fresh.points],evidence:[...old.evidence.filter(e=>!modes.includes(e.mode)),...fresh.evidence],timings:[...old.timings.filter(t=>!modes.includes(t.mode)),...fresh.timings],retryAttempts:[...(old.retryAttempts??[]),{attempt,modes,priorStatus:old.status,priorStage:old.stage,priorDurationMs:old.durationMs,status:fresh.status,durationMs:fresh.durationMs}]};
      if(['matched','continued'].every(m=>merged.evidence.some(e=>e.mode===m)&&task.targets.every(t=>merged.points.some(p=>p.mode===m&&p.through===t.through))))merged.status='complete';
      writeFileSync(file,gzipSync(JSON.stringify(merged)));runs[side]=merged;
    }
    const next={...r,one:runs['1'].status,four:runs['4'].status,comparisons:comparisons(task,runs)};
    results[results.findIndex(v=>v.index===r.index)]=next;save(join(job,'comparison.json'),next);
    writeFileSync(join(out,'results.jsonl'),results.map(v=>JSON.stringify(v)).join('\n')+'\n');report(out,manifest,results,'retrying');
    emit({retried:r.index,one:next.one,four:next.four,missing:next.comparisons.filter(p=>p.matched.classification==='missing'||p.continued.classification==='missing').length});
  }}
  await Promise.all(Array.from({length:4},()=>consume()));report(out,manifest,results,'complete');
}
const [mode,a,b]=process.argv.slice(2);
export {child as runIsolatedSide,comparisons as compareTaskRuns,report as writeRunReport};
if(process.argv[1]&&resolve(process.argv[1])===here){
  const promise=mode==='prepare'?Promise.resolve().then(()=>prepare(resolve(a),resolve(b))):mode==='worker'?worker(resolve(a),b):mode==='retry'?retry(resolve(a)):run(resolve(a));
  promise.catch(e=>{console.error(e);process.exitCode=1});
}
