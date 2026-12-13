import { useEffect, useRef, useState } from 'react';
import type { PlayerView } from '../../../packages/contracts/src/game';
import type { Solver4ReviewView } from '../../../packages/contracts/src/solver4-review';
import { api } from './api';
import { SolverTables } from './SolverTables';
import { Solver4Relations } from './Solver4Relations';
import { Solver4Sources } from './Solver4Sources';

export function Knowledge4({
  id,
  shown,
  liveRevision,
}: {
  id: string;
  shown: PlayerView;
  liveRevision: number;
}) {
  const [results, setResults] = useState<Record<number, Solver4ReviewView>>({});
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(() => {
    setResults({});
    setError('');
  }, [id]);
  useEffect(() => {
    const token = ++generation.current;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let delay = 250;
      try {
        const result = await api.solver4(id);
        if (generation.current !== token) return;
        if (result.revision === liveRevision)
          setResults((old) =>
            old[result.revision] === result ? old : { ...old, [result.revision]: result },
          );
        setError('');
        // Keep a low-frequency heartbeat for the server worker's idle lease.
        // Pending work is polled promptly; finished local snapshots are shared.
        if (
          result.revision === liveRevision &&
          result.status !== 'running' && result.status !== 'partial'
        ) delay = 5000;
      } catch (e) {
        if (generation.current === token) setError(String(e));
      }
      if (generation.current === token) timer = setTimeout(poll, delay);
    }
    void poll();
    return () => {
      generation.current++;
      clearTimeout(timer);
    };
  }, [id, liveRevision]);
  const result = results[shown.revision],
    candidates = result?.candidates ?? {};
  const roster = (shown.roster ?? shown.characters).filter((c) => candidates['identity:' + c.id]);
  const name = (id: string) => roster.find((c) => c.id === id)?.character ?? id;
  const marks = { possible: '?', certain: '✓', excluded: '×' } as const;
  const status = {
    waiting: '等待首批角色登场',
    'awaiting-reveal': '等待行动牌统一翻开，暂不求解；已有结论保留',
    running: '正在同步公开记录',
    ready: '已更新',
    partial: '持续求解中',
    contradiction: '观察与规则矛盾',
    unsupported: '求解器4目前接入 FS、BTX',
    error: '计算失败',
  };
  const ready = result && Object.keys(candidates).length > 0 && result.status !== 'contradiction';
  return (
    <section
      className="panel knowledge"
      aria-label="求解器4解空间"
      data-evidence-through={result?.through}
      data-revision={result?.revision}
    >
      <h2>求解器4</h2>
      <p aria-live="polite">
        {error ||
          result?.message ||
          (result
            ? status[result.status]
            : shown.revision === liveRevision
              ? '正在同步公开记录'
              : '该历史版本尚未保存求解结果')}
        {' · 观察版本 '}
        {shown.revision}
      </p>
      {result?.joint && <p className="muted">
        {result.joint.status === 'pending' ? '联合检查尚未完成。' : result.joint.status === 'limited'
          ? '部分联合检查达到上限或仍有未验证条件。' : '本轮联合检查已结束。'}
        {'候选中的 ? 表示尚未排除，不表示已经找到完整可行历史。'}
      </p>}
      {ready && (
        <>
          <SolverTables
            identities={{
              columns: [
                ...new Set(
                  roster.flatMap((c) => Object.keys(candidates['identity:' + c.id] ?? {})),
                ),
              ],
              rows: roster.map((c) => ({
                id: c.id,
                label: c.character,
                judgments: candidates['identity:' + c.id],
                values: Object.entries(candidates['identity:' + c.id]!)
                  .filter(([, s]) => s !== 'excluded')
                  .map(([v]) => v),
                verified: Object.entries(candidates['identity:' + c.id]!)
                  .filter(([, s]) => s === 'certain')
                  .map(([v]) => v),
              })),
            }}
            rules={['Y', 'X'].flatMap((kind) =>
              Object.entries(candidates['rule:' + kind] ?? {}).map(([name, s]) => ({
                name,
                state: marks[s],
              })),
            )}
            events={shown.incidents.map((e) => ({
              day: String(e.day),
              names: e.name,
              culprits:
                Object.entries(candidates['culprit:' + e.day] ?? {})
                  .map(([id, s]) => name(id) + ' ' + marks[s])
                  .join('、') || '待判定',
            }))}
          />
          <Solver4Relations
            relation={result.relation}
            candidates={candidates}
            setupRelations={result.setupRelations}
            recordRelations={result.recordRelations}
            roster={roster}
          />
        </>
      )}
      {result && <Solver4Sources result={result} />}
    </section>
  );
}
