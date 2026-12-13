"""Readable, offline report and artifact validation for current-source replay."""
import gzip
import hashlib
import json
import os
import sys
from collections import Counter
from pathlib import Path

out = Path(sys.argv[1]).resolve()
read = lambda p: json.loads(Path(p).read_text(encoding="utf-8"))
manifest = read(out / "manifest.json")
status = read(out / "status.json")
results = [json.loads(s) for s in (out / "results.jsonl").read_text(encoding="utf-8").splitlines() if s]
tasks = {t["index"]: t for t in manifest["tasks"]}
errors, truth_excluded, rows = [], [], []
counts = {m: Counter() for m in ("old", "matched", "continued")}
transitions = {m: Counter() for m in ("matched", "continued")}
stops = {m: Counter() for m in ("matched", "continued")}
times = {str(s) + "/" + m: Counter() for s in (1, 4) for m in ("matched", "continued")}
path_counts = {m: Counter() for m in ("matched", "continued")}
position_counts = {k: {m: Counter() for m in ("old", "matched", "continued")} for k in ("original", "followup")}
incomplete_runs = []
evidence_files = 0
preserved_modes = 0
if len({r["index"] for r in results}) != len(results):
    errors.append("Duplicate completed path")
for r in results:
    task = tasks[r["index"]]
    case_bytes = Path(task["caseFile"]).read_bytes()
    if hashlib.sha256(case_bytes).hexdigest() != task["caseHash"]:
        errors.append(f"Changed input: {r['index']}")
    case = json.loads(case_bytes)
    setup = case["setup"]
    truths = [("identity:" + c["id"], "因果残片" if setup.get("anniversaryFragment") == c["id"] else c["identity"]) for c in setup["characters"]]
    truths += [("rule:Y", setup["y"])] + [("rule:X", x) for x in setup["x"]]
    truths += [("culprit:" + str(i["day"]), i["culprit"]) for i in setup["incidents"]]
    actual_plot = json.dumps([setup["y"], sorted(setup["x"])], ensure_ascii=False, separators=(",", ":"))
    job = out / "tasks" / str(r["index"])
    points = {}
    for side in ("1", "4"):
        run = json.loads(gzip.decompress((job / f"solver-{side}.json.gz").read_bytes()))
        for attempt in run.get("retryAttempts", []):
            prior = json.loads(gzip.decompress((job / f"solver-{side}-before-retry-{attempt['attempt']}.json.gz").read_bytes()))
            for mode in ("matched", "continued"):
                if mode in attempt["modes"]:
                    continue
                preserved_modes += 1
                for field in ("points", "evidence", "timings"):
                    if [x for x in prior[field] if x["mode"] == mode] != [x for x in run[field] if x["mode"] == mode]:
                        errors.append(f"Retry altered completed mode: {r['index']}/{side}/{mode}/{field}")
        if run["status"] != "complete":
            incomplete_runs.append({"index": r["index"], "side": side, "status": run["status"], "stage": run.get("stage"), "durationMs": run.get("durationMs")})
        points[side] = {(p["mode"], p["through"]): p for p in run["points"]}
        for t in run["timings"]:
            times[side + "/" + t["mode"]].update(t["timing"])
        for e in run["evidence"]:
            evidence_files += 1
            p = job / e["file"]
            if not p.exists() or hashlib.sha256(p.read_bytes()).hexdigest() != e["sha256"]:
                errors.append(f"Evidence checksum: {r['index']}/{e['file']}")
        for p in run["points"]:
            excluded = [key + "=" + value for key, value in truths if key in p["candidates"] and value not in p["candidates"][key]]
            if actual_plot not in p["plots"]:
                excluded.append("actual-plot-combination")
            if excluded:
                truth_excluded.append({"index": r["index"], "side": side, "mode": p["mode"], "through": p["through"], "excluded": excluded})
    if {p["through"] for p in r["comparisons"]} != {p["through"] for p in task["targets"]}:
        errors.append(f"Target set mismatch: {r['index']}")
    for m in ("matched", "continued"):
        classifications = {p[m]["classification"] for p in r["comparisons"]}
        path_counts[m]["different" if "different" in classifications else "same" if classifications == {"same"} else "missing"] += 1
    for p in r["comparisons"]:
        counts["old"][p["old"]["classification"]] += 1
        kind = "original" if "original" in p["kinds"] else "followup"
        for m in ("old", "matched", "continued"):
            position_counts[kind][m][p[m]["classification"]] += 1
        record = next(o for o in case["history"] if o["sequence"] == p["through"])
        if record.get("simultaneousGroup") is not None and p["through"] != record["simultaneousGroup"] + record.get("simultaneousSize", 1) - 1:
            errors.append(f"Split settlement: {r['index']}/{p['through']}")
        for m in ("matched", "continued"):
            q = p[m]
            counts[m][q["classification"]] += 1
            counts[m]["evidenceIncomplete"] += not q["evidenceComplete"]
            transitions[m][p["old"]["classification"] + "→" + q["classification"]] += 1
            stops[m]["4:" + str(q.get("fourStop"))] += 1
            stops[m]["1:" + str(q.get("oneStop"))] += 1
            a, b = points["1"].get((m, p["through"])), points["4"].get((m, p["through"]))
            if a and b and a["inputHash"] != b["inputHash"]:
                errors.append(f"Input mismatch: {r['index']}/{m}/{p['through']}")
        rows.append({**p, "index": r["index"], "record": record,
                     "input": os.path.relpath(task["caseFile"], out).replace("\\", "/")})
fingerprint = read(out / "source-fingerprint.json")
for f in fingerprint["files"]:
    if hashlib.sha256((Path(manifest["source"]) / f["path"]).read_bytes()).hexdigest() != f["sha256"]:
        errors.append("Changed snapshot file: " + f["path"])
summary = {"status": status["status"], "paths": len(results), "plannedPaths": len(tasks), "points": len(rows),
           "counts": {k: dict(v) for k, v in counts.items()}, "pathCounts": {k: dict(v) for k, v in path_counts.items()},
           "transitions": {k: dict(v) for k, v in transitions.items()}, "stops": {k: dict(v) for k, v in stops.items()},
           "positionCounts": {k: {m: dict(v) for m, v in modes.items()} for k, modes in position_counts.items()}, "incompleteRuns": incomplete_runs,
           "timingMs": {k: dict(v) for k, v in times.items()}, "checkedEvidenceFiles": evidence_files, "preservedModesChecked": preserved_modes,
           "truthExcluded": truth_excluded, "errors": errors, "sourceHash": manifest["sourceHash"],
           "humanAcceptance": "待人类验收", "scope": "Observed candidate and sampled joint-query comparison; not exhaustive hidden-history certification"}
summary["priorityCases"] = [{"index": r["index"], "modes": {m: {"differentAt": [p["through"] for p in r["comparisons"] if p[m]["classification"] == "different"], "missingAt": [p["through"] for p in r["comparisons"] if p[m]["classification"] == "missing"]} for m in ("matched", "continued")}} for r in results if r["index"] in (99, 3466, 4726, 4798, 6652, 8021, 8956, 9353, 10187)]
summary["independentChecks"] = {}
summary["workspaceDrift"] = read(out / "workspace-drift.json") if (out / "workspace-drift.json").exists() else None
for name in ("input-validation", "forward-validation", "joint-proof-validation"):
    path = out / (name + ".json")
    if path.exists():
        check = read(path)
        if check["sourceHash"] != manifest["sourceHash"]:
            errors.append("Validation source mismatch: " + name)
        summary["independentChecks"][name] = {k: (len(v) if isinstance(v, list) else v) for k, v in check.items() if k not in ("checks", "evidenceChecks", "occurrences", "results")}
(out / "validation.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
payload = json.dumps({"summary": summary, "rows": rows}, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
template = r'''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>当前版本问题点位重测结果</title>
<style>body{font:16px/1.7 system-ui;max-width:1450px;margin:26px auto;padding:0 18px;color:#182535}table{border-collapse:collapse;width:100%;font-size:14px}th,td{padding:9px;border:1px solid #ccd5df;text-align:left;vertical-align:top}.scroll{overflow:auto}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 system-ui}input,button,select{font:inherit;padding:6px;margin:4px}.note{background:#eef5fb;padding:14px}a{color:#175ba3}</style>
<h1>当前版本问题点位重测结果</h1><p id="status"></p><div class="note">使用本次开始时保存的当前源码快照，只重放原问题位置及其后续完整结算，不改求解器。两种方式从开局独立运行：同次数续算用于与旧测试对照；持续续算用于观察增加计算后的变化。两者不互相污染。</div>
<p id="drift"></p><p><a href="workspace-drift.json">交付时工作区与受测源码的差异</a></p>
<h2>结果</h2><div class="scroll"><table><thead><tr><th>版本与方式</th><th>输出一致</th><th>仍有差异</th><th>结果缺失</th><th>证据不全</th></tr></thead><tbody id="totals"></tbody></table></div><p id="paths"></p><p id="transition"></p>
<p>“一致”不等于所有解都已穷尽；“有差异”也不自动证明某方错误。当前4号使用公开联合检查接口，同时记录旧式检查结果。新旧对照使用旧式检查口径，接口差异另列。完整结算公告组处理完成后才比较；较早的规则触发窗口与实际检查位置分别对待。</p>
<p>“证据不全”是额外标记：部分点位已有候选输出，但整轮完整依据尚未保存。该列与前三列有重叠，不能相加。</p>
<p>同次数续算：每目标最多一次，1号15毫秒／4000工作量，4号128工作量；持续续算：每目标最多32次或约1000毫秒，求解器内部硬限制仍保留。联合查询每次最多4096工作量，最多8次调用或约250毫秒；达到限制仍记为未确定。原生推理调用不可抢占，因此时间上限是协作式检查，不保证单次调用耗时。初次单进程限时每阶段60秒、每路径300秒。</p>
<p id="validation"></p><p><a href="manifest.json">源码与输入清单</a> · <a href="validation.json">完整统计和检查记录</a> · <a href="forward-validation.json">当前正向回放核对</a> · <a href="index.html">报告入口</a></p>
<p id="independent"></p><p><a href="input-validation.json">输入合法性</a> · <a href="joint-proof-validation.json">联合排除证明复核</a></p>
<p>为避免整条长路径过早中断，后半程将进程总等待上限从5分钟延长至10分钟；常规补测只重放缺失的一轮，总等待上限15分钟，个别隔离补测上限30分钟。逐点续算和联合查询预算均不变。不同执行批次与补测记录见清单。</p>
<h2>此前重点讨论的路径</h2><p>下表列出整条路径仍有差异的检查位置；同一路径的不同位置可能属于不同问题。4798 的原联合问题在 #172，当前剩余差异在较早的 #81，不能混为一项。</p><div class="scroll"><table><thead><tr><th>路径</th><th>同次数续算</th><th>持续续算</th></tr></thead><tbody id="priority"></tbody></table></div>
<p>10187：旧测试首次记录差异在 #169；本次保存的相关联合分支排除证明产生于第2轮第3天事件窗口结束时（#163），原比较位置 #169—#179 两轮均一致。较早的推理依据时点与首次检查位置分别记录，不能互相替代。证明见联合排除复核记录中的 inference:3287。</p>
<h2>全部问题位置</h2><select id="mode"><option value="matched">同次数续算</option><option value="continued">持续续算</option></select><select id="state"><option value="">全部</option><option value="different">仍有差异</option><option value="same">输出一致</option><option value="missing">结果缺失</option></select><input id="query" placeholder="搜索案例或候选"><button id="prev">上一页</button><button id="next">下一页</button><p id="count"></p><div class="scroll"><table><thead><tr><th>案例／公告</th><th>旧版→当前</th><th>当前差异</th><th>停止原因</th><th>证据</th></tr></thead><tbody id="rows"></tbody></table></div><p>页面自动检查另见检查记录；人工验收：待人类验收。</p>
<script id="data" type="application/json">__DATA__</script><script>
const d=JSON.parse(document.getElementById('data').textContent),s=d.summary,$=id=>document.getElementById(id),names={same:'一致',different:'有差异',missing:'缺少结果',misaligned:'未对齐'};
const stopNames={'time-limit':'达到本次续算时间上限','slice-limit':'达到本次续算次数上限','solver-paused':'求解器内部暂停','complete':'搜索完成','joint-limited':'联合检查达到内部限制','no-refinable-work':'没有可继续的工作','contradiction':'已发现整体矛盾'};
const key=k=>k.startsWith('identity:')?'角色'+k.slice(9)+'的身份':k.startsWith('culprit:')?'事件'+k.slice(8)+'的犯人':k==='rule:X'?'副线':k==='rule:Y'?'主线':k;
const plot=p=>{const v=JSON.parse(p);return '主线「'+v[0]+'」＋副线「'+v[1].join('、')+'」'};
const judgment=v=>v==='excluded'?'排除':v==='not-ruled-out'?'暂未排除':v||'缺少结果';
$('drift').textContent=s.workspaceDrift?.changed.length?'版本边界：交付检查发现工作区有 '+s.workspaceDrift.changed.length+' 个既有规则内核文件与受测快照不同：'+s.workspaceDrift.changed.map(x=>x.path).join('、')+'。本报告没有覆盖测试开始后的这些改动。':'受测源码与已检查的工作区规则内核文件一致。';
const checks=s.independentChecks,iv=checks['input-validation'],fv=checks['forward-validation'],jv=checks['joint-proof-validation'];$('independent').textContent=[iv?'输入合法性：'+iv.checked+'条，异常'+iv.invalid+'条':'',fv?'正向公开记录重放：'+fv.checked+'条，不一致'+fv.mismatches+'条':'',jv?'联合排除证明：覆盖'+jv.paths+'条路径，'+jv.uniqueProofs+'份不同证明，复核失败'+jv.failures+'份':''].filter(Boolean).join('。')+'。证明复核不等于隐藏行动已全部穷尽。';
for(const c of s.priorityCases){const tr=document.createElement('tr');for(const value of [c.index,...['matched','continued'].map(m=>{const v=c.modes[m];return (v.differentAt.length?'仍有差异：#'+v.differentAt.join('、#'):'所测位置一致')+(v.missingAt.length?'；缺少结果：#'+v.missingAt.join('、#'):'')})]){const td=document.createElement('td');td.textContent=value;tr.append(td)}$('priority').append(tr)}
$('status').textContent=(s.status==='complete'?'已完成':'运行中，阶段结果')+'：'+s.paths+' / '+s.plannedPaths+' 条路径，'+s.points+' 个检查位置。源码 '+s.sourceHash.slice(0,16)+'。';
for(const [m,label]of [['old','旧冻结版本'],['matched','当前：同次数续算'],['continued','当前：持续续算']]){const tr=document.createElement('tr');for(const x of [label,s.counts[m].same||0,s.counts[m].different||0,s.counts[m].missing||0,s.counts[m].evidenceIncomplete||0]){const td=document.createElement('td');td.textContent=x;tr.append(td)}$('totals').append(tr)}
$('paths').textContent='仍有差异的路径：同次数续算 '+(s.pathCounts.matched.different||0)+' 条，持续续算 '+(s.pathCounts.continued.different||0)+' 条。';
$('transition').textContent='旧差异变为一致：同次数续算 '+(s.transitions.matched['different→same']||0)+' 处，持续续算 '+(s.transitions.continued['different→same']||0)+' 处。原来一致而现在不同：分别 '+(s.transitions.matched['same→different']||0)+' / '+(s.transitions.continued['same→different']||0)+' 处。';
$('validation').textContent='已校验证据 '+s.checkedEvidenceFiles+' 份；输入／结算组／文件检查异常 '+s.errors.length+' 项；已知真实剧本的单项或主副线组合被排除记录 '+s.truthExcluded.length+' 条（不等于所有联合关系均已验证）。';
let page=0;function draw(reset=false){if(reset)page=0;const mode=$('mode').value,q=$('query').value.trim(),filtered=d.rows.filter(p=>(!$('state').value||p[mode].classification===$('state').value)&&(!q||JSON.stringify(p).includes(q)));page=Math.min(page,Math.max(0,Math.ceil(filtered.length/50)-1));$('rows').replaceChildren();for(const p of filtered.slice(page*50,page*50+50)){const v=p[mode],tr=document.createElement('tr'),cell=text=>{const td=document.createElement('td');td.textContent=text;tr.append(td);return td};cell(p.index+' / #'+p.through+'（'+(p.kinds.includes('original')?'原问题':'后续结算')+'）');cell(names[p.old.classification]+' → '+names[v.classification]);const lines=[];for(const x of v.differences||[])lines.push(key(x.key)+'：仅1号保留 '+(x.only1?.join('、')||'无')+'；仅4号保留 '+(x.only4?.join('、')||'无'));for(const side of ['only1','only4'])for(const x of v.plots?.[side]||[])lines.push('仅'+(side==='only1'?'1':'4')+'号保留 '+plot(x));for(const j of v.joint||[])lines.push(j.literals.map(l=>key(l.key)+(l.negated?'不是':'为')+'「'+l.value+'」').join('，并且')+'：1号'+judgment(j.one?.judgment)+'；4号'+judgment(j.four?.judgment));const details=cell(lines.join('\n')||(v.classification==='same'?'所比较的候选和联合假设一致':'未取得完整结果'));details.style.whiteSpace='pre-wrap';const stop=cell('1号：'+(stopNames[v.oneStop]||v.oneStop||'缺失')+'；4号：'+(stopNames[v.fourStop]||v.fourStop||'缺失'));const more=document.createElement('details'),title=document.createElement('summary'),pre=document.createElement('pre');title.textContent='搜索状态、新旧变化与接口差异';pre.textContent=JSON.stringify(v,null,2);more.append(title,pre);stop.append(more);const links=cell(v.evidenceComplete?'双方证据完整':'证据不全');for(const [href,label]of [['tasks/'+p.index+'/comparison.json','完整明细'],[p.input,'原始输入']]){const a=document.createElement('a');a.href=href;a.textContent=label;links.append(document.createElement('br'),a)}$('rows').append(tr)}$('count').textContent='共 '+filtered.length+' 个位置，第 '+(page+1)+' / '+Math.max(1,Math.ceil(filtered.length/50))+' 页';$('prev').disabled=page===0;$('next').disabled=(page+1)*50>=filtered.length;}for(const id of ['mode','state','query'])$(id).oninput=()=>draw(true);$('prev').onclick=()=>{page--;draw()};$('next').onclick=()=>{page++;draw()};draw();
</script></html>'''
(out / "review.html").write_text(template.replace("__DATA__", payload), encoding="utf-8")
print(json.dumps({k: v for k, v in summary.items() if k not in ("truthExcluded", "timingMs", "stops")}, ensure_ascii=False))
print("Known-truth exclusion records:", len(truth_excluded))
