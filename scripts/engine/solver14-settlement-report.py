"""Build a self-contained, readable report for the targeted settlement replay."""
import argparse
from collections import Counter
import gzip
import hashlib
import json
import os
from pathlib import Path


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def build(out):
    manifest = read(out / "manifest.json")
    status = read(out / "status.json")
    results = [json.loads(s) for s in (out / "results.jsonl").read_text(encoding="utf-8").splitlines() if s]
    tasks = {t["index"]: t for t in manifest["tasks"]}
    retry_path = out / "retries"
    accepted_retries = {}
    if (retry_path / "status.json").exists() and read(retry_path / "status.json")["status"] != "complete":
        status["status"] = "retry-running"
    if (retry_path / "results.jsonl").exists():
        for line in (retry_path / "results.jsonl").read_text(encoding="utf-8").splitlines():
            retry = json.loads(line)
            expected = {t["through"] for t in tasks[retry["index"]]["targets"]}
            if {p["through"] for p in retry["comparisons"]} == expected and all(p["classification"] in ("same", "different") and p["evidenceComplete"] for p in retry["comparisons"]):
                accepted_retries[retry["index"]] = retry
    results = [accepted_retries.get(r["index"], r) for r in results]
    counts = {"original": Counter(), "followup": Counter()}
    changes = Counter()
    errors, rows = [], []
    path_states = Counter()
    process_states = Counter()
    evidence_count = 0
    for result in results:
        index = result["index"]
        task = tasks[index]
        job = (retry_path if index in accepted_retries else out) / "tasks" / str(index)
        casefile = Path(task["caseFile"])
        if hashlib.sha256(casefile.read_bytes()).hexdigest() != task["caseHash"]:
            errors.append(f"输入改变：{index}")
        case = read(casefile)
        old = read(casefile.parent / "comparison.json")["differences"]
        runs, points = {}, {}
        for side in ("1", "4"):
            runs[side] = json.loads(gzip.decompress((job / f"solver-{side}.json.gz").read_bytes()))
            points[side] = {p["through"]: p for p in runs[side]["points"]}
            process_states[f"求解器{side}:{runs[side]['status']}"] += 1
            for evidence in runs[side]["evidence"]:
                evidence_count += 1
                file = job / evidence["file"]
                if not file.exists() or hashlib.sha256(file.read_bytes()).hexdigest() != evidence["sha256"]:
                    errors.append(f"证据缺失或校验不符：{index}/{evidence['file']}")
        classes = {p["classification"] for p in result["comparisons"]}
        path_states["仍有差异" if "different" in classes else "结果不全" if classes != {"same"} else "全部输出一致"] += 1
        for p in result["comparisons"]:
            through = p["through"]
            kind = "original" if "original" in p["kinds"] else "followup"
            counts[kind][p["classification"]] += 1
            a, b = points["1"].get(through), points["4"].get(through)
            if a and b and (a["inputHash"] != b["inputHash"] or a["through"] != b["through"]):
                errors.append(f"对齐失败：{index}/{through}")
            record = next(o for o in case["history"] if o["sequence"] == through)
            if record.get("simultaneousGroup") is not None and through != record["simultaneousGroup"] + record.get("simultaneousSize", 1) - 1:
                errors.append(f"拆分同时结算组：{index}/{through}")
            resolutions = Counter()
            old_values = {(d["key"], value) for oldp in old if oldp["through"] == through for d in oldp["marginals"] for value in d.get("only1", []) + d.get("only4", [])}
            for key, value in old_values:
                if not a or not b:
                    label = "结果缺失"
                else:
                    av, bv = value in a["candidates"].get(key, []), value in b["candidates"].get(key, [])
                    label = "双方仍都保留" if av and bv else "双方都已排除" if not av and not bv else "仍一方保留一方排除"
                resolutions[label] += 1
                changes[label] += 1
            rows.append({"index": index, "version": result["version"], "through": through,
                         "kind": kind, "state": p["classification"], "differences": p.get("differences", []),
                         "plots": p.get("plots", {}), "joint": p.get("joint", []),
                         "search": bool(p.get("bothSearchComplete")), "evidence": p.get("evidenceComplete", False),
                         "old": dict(resolutions), "record": record,
                         "detail": os.path.relpath(job / "comparison.json", out).replace("\\", "/"),
                         "input": os.path.relpath(casefile, out).replace("\\", "/")})
    summary = {"runStatus": status["status"], "completedPaths": len(results), "plannedPaths": len(tasks),
               "original": dict(counts["original"]), "followup": dict(counts["followup"]),
               "paths": dict(path_states), "oldCandidateOutcomes": dict(changes),
               "processes": dict(process_states), "checkedEvidenceFiles": evidence_count,
               "evidenceIncompletePoints": sum(not r["evidence"] for r in rows),
               "alignedPoints": sum(r["state"] not in ("missing", "misaligned") for r in rows),
               "searchCompleteDifferent": sum(r["search"] and r["state"] == "different" for r in rows),
               "acceptedRetries": sorted(accepted_retries),
               "errors": errors, "humanAcceptance": "待人类验收"}
    (out / "validation.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    payload = json.dumps({"summary": summary, "rows": rows}, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    page = TEMPLATE.replace("__DATA__", payload)
    (out / "review.html").write_text(page, encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False))


def prepare_retries(out):
    manifest = read(out / "manifest.json")
    results = [json.loads(s) for s in (out / "results.jsonl").read_text(encoding="utf-8").splitlines() if s]
    if len(results) != len(manifest["tasks"]):
        raise ValueError("Complete the initial problem-point pass before preparing retries")
    failed = {r["index"] for r in results if any(p["classification"] not in ("same", "different") or not p["evidenceComplete"] for p in r["comparisons"])}
    target = out / "retries"
    target.mkdir(exist_ok=True)
    if (target / "manifest.json").exists():
        raise ValueError("Retry manifest already exists; resume it without replacing evidence")
    retry = {k: v for k, v in manifest.items() if k not in ("tasks", "executionSegments")}
    retry.update(tasks=[t for t in manifest["tasks"] if t["index"] in failed], stageMs=45000, pathMs=240000,
                 reason="Only missing outputs or missing evidence; same original target schedule and per-target computation budget, extended process wall-clock allowance",
                 parentManifest="../manifest.json")
    runner = Path(__file__).with_name("solver14-settlement-rerun.mjs")
    retry["workerHash"] = hashlib.sha256(runner.read_bytes()).hexdigest()
    (target / "manifest.json").write_text(json.dumps(retry, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"retryPaths": len(failed), "indices": sorted(failed)}, ensure_ascii=False))


TEMPLATE = r'''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>问题点位结算对齐重测结果</title><style>body{font:16px/1.7 system-ui;margin:28px auto;padding:0 20px;max-width:1400px;color:#182535}h1{font-size:28px}.notice{background:#edf4fb;padding:16px;border-left:4px solid #3474ac}select,input,button{font:inherit;padding:7px;margin:4px}table{border-collapse:collapse;width:100%;font-size:14px}td,th{text-align:left;vertical-align:top;border:1px solid #ccd5df;padding:9px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 system-ui}.scroll{overflow-x:auto}summary{cursor:pointer}a{color:#175ba3}.diff{color:#9e2a24}.same{color:#246342}</style>
<h1>问题点位结算对齐重测结果</h1><p id="status"></p>
<div class="notice">仅重测原来有差异的位置和它们引起的后续结算。双方收到相同的公开记录，完整的一组同时结算公告处理完后才比较。使用原测试的冻结版本；本次没有修改求解器。<br>“输出一致”不代表问题已修复：双方也可能都暂时保留了不能成立的候选。“仍有差异”表示输出不同，是否属于规则错误还需逐项判定。处理完结算公告与穷尽所有隐藏行动是两回事。</div>
<h2>重测统计</h2><div class="scroll"><table><thead><tr><th>范围</th><th>输出一致</th><th>仍有差异</th><th>结果缺失</th><th>输入未对齐</th></tr></thead><tbody id="totals"></tbody></table></div>
<p id="paths"></p><p id="old"></p><p id="checks"></p>
<p>比较身份、规则、犯人候选，主副线组合，以及原测试抽取的联合假设；未穷尽任意组合。每个目标位置最多额外续算一次（1号15毫秒／4000步，4号128工作量），不是无预算限制的搜索，也不是实际界面调度测试。单过程阶段限时15秒、路径限时60秒、堆上限768MiB。后续位置比较至首个未中断的窗口闭合，新公告带来的排除不能倒算成较早位置已经排除。</p>
<p id="retries"></p>
<p>下表公告编号是此次实际检查的位置，不自动代表规则最早应触发的位置；判断遗漏规则时，仍须另查较早的规则窗口。此次只做结算对齐重测，不把新发现的输出差异直接定性为已确认的规则错误。</p>
<p><a href="manifest.json">原输入与冻结版本</a> · <a href="validation.json">检查记录</a> · <a href="results.jsonl">完整结果</a> · <a href="index.html">运行器原始总览</a></p>
<h2>全部位置</h2><label>结果<select id="state"><option value="">全部</option><option value="different">仍有差异</option><option value="same">输出一致</option><option value="missing">结果缺失</option></select></label><label>范围<select id="kind"><option value="">全部</option><option value="original">原问题位置</option><option value="followup">后续结算位置</option></select></label><input id="query" placeholder="搜索案例、角色或候选"><button id="prev">上一页</button><button id="next">下一页</button><p id="count"></p>
<div class="scroll"><table><thead><tr><th>案例 / 公告位置</th><th>结算位置</th><th>比较结果</th><th>具体差异与原候选去向</th><th>证据</th></tr></thead><tbody id="rows"></tbody></table></div>
<p>GUI自动检查另见检查记录；人工验收：待人类验收。</p>
<script id="data" type="application/json">__DATA__</script><script>
const data=JSON.parse(document.getElementById('data').textContent),s=data.summary,$=id=>document.getElementById(id);
const phases={'briefing':'说明','discussion':'讨论','loop-start':'轮回开始','day-start':'一天开始','mastermind-cards':'剧作家出牌','protagonist-cards':'主人公出牌','card-resolution':'行动牌结算','mastermind-abilities':'剧作家能力','protagonist-abilities':'主人公能力','incident':'事件','captain-change':'队长变更','day-end':'一天结束','loop-end':'轮回结束','final-guess':'最终猜测','finished':'游戏结束'};
const names={same:'输出一致',different:'仍有差异',missing:'结果缺失',misaligned:'输入未对齐'};
const keyLabel=k=>k.startsWith('identity:')?'角色 '+k.slice(9)+' 的身份':k.startsWith('culprit:')?'事件 '+k.slice(8)+' 的犯人':k==='rule:X'?'副线候选':k==='rule:Y'?'主线候选':k;
const plotLabel=p=>{try{const v=JSON.parse(p);return '主线「'+v[0]+'」＋副线「'+v[1].join('、')+'」'}catch{return p}};
const judgment=j=>({'excluded':'排除','not-ruled-out':'暂未排除'}[j]||j||'缺少结果');
const jointLabel=j=>j.literals.map(l=>keyLabel(l.key)+(l.negated?'不是':'为')+'「'+l.value+'」').join('，并且')+'：1号'+judgment(j.one?.judgment)+'，4号'+judgment(j.four?.judgment);
const fmt=o=>Object.entries(o).map(([k,v])=>k+' '+v).join('；');
$('status').textContent=(s.runStatus==='complete'?'已完成':'尚在运行，仅阶段结果')+'：'+s.completedPaths+' / '+s.plannedPaths+' 条问题路径。';
for(const [key,label] of [['original','原问题位置'],['followup','后续结算位置']]){const tr=document.createElement('tr');for(const v of [label,...['same','different','missing','misaligned'].map(k=>s[key][k]||0)]){const td=document.createElement('td');td.textContent=v;tr.append(td)}$('totals').append(tr)}
$('paths').textContent='按问题路径统计：'+fmt(s.paths)+'。';
$('old').textContent='原来有分歧的单个候选，这次的去向（按案例、公告、字段、候选去重）：'+fmt(s.oldCandidateOutcomes)+'。双方都保留不能说明原问题解决。';
$('checks').textContent='已校验证据文件 '+s.checkedEvidenceFiles+' 份；证据不全位置 '+s.evidenceIncompletePoints+' 个；双方搜索均完成但仍不同 '+s.searchCompleteDifferent+' 个。检查异常 '+s.errors.length+' 项。';
$('retries').textContent=s.acceptedRetries.length?'有 '+s.acceptedRetries.length+' 条路径因初次输出或证据不全而补测完成，本页使用其完整补测结果。补测仅放宽进程等待时间到每阶段45秒、每路径240秒，单个目标的计算预算不变。初次结果仍保留在运行器原始总览；每行明细指向实际采用的那次结果。':'当前统计未采用补测替换结果。';
let page=0,filtered=[];const size=60;
function draw(reset=false){if(reset)page=0;const q=$('query').value.trim().toLowerCase();filtered=data.rows.filter(r=>(!$('state').value||r.state===$('state').value)&&(!$('kind').value||r.kind===$('kind').value)&&(!q||JSON.stringify(r).toLowerCase().includes(q)));page=Math.min(page,Math.max(0,Math.ceil(filtered.length/size)-1));$('rows').replaceChildren();
for(const r of filtered.slice(page*size,(page+1)*size)){const tr=document.createElement('tr');const cell=t=>{const td=document.createElement('td');td.textContent=t;tr.append(td);return td};cell(r.index+' / #'+r.through+' ('+r.version+')');cell((r.kind==='original'?'原问题位置':'后续结算位置')+'：第'+r.record.loop+'轮第'+r.record.day+'天，'+(phases[r.record.phase]||r.record.phase));const st=cell(names[r.state]+'；'+(r.search?'双方单项搜索完成':'仍有搜索未完成'));st.className=r.state==='different'?'diff':'same';
const details=cell('');const lines=[];for(const d of r.differences){lines.push(keyLabel(d.key)+'：'+(d.unavailable?'一方缺少该字段':('仅1号保留 '+(d.only1.join('、')||'无')+'；仅4号保留 '+(d.only4.join('、')||'无'))))}if(r.plots.only1?.length||r.plots.only4?.length)lines.push('主副线组合：仅1号保留 '+(r.plots.only1.map(plotLabel).join('；')||'无')+'；仅4号保留 '+(r.plots.only4.map(plotLabel).join('；')||'无'));if(r.joint.length)lines.push('联合假设差异：'+r.joint.map(jointLabel).join('；'));if(Object.keys(r.old).length)lines.push('原分歧候选：'+fmt(r.old));if(!lines.length)lines.push(r.state==='same'?'本位置所比较的候选及联合假设输出一致。':'本位置未取得可完整比较的双方结果。');const pre=document.createElement('pre');pre.textContent=lines.join('\n');details.append(pre);const more=document.createElement('details'),label=document.createElement('summary'),raw=document.createElement('pre');label.textContent='查看这一结算公告';raw.textContent=JSON.stringify(r.record,null,2);more.append(label,raw);details.append(more);
const links=cell(r.evidence?'双方证据完整 ':'证据不全 ');for(const [url,text]of [[r.detail,'对比明细'],[r.input,'公开记录与原案例']]){const a=document.createElement('a');a.href=url;a.textContent=text;links.append(a,document.createElement('br'))}$('rows').append(tr)}$('count').textContent='共 '+filtered.length+' 个位置，第 '+(page+1)+' / '+Math.max(1,Math.ceil(filtered.length/size))+' 页';$('prev').disabled=page===0;$('next').disabled=(page+1)*size>=filtered.length;}
for(const id of ['state','kind','query'])$(id).addEventListener('input',()=>draw(true));$('prev').onclick=()=>{page--;draw()};$('next').onclick=()=>{page++;draw()};draw();
</script></html>'''


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--prepare-retries", action="store_true")
    args = parser.parse_args()
    (prepare_retries if args.prepare_retries else build)(args.output.resolve())
