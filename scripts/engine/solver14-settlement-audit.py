"""Reclassify saved comparisons without treating partial work as a settled answer.

Read-only toward campaign evidence. Window closures are tracked separately from
command returns and solver completion; they do not certify every internal step.
"""
import argparse
import gzip
import hashlib
import html
import json
from collections import Counter
from pathlib import Path


def read(path):
    raw = path.read_bytes()
    return json.loads(gzip.decompress(raw) if path.suffix == '.gz' else raw)


def delta(a, b):
    if a is None or b is None:
        return None
    fields = {k for k in set(a['candidates']) | set(b['candidates'])
              if k.startswith(('identity:', 'rule:', 'culprit:'))}
    return [k for k in sorted(fields)
            if set(a['candidates'].get(k, [])) != set(b['candidates'].get(k, []))]


def group_complete(history, through):
    if through == 0:
        return True
    if through < 0 or through > len(history):
        return False
    last = history[through - 1]
    start = last.get('simultaneousGroup')
    size = last.get('simultaneousSize')
    if start is None:
        return size in (None, 1)
    if size is None:
        return through < len(history) and history[through].get('simultaneousGroup') != start
    return start + size - 1 == last['sequence']


def readiness(a, b):
    if a is None or b is None:
        return '缺失快照'
    if (a['batch'], a['through'], a['refined']) != (b['batch'], b['through'], b['refined']):
        return '输入位置不同'
    if not a['refined']:
        return '续算前快照'
    if a.get('status') == 'unsupported' or b.get('status') == 'unsupported':
        return '不支持'
    # paused is a resource/scheduling state, not a completion certificate.
    if a.get('status') != 'exact':
        return '1号尚未完成'
    coverage = b.get('coverage', {})
    if coverage.get('status') != 'complete' or not coverage.get('exhaustiveSources'):
        return '4号尚未完成'
    return '双方单项核验完成'


def run(campaign, output):
    raw = (campaign / 'completed.jsonl').read_bytes()
    records = [json.loads(line) for line in raw.splitlines() if line]
    details = []
    counts = Counter()
    for r in records:
        if not r['differences']:
            continue
        job = (campaign / r['report']).parent
        comparison = read(job / 'comparison.json')
        case = read(job / 'case.json')
        history = case['history']
        runs = [read(job / f'solver-{s}.json.gz') for s in (1, 4)]
        maps = [{(p['batch'], p['refined']): p for p in run['points']} for run in runs]
        boundaries = [read(job / f'boundaries-{s}.json') for s in (1, 4)]
        assert boundaries[0] == boundaries[1], f'Boundary mismatch: {r["index"]}'
        closes = [o for o in history if o.get('completion', {}).get('scope') == 'window'
                  and not o['completion'].get('interrupted')]
        for d in comparison['differences']:
            key = (d['batch'], True)
            a, b = [m.get(key) for m in maps]
            change = delta(a, b)
            ready = readiness(a, b)
            counts['原差异检查点'] += 1
            counts['原单项差异检查点'] += bool(d['marginals'])
            counts['原续算前差异'] += not d['refined']
            vanished = bool(d['marginals']) and not d['refined'] and change == []
            counts['同输入续算后单项差异消失'] += vanished
            counts['同输入续算后仍有单项差异'] += bool(change)
            counts['续算后快照缺失'] += change is None
            counts[ready] += 1
            # Follow-up rows are explicitly later evidence, never substituted for
            # the original prefix as if it were just extra computation.
            close = next((o for o in closes if o['sequence'] >= d['through']), None)
            follow = None
            if close:
                candidates = sorted((p for p in maps[0].values()
                                     if p['refined'] and p['through'] >= close['sequence']),
                                    key=lambda p: (p['through'], p['batch']))
                if candidates:
                    later = candidates[0]
                    other = maps[1].get((later['batch'], True))
                    follow = {'batch': later['batch'], 'through': later['through'],
                              'newEvidence': later['through'] > d['through'],
                              'fields': delta(later, other),
                              'readiness': readiness(later, other)}
            details.append({'task': r['index'], 'module': r['module'], 'version': r['version'],
                            'batch': d['batch'], 'from': d['from'], 'through': d['through'],
                            'simultaneousGroupComplete': group_complete(history, d['through']),
                            'refined': d['refined'], 'originalMarginals': d['marginals'],
                            'sameInputAfterRefineFields': change,
                            'sameInputReadiness': ready,
                            'oneCoverage': a.get('coverage') if a else None,
                            'fourCoverage': b.get('coverage') if b else None,
                            'firstSubsequentWindowClosure': close,
                            'followUp': follow, 'report': r['report'],
                            'stepCompletion': '有同时结算公告组；旧快照按命令返回保存，未逐组保存双方快照及连锁对应关系',
                            'joint': d['joint'], 'plotBranches': d['plotBranches']})
    assert len(details) == sum(r['differences'] for r in records)
    assert (campaign / 'completed.jsonl').read_bytes() == raw, 'Campaign changed during audit'
    output.mkdir(parents=True, exist_ok=True)
    result = {'campaign': str(campaign), 'sourceSha256': hashlib.sha256(raw).hexdigest(),
              'paths': len(records), 'differencePaths': sum(r['differences'] > 0 for r in records),
              'counts': dict(counts), 'policy': '原记录复核；非重新执行。单项完成不代表联合关系穷尽。'
              '命令返回、公告窗口闭合、单步连锁结束、求解完成分别记录。'
              '缺少细粒度结算闭合证据或未完成推理时，只能待比较。', 'details': details}
    supplemental = []
    for summary_file in sorted((output / 'replays').glob('*/summary.json')):
        summary = read(summary_file)
        samples = []
        files = [summary_file.parent / f'r0-solver{s}.json.gz' for s in [1, 4]]
        if all(f.exists() for f in files):
            reruns = [read(f) for f in files]
            lookup = {(p['stats']['batch'], p['through']): p
                      for p in reruns[1]['checkpoints'] if p['refined']}
            for one in reruns[0]['checkpoints']:
                if not one['refined']:
                    continue
                four = lookup.get((one['stats']['batch'], one['through']))
                samples.append({'batch': one['stats']['batch'], 'through': one['through'],
                                'bothMarginalsComplete': bool(one['complete'] and four and four['complete']),
                                'fields': delta(one, four),
                                'oneStatus': one['status'],
                                'fourCoverage': four['stats']['coverage'] if four else 'missing',
                                'jointCompletion': '未认证高阶联合关系穷尽'})
        supplemental.append({'task': summary_file.parent.name,
                             'source': summary['config']['source'],
                             'delivery': summary['config']['delivery'],
                             'slices': summary['config']['slices'],
                             'results': summary['results'],
                             'pairedAfterRefinement': samples,
                             'report': str(summary_file.parent.relative_to(output) / 'report.html')})
    result['supplementalReplays'] = supplemental
    (output / 'audit.json.gz').write_bytes(gzip.compress(json.dumps(result, ensure_ascii=False).encode()))
    rows = []
    for d in details:
        f = d['followUp']; c = d['firstSubsequentWindowClosure']
        rows.append('<tr>' + ''.join('<td>' + html.escape(str(v)) + '</td>' for v in [
            d['task'], d['module'], d['version'], d['batch'],
            f"{d['from']}–{d['through']}", '续算后' if d['refined'] else '续算前',
            d['sameInputAfterRefineFields'], d['sameInputReadiness'],
            c['sequence'] if c else '无后续完整闭合窗口',
            f"公告{f['through']} / {f['fields']} / {f['readiness']}" if f else '缺失'
        ]) + f'<td><a href="../{campaign.name}/{d["report"]}">原证据</a></td></tr>')
    page = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>按结算完成口径复核</title><style>body{font:15px/1.7 system-ui;max-width:1500px;margin:30px auto;padding:0 20px;color:#193047}table{border-collapse:collapse;width:100%;font-size:12px}td,th{padding:8px;border:1px solid #ced9e3;text-align:left;overflow-wrap:anywhere}.scroll{overflow:auto}pre{white-space:pre-wrap}input{padding:10px;width:300px}</style><h1>按结算完成口径复核</h1><p>已复核原批次全部差异记录。以下是原记录的重新分类，不是全部路径重新执行，也不是“差异已修复”。</p><p>只有同输入、结算步骤与连锁结束有证据、双方完成对应核验，才能列为完成后比较。旧记录只保存正向命令返回点与公告窗口闭合，不能恢复其中每个内部结算步骤的快照。所有未满足条件的记录保留为待比较。</p><pre>' + html.escape(json.dumps({k:v for k,v in result.items() if k != 'details'}, ensure_ascii=False, indent=2)) + '</pre><p>后续窗口列可能使用了新的公开信息，不能据此认定原差异只是计算速度不同。原始候选、关系、证明及版本均未修改。</p><p><a href="audit.json.gz">完整复核数据</a> · <a href="replays/25/report.html">案例25补充续算</a></p><input id="q" placeholder="按案例、字段或状态筛选"><p id="count"></p><div class="scroll"><table><thead><tr>' + ''.join('<th>'+x+'</th>' for x in ['案例','模组','版本','检查点','原公告范围','原时点','同输入续算后差异字段','完成情况','后续闭合公告','后续信息结果（非同输入）','证据']) + '</tr></thead><tbody>' + ''.join(rows) + '</tbody></table></div><p>GUI与人工验收：待验收。本任务未修改求解器。</p><script>const rows=[...document.querySelectorAll("tbody tr")],q=document.getElementById("q"),c=document.getElementById("count");function filter(){let n=0;for(const r of rows){r.hidden=!r.textContent.includes(q.value);n+=!r.hidden}c.textContent="显示 "+n+" / "+rows.length}q.addEventListener("input",filter);filter()</script></html>'
    page = page.replace('不能恢复其中每个内部结算步骤的快照',
                        '包含同时结算公告组信息，但没有逐组保存双方快照，无法恢复每个内部步骤的对照')
    replay_rows = []
    for replay in supplemental:
        for r in replay['results']:
            stage = r.get('lastStage') or {}
            replay_rows.append('<tr>' + ''.join('<td>' + html.escape(str(v)) + '</td>' for v in [
                replay['task'], r['solver'], r['status'], stage.get('name'),
                stage.get('through'), r.get('partialPoints', [])]) + '</tr>')
    extra = '<h2>补充等待测试：尚未完成原差异位置的双方对照</h2><p>使用各案例原冻结版本，每次最多64次续算。25与10570按命令返回输入；99-groups逐个完整同时结算公告组输入，目标包括死亡后的事件闭合公告55。未关闭的规则窗口不用于缺失效果裁定。到达上限、内存退出或超时仍列为待比较。未重新执行全部604条差异路径。</p><table><tr><th>案例</th><th>求解器</th><th>路径进程结果</th><th>最后步骤</th><th>公告位置</th><th>推理未完成的位置</th></tr>' + ''.join(replay_rows) + '</table><p>路径进程complete仅表示遍历输入结束，不表示推理已完成。提高等待预算未能解决这些资源或完成度限制。逐组试验是规则内核对照，不代表UI实际投递顺序。</p>'
    for replay in supplemental:
        extra += '<p><a href="' + html.escape(replay['report']) + '">' + html.escape(replay['task']) + '重放报告</a></p><details><summary>同位置续算后的逐步结果（单项与联合完成分开）</summary><pre>' + html.escape(json.dumps(replay['pairedAfterRefinement'], ensure_ascii=False, indent=2)) + '</pre></details>'
    page = page.replace('<input id="q"', extra + '<input id="q"')
    page = page.replace('<tbody>', '<tbody id="audit-rows">', 1)
    page = page.replace('document.querySelectorAll("tbody tr")',
                        'document.querySelectorAll("#audit-rows tr")')
    (output / 'index.html').write_text(page, encoding='utf-8')
    print(json.dumps({k:v for k,v in result.items() if k not in ['details', 'supplementalReplays']}, ensure_ascii=False))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('campaign', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    run(args.campaign.resolve(), args.output.resolve())
