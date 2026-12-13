import type { CandidateRelations } from '../../../packages/contracts/src/candidate-relations';
import { useState } from 'react';

export function SolverRelations({
  relations,
  roster,
  through,
}: {
  relations?: CandidateRelations;
  roster: { id: string; character: string }[];
  through?: number;
}) {
  const [showPairs, setShowPairs] = useState(false);
  const places: Record<string, string> = {
    school: '学校',
    shrine: '神社',
    city: '都市',
    hospital: '医院',
  };
  const name = (id: string) => {
    const c = roster.find((r) => r.id === id);
    if (!c) return places[id] ?? id;
    return roster.some((other) => other.id !== id && other.character === c.character)
      ? c.character + '（' + id + '）'
      : c.character;
  };
  const field = (key: string) => {
    const id = key.slice(key.indexOf(':') + 1);
    if (key.startsWith('identity:')) return name(id) + '的初始身份';
    if (key.startsWith('event:')) return '第 ' + id + ' 日真实事件';
    if (key.startsWith('culprit:')) return '第 ' + id + ' 日当事人';
    if (key.startsWith('schedule:')) return '第 ' + id + ' 日的事件与当事人';
    return '剧本';
  };
  const label = (key: string, values: string[]) => {
    if (key.startsWith('schedule:')) {
      const day = key.slice('schedule:'.length);
      const pairs = values.map((v) => {
        const [event, culprit] = JSON.parse(v) as [string, string];
        return (
          '（第 ' + day + ' 日真实事件为「' + event + '」 并 当事人为「' + name(culprit) + '」）'
        );
      });
      return pairs.length === 1 ? pairs[0]! : '（' + pairs.join(' 或 ') + '）';
    }
    const choices = values
      .map((v) => '「' + (key.startsWith('culprit:') ? name(v) : v) + '」')
      .join(' 或 ');
    return (
      field(key) +
      (key === 'rule' ? '采用' : '为') +
      (values.length > 1 ? '（' + choices + '）' : choices)
    );
  };
  const supported = (key: string, values: string[]) => {
    if (key === 'rule' || /^(identity|event|culprit):.+/.test(key)) return true;
    if (!/^schedule:.+/.test(key)) return false;
    return values.every((value) => {
      try {
        const pair: unknown = JSON.parse(value);
        return Array.isArray(pair) && pair.length === 2 && pair.every((v) => typeof v === 'string');
      } catch {
        return false;
      }
    });
  };
  const missing: string[] = [];
  const observations = (relations?.observations ?? []).flatMap((c, sourceIndex) => {
    if (through !== undefined && c.observation > through) return [];
    if (c.alternatives.flat().some((l) => !supported(l.key, [l.value]))) {
      missing.push('candidateRelations.observations[' + sourceIndex + ']');
      return [];
    }
    const branches = c.alternatives;
    if (branches.some((row) => !row.length)) return [];
    // Only same-field positive alternatives fit a single table cell. Do not
    // simplify branches using candidate marks or discard cross-rule clauses.
    const literals = branches.flat();
    if (
      literals.length &&
      branches.every((row) => row.length === 1) &&
      literals.every((l) => !l.negated && l.key !== 'rule' && l.key === literals[0]!.key)
    )
      return [];
    const terms = new Set(
      branches.map((row) => {
        const term = row
          .map((l) =>
            l.negated ? '非（' + label(l.key, [l.value]) + '）' : label(l.key, [l.value]),
          )
          .join(' 并 ');
        return row.length > 1 && branches.length > 1 ? '（' + term + '）' : term;
      }),
    );
    return [
      {
        ...c,
        sourceIndex,
        text:
          [...terms].sort((a, b) => a.localeCompare(b, 'zh-CN')).join(' 或 ') || '无可满足的分支',
      },
    ];
  });
  const pairs = (relations?.pairs ?? []).flatMap((p, pairIndex) => {
    if (p.excluded.some((row) => !supported(p.left, row.left) || !supported(p.right, row.right))) {
      missing.push('candidateRelations.pairs[' + pairIndex + ']');
      return [];
    }
    return [{ ...p, pairIndex }];
  });
  const byFact = new Map<string, { title: string; lines: Map<string, number[]> }>();
  for (const row of observations) {
    const title = row.fact + '（公告 ' + row.observation + '）';
    const group = byFact.get(title) ?? { title, lines: new Map<string, number[]>() };
    group.lines.set(row.text, [...(group.lines.get(row.text) ?? []), row.sourceIndex]);
    byFact.set(title, group);
  }
  const facts = [...byFact.values()];
  return (
    <section className="solver-relations" aria-label="逻辑关系">
      <h3>解空间逻辑关系</h3>
      {!!missing.length && (
        <p>
          数据缺口：以下原始关系包含未绑定的字段或事件当事人组合，尚未展开：{missing.join('、')}。
        </p>
      )}
      <p>
        适用公开前缀：{through === undefined ? '接口未提供' : '开局至 #' + through}
        。只读取原始结构化关系。
      </p>
      {(observations.length > 0 || pairs.length > 0) && (
        <p>
          每条都是当前候选必须满足的条件。各条同时适用；“或”表示至少一个分支成立，“并”表示分支内全部条件共同成立。
        </p>
      )}
      {!observations.length && !pairs.length && (
        <p>{relations ? '当前没有可展示的联合约束。' : '联合约束待判定。'}</p>
      )}
      {facts.map((group, i) => (
        <details key={group.title} open={i === facts.length - 1}>
          <summary>{group.title}</summary>
          <ul>
            {[...group.lines].map(([line, sources]) => (
              <li key={line}>
                {line}
                <details>
                  <summary>依据与原始关系</summary>
                  <p>
                    {sources.map((i) => 'candidateRelations.observations[' + i + ']').join('、')} ·{' '}
                    {group.title}
                  </p>
                </details>
              </li>
            ))}
          </ul>
        </details>
      ))}
      {!!relations?.partiallyDisplayed?.length && (
        <p>公告 {relations.partiallyDisplayed.join('、')} 的多项联合约束仅展开了部分表达式。</p>
      )}
      {pairs.length > 0 && (
        <details onToggle={(e) => setShowPairs(e.currentTarget.open)}>
          <summary>不能同时成立的候选取值（{pairs.length} 组）</summary>
          {showPairs &&
            pairs.map((p) => (
              <details key={JSON.stringify([p.left, p.right])}>
                <summary>
                  {field(p.left)}与{field(p.right)}
                </summary>
                <p>
                  原始关系：candidateRelations.pairs[{p.pairIndex}
                  ]。数据缺口：接口未提供逐条推导依据与来源公告；仅能追溯当前公开前缀的互斥投影。
                </p>
                <ul>
                  {p.excluded.map((row, i) => (
                    <li key={i}>
                      非（{label(p.left, row.left)} 并 {label(p.right, row.right)}）
                    </li>
                  ))}
                </ul>
              </details>
            ))}
        </details>
      )}
    </section>
  );
}
