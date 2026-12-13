import type { Solver4ReviewView } from '../../../packages/contracts/src/solver4-review';
import { compactRecordRelations, relationSentence } from './solver4-relation-view';

export function Solver4Relations({
  relation,
  candidates,
  setupRelations = [],
  recordRelations,
  roster,
}: {
  relation: Solver4ReviewView['relation'];
  candidates: Solver4ReviewView['candidates'];
  setupRelations?: Solver4ReviewView['setupRelations'];
  recordRelations?: Solver4ReviewView['recordRelations'];
  roster: { id: string; character: string }[];
}) {
  const records = compactRecordRelations(recordRelations ?? relation?.clauses ?? [], candidates);
  return (
    <section className="solver-relations" aria-label="求解器4集合逻辑关系">
      <h3>集合逻辑关系</h3>
      {!relation ? (
        <p>集合关系尚未就绪。</p>
      ) : (
        <>
          <p className="muted">仅显示特殊制作限制和当前有效的联合结论。</p>
          {!setupRelations.length && !records.length && <p>暂无需要单独展示的联合关系。</p>}
          {(setupRelations.length > 0 || records.length > 0) && (
            <ul className="solver4-conclusions">
              {setupRelations.map((text) => (
                <li key={text} data-kind="setup">
                  <p>{text}</p>
                  <details>
                    <summary>依据</summary>
                    <p>剧本制作时的特殊限制。</p>
                  </details>
                </li>
              ))}
              {records.map((record) => (
                <li key={record.id} data-kind="record">
                  <p>{relationSentence(record, roster)}</p>
                  <details>
                    <summary>依据</summary>
                    <ul>
                      {record.evidence.map((e) => (
                        <li key={`${e.observation}:${e.fact}`}>{e.fact}</li>
                      ))}
                    </ul>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
