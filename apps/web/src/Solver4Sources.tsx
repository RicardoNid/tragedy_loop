import { useState } from 'react';
import type { Solver4ReviewView } from '../../../packages/contracts/src/solver4-review';

/** A source remains scoped to the joint plot branch printed beside it. */
export function Solver4Sources({ result }: { result: Solver4ReviewView }) {
  const [filter, setFilter] = useState('');
  const [state, setState] = useState('all');
  const [limit, setLimit] = useState(40);
  const labels = { possible: '可能来源', excluded: '已排除', unresolved: '待定' };
  const rules = result.sourceRules ?? {};
  const rows = (result.sourceTrace ?? []).filter(r =>
    (state === 'all' || state === r.status) && (!filter ||
      [r.observation, r.owner, r.profile, r.reason, ...r.sourceRules.map(id => rules[id]?.owner)].join(' ').includes(filter)));
  return <details className="solver4-sources">
    <summary>信息来源追溯（{result.sourceTrace?.length ?? 0} 项）</summary>
    <p>每项判断只适用于所列的联合规则分支。“可能”表示与当前证据相容；待定来源在条件或历史补齐后继续核对。</p>
    {result.rosterBasis === 'observed-characters' && !!result.pendingArrivalCharacters?.length &&
      <p>名单尚未完整公开，当前结论以已公开角色为条件；{result.pendingArrivalCharacters.join('、')}登场后会补入来源并重新核对。</p>}
    <label>查找来源 <input value={filter} onChange={e => { setFilter(e.target.value); setLimit(40); }} placeholder="记录号、角色、规则或原因" /></label>{' '}
    <label>判断 <select aria-label="来源判断" value={state} onChange={e => { setState(e.target.value); setLimit(40); }}>
      <option value="all">全部</option><option value="possible">可能来源</option><option value="excluded">已排除</option><option value="unresolved">待定</option>
    </select></label>
    <p>共 {rows.length} 项，显示前 {Math.min(limit, rows.length)} 项。</p>
    <div className="table-scroll" style={{ overflowX: 'auto', maxWidth: '100%' }}><table><thead><tr><th>记录／分支</th><th>规则来源</th><th>判断与依据</th></tr></thead>
      <tbody>{rows.slice(0, limit).map((r, i) => <tr key={i}>
        <td>#{r.observation}{r.owner && <p>{r.owner}</p>}<details><summary>联合分支</summary>{r.profile ?? '适用于所有当前分支'}
          {r.requires.map((g, j) => <p key={j}>{g.key}＝{g.value}</p>)}</details></td>
        <td>{r.sourceRules.length ? r.sourceRules.map(id => {
          const rule = rules[id];
          return <details key={id}><summary>{rule?.owner ?? id}</summary><p>{rule?.path}</p>
            <p>神灵登场：{rule?.deity ? '需核对参与条件' : '不限制本规则'}；转校生登场：{rule?.transferStudent ? '需核对参与条件' : '不限制本规则'}</p>
            {rule?.evidence.map(path => <p key={path}>{path}</p>)}</details>;
        }) : '原生联合约束'}</td>
        <td>{labels[r.status]}<p>{r.reason}</p></td>
      </tr>)}</tbody></table></div>
    {rows.length > limit && <button type="button" onClick={() => setLimit(limit + 40)}>继续显示</button>}
  </details>;
}
