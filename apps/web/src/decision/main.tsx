import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  Actor,
  CardPlacement,
  Choice,
  MastermindView,
  Observation,
  PlayerView,
} from '../../../../packages/contracts/src/game';
import type { FirstReport, Mode, Screen, Turn } from '../../../../packages/decision/src/index';
import { label, name, choiceLabel, readable } from '../labels';
import GameWorker from './game.worker?worker&inline';
import AdvisorWorker from './advisor.worker?worker&inline';
import type { Request, Response } from './game.worker';
import type { Agreement } from '../../../../packages/decision/src/first-game';
import './style.css';

const areas = ['hospital', 'shrine', 'city', 'school'] as const;
const icons = {
  hospital: 'M9 3h6v6h6v6h-6v6H9v-6H3V9h6z',
  shrine: 'M2 4q10 3 20 0M4 10h16M7 6v15m10-15v15M5 21h4m6 0h4',
  city: 'M2 21h20M4 21V8h6v13m0-17h7v17m0-10h4v10M7 12v1m6-5v1m0 4v1',
  school: 'M2 9l10-6 10 6H2zm2 12h16M6 10v8m6-8v8m6-8v8',
};

function describe(v: PlayerView, c: Choice) {
  return c.kind === 'cards'
    ? c.placements.map((p) => name(p.card, v) + ' → ' + name(p.target, v)).join('、')
    : choiceLabel(c, v);
}
function actorName(t: Turn) {
  return t.actor ? label(t.actor) : '对局结束';
}
function brief(mode: Mode) {
  return mode === 'team' ? '主人公共享' : '严格分席';
}
function Header({ mode, reset }: { mode?: Mode; reset?: () => void }) {
  return (
    <div className="mast">
      <span aria-hidden="true" className="logo">
        ↻
      </span>
      <h1>
        惨剧轮回<em>基础决策器</em>
      </h1>
      <span className="version">{mode ? brief(mode) : '本机离线 · 求解器 1'}</span>
      {reset && (
        <button className="light" onClick={reset}>
          重新开局
        </button>
      )}
    </div>
  );
}
function Lobby({ start }: { start: (m: Mode) => void }) {
  const [mode, setMode] = useState<Mode>('team');
  return (
    <>
      <Header />
      <div className="lobby">
        <div className="intro">
          <div className="label">FIRST STEPS　 /　 FS-01G　 ·　 标准版</div>
          <h2>初学者剧本</h2>
          <p>主人公要在一次轮回中平安度过三天。剧作家则要让每一次轮回都走向失败。</p>
          <div className="calendar">
            {[1, 2, 3].map((day) => (
              <div key={day}>
                <b>第 {day} 天</b>
                <span>{day === 3 ? '预定事件 · 自杀' : '无预定事件'}</span>
              </div>
            ))}
          </div>
          <div className="note">
            <b>最多 3 轮</b>　仅在轮回之间商议。每轮开始前可以一起确认计划。
          </div>
        </div>
        <section className="prepare">
          <header>
            <b>选择主人公视野</b>
            <span>开局后固定</span>
          </header>
          {(['team', 'seat'] as const).map((m) => (
            <button key={m} className="mode" aria-pressed={mode === m} onClick={() => setMode(m)}>
              <b>{brief(m)}</b>
              <span>
                {m === 'team'
                  ? '三人共用一份建议，能看见队友已盖的牌。'
                  : '轮流查看，只看本人手牌和其他席的盖牌位置。'}
              </span>
            </button>
          ))}
          <button className="primary" onClick={() => start(mode)}>
            开始对局　→
          </button>
          <p className="note">同一台电脑轮流使用。请先交接设备，再揭开下一席的局面。</p>
        </section>
      </div>
    </>
  );
}
function Board({ screen: s }: { screen: Screen }) {
  const v = s.view,
    secret = (v as MastermindView).secret;
  const tags = (id: string) =>
    v.placements
      .filter((p) => p.target === id)
      .map((p) => (
        <span key={p.owner} className={'play ' + (p.owner === 'mastermind' ? 'm' : '')}>
          {p.owner === 'mastermind' ? '剧' : label(p.owner)} · {p.kind ? label(p.kind) : '盖牌'}
        </span>
      ));
  return (
    <section className="sheet">
      <header>
        <b>当前局面</b>
        <span>队长 · {label(v.captain)}</span>
      </header>
      <div className="board">
        {areas.map((a) => (
          <div className={'area ' + a} key={a}>
            <div className="areaName">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d={icons[a]} />
              </svg>
              {label(a)}
              {v.boards[a] > 0 && <span className="play m">密谋 {v.boards[a]}</span>}
              {tags(a)}
            </div>
            {v.characters
              .filter((c) => c.area === a)
              .map((c) => {
                const role = secret?.characters.find((x) => x.id === c.id)?.identity,
                  limit = s.reference?.[c.id]?.limit;
                return (
                  <div className={'person ' + c.status} key={c.id}>
                    <div>
                      <b>{c.character}</b>
                      {role && <small>{role}</small>}
                      {c.status !== 'alive' && <strong>{label(c.status)}</strong>}
                    </div>
                    <div className="counts">
                      <span className={limit && c.counters.paranoia >= limit ? 'hot' : ''}>
                        不安 {c.counters.paranoia}
                        {limit ? '/' + limit : ''}
                      </span>
                      <span>友好 {c.counters.goodwill}</span>
                      <span>密谋 {c.counters.intrigue}</span>
                    </div>
                    {tags(c.id)}
                  </div>
                );
              })}
          </div>
        ))}
      </div>
      {secret && (
        <div className="secret">
          <b>剧作家私密信息</b>
          <p>
            {[secret.y, ...secret.x].join(' · ')}　
            <span>
              {secret.incidents.map((i) => i.name + '的犯人是' + name(i.culprit, v)).join('、')}
            </span>
          </p>
        </div>
      )}
      {s.reference && (
        <details>
          <summary>角色能力与禁入区域</summary>
          {v.characters.map((c) => {
            const r = s.reference![c.id]!;
            return (
              <p key={c.id}>
                <b>{c.character}　</b>
                {r.abilities.map((a) => a.threshold + ' 友好 · ' + label(a.id)).join('，')}
                {r.forbidden.length ? '　禁入' + r.forbidden.map(label).join('、') : ''}
              </p>
            );
          })}
        </details>
      )}
    </section>
  );
}
function reportText(o: Observation, v: PlayerView) {
  if (o.type === 'cards') {
    return (o.data.placements as CardPlacement[])
      .map((p) => label(p.owner) + ' ' + label(p.kind!) + ' → ' + name(p.target, v))
      .join('　/　');
  }
  if (o.type === 'character') {
    const d = o.data,
      c = d.counters as Record<string, number>;
    return (
      name(String(d.character), v) +
      ' · ' +
      label(String(d.area)) +
      ' · ' +
      (d.status !== 'alive'
        ? label(String(d.status))
        : '不安 ' + c.paranoia + '　友好 ' + c.goodwill + '　密谋 ' + c.intrigue)
    );
  }
  if (o.type === 'failure') return '主人公本轮失败';
  if (o.type === 'incident' && typeof o.data.occurred === 'boolean')
    return '「' + o.data.name + '」' + (o.data.occurred ? '发生' : '未发生');
  if (o.type === 'victory') return label(String(o.data.winner)) + '获胜';
  return label(o.type) + ' · ' + readable(o.data, v);
}
function History({ screen: s }: { screen: Screen }) {
  const entries = s.announcements
    .filter((o) => o.type !== 'boundary' && (o.type !== 'cards' || o.phase === 'card-resolution'))
    .reverse();
  return (
    <section className="history">
      <header>
        <b>公开记录</b>
        <span>最新在前</span>
      </header>
      {!entries.length && <p>翻牌和公开结算后，结果会出现在这里。</p>}
      <div>
        {entries.map((o) => (
          <article key={o.sequence}>
            <small>
              第 {o.loop} 轮 · 第 {o.day} 天　{label(o.phase)}
            </small>
            <p>{reportText(o, s.view)}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
function Advice({ screen: s, submit }: { screen: Screen; submit: Play }) {
  const [run, restart] = useState(0),
    [paused, pause] = useState(false);
  const [report, set] = useState<FirstReport>();
  useEffect(() => {
    if (paused || !s.analysis) return;
    let active = true;
    const worker = new AdvisorWorker();
    worker.onmessage = ({ data }: MessageEvent<FirstReport>) => {
      if (active) set(data);
      if (data.status !== 'running') worker.terminate();
    };
    worker.onerror = () => {
      if (active) pause(true);
    };
    worker.postMessage({ input: s.analysis, seed: 5307 + run * 577 });
    return () => {
      active = false;
      worker.terminate();
    };
  }, [s, run, paused]);
  const suggestion = !paused && report?.status === 'ready' ? report.choice : undefined,
    running = !paused && (!report || report.status === 'running');
  return (
    <div className="advice" data-status={paused ? 'paused' : (report?.status ?? 'running')}>
      <div className="line">
        <b>
          <i />
          行动建议
        </b>
        <span className="tag">{s.turn.actor === 'mastermind' ? '剧作家视野' : '求解器 1'}</span>
      </div>
      <div aria-live="polite">
        <h3>
          {paused
            ? '已暂停'
            : suggestion
              ? suggestion.kind === 'cards'
                ? suggestion.placements.map((p) => (
                    <span key={p.card}>
                      {name(p.card, s.view)} → {name(p.target, s.view)}
                    </span>
                  ))
                : describe(s.view, suggestion)
              : running
                ? '正在推演…'
                : '暂不推荐'}
        </h3>
      </div>
      <p>
        {paused
          ? '可继续手动操作。'
          : (report?.message ??
            (s.turn.actor === 'mastermind'
              ? '正在复核已知剧本和对局记录。'
              : '正在寻找与可见记录相符的局面。'))}
      </p>
      {suggestion && (
        <div className="adopt">
          <button type="button" onClick={() => submit(suggestion)}>
            一键采纳建议
          </button>
          <span>
            {suggestion.kind === 'cards' && suggestion.placements.length === 3
              ? '立即提交这三张牌'
              : '立即提交本次行动'}
          </span>
        </div>
      )}
      <div className="metrics">
        <span>
          {s.turn.actor === 'mastermind' ? '已知剧本' : '核验局面 ' + (report?.worlds ?? 0)}　 /　
          完整试算 {report?.finished ?? 0} 局
        </span>
        <button
          onClick={() => {
            if (running) pause(true);
            else {
              set(undefined);
              pause(false);
              restart((i) => i + 1);
            }
          }}
        >
          {running ? '暂停' : '重新计算'}
        </button>
      </div>
    </div>
  );
}
type Play = (c: Choice, agreement?: Agreement) => void;
function Manual({ screen: s, submit }: { screen: Screen; submit: Play }) {
  const v = s.view,
    d = v.decision!,
    cp = d.cardPlacement,
    q = s.query;
  const [rows, change] = useState(() =>
    Array.from({ length: cp?.count ?? 0 }, () => ({ card: '', target: '' })),
  );
  const [menu, pick] = useState(-1);
  const selected: Choice | undefined = cp
    ? rows.every((r) => r.card && r.target)
      ? { kind: 'cards', placements: rows }
      : undefined
    : d.options[menu];
  const title = cp
    ? '手动盖牌'
    : d.kind === 'refusal'
      ? '回应能力'
      : d.kind === 'choice'
        ? '选择效果或目标'
        : '选择行动';
  const cardName = (id: string) => {
    const face = name(id, v),
      same = cp!.cards.filter((c) => name(c, v) === face);
    return (
      face +
      (same.length > 1 ? ' (' + (same.indexOf(id) + 1) + ')' : '') +
      (s.once?.includes(id) ? ' · 每轮一次' : '')
    );
  };
  const used = v.hands[d.actor]?.filter((c) => c.status === 'used') ?? [];
  return (
    <section className="manual">
      <header>
        <b>{title}</b>
        <span>{label(d.actor)}</span>
      </header>
      {s.analysis?.agreement && (
        <p>
          轮前约定　第 {s.analysis.agreement.day} 天由{label(s.analysis.agreement.blocker)}
          负责禁止密谋。
        </p>
      )}
      {cp ? (
        <>
          {cp.count > 1 && <p>同时盖放三张牌，目标不能重复。</p>}
          <div className="choices">
            {rows.map((r, i) => (
              <div key={i} className="pair">
                {(['card', 'target'] as const).map((k) => (
                  <select
                    key={k}
                    aria-label={(k === 'card' ? '行动牌 ' : '放置位置 ') + (i + 1)}
                    value={r[k]}
                    onChange={(e) =>
                      change(
                        rows.map((item, j) => (i === j ? { ...item, [k]: e.target.value } : item)),
                      )
                    }
                  >
                    <option value="">{k === 'card' ? '选择行动牌' : '选择目标'}</option>
                    {(k === 'card' ? cp.cards : cp.targets).map((val) => (
                      <option
                        key={val}
                        value={val}
                        disabled={rows.some((x, j) => i !== j && x[k] === val)}
                      >
                        {k === 'card' ? cardName(val) : name(val, v)}
                      </option>
                    ))}
                  </select>
                ))}
              </div>
            ))}
          </div>
          {used.length > 0 && <p>本轮已用　{used.map((c) => label(c.kind)).join('、')}</p>}
        </>
      ) : (
        <>
          {q && (
            <p>
              {q.owner ? name(q.owner, v) + ' · ' : ''}
              {label(q.ability)}
              {q.target ? ' → ' + name(q.target, v) : ''}
            </p>
          )}
          <div className="options">
            {d.options.map((c, i) => (
              <button key={i} aria-pressed={i === menu} onClick={() => pick(i)}>
                {describe(v, c)}
              </button>
            ))}
          </div>
        </>
      )}
      <button className="primary" disabled={!selected} onClick={() => selected && submit(selected)}>
        {cp ? '确认盖牌' : '确认行动'}
      </button>
    </section>
  );
}
function Table({ screen: s, submit }: { screen: Screen; submit: Play }) {
  const t = s.turn,
    v = s.view;
  const [agreement, agree] = useState<Agreement>();
  const shared = v.phase === 'discussion' || !!v.winner;
  return (
    <>
      <div className="turn">
        <div>
          <div className="label">
            FS-01G　 /　 初学者剧本　 ·　 第 {t.loop} 轮 / {v.loops}　 ·　 第 {t.day} 天 / {v.days}
          </div>
          <h2>
            {v.winner
              ? label(v.winner) + '获胜'
              : v.phase === 'discussion'
                ? t.loop === 1
                  ? '开局商议'
                  : '轮回间商议'
                : actorName(t) + ' · ' + (v.decision?.kind === 'cards' ? '盖牌' : label(t.phase))}
          </h2>
        </div>
        <div className="stamp">第 3 天　·　自杀</div>
      </div>
      {shared && (
        <section className="shared">
          <div>
            {v.winner ? (
              <p>本局已经结算，可查看下方的公开记录。</p>
            ) : (
              <>
                <b>
                  {t.loop === 1
                    ? '三名主人公可在此时商议。'
                    : '上一轮主人公失败。可以复盘已公开的行动，商议下一轮计划。'}
                </b>
                <p>由{label(v.captain)}担任队长。轮回开始后禁止商议。</p>
                {t.mode === 'seat' && (
                  <div className="agreement">
                    <label>
                      本轮约定　
                      <select
                        aria-label="禁止密谋分工"
                        value={agreement?.blocker ?? ''}
                        onChange={(e) =>
                          agree(
                            e.target.value
                              ? {
                                  blocker: e.target.value as Agreement['blocker'],
                                  day: agreement?.day ?? 1,
                                }
                              : undefined,
                          )
                        }
                      >
                        <option value="">无约定</option>
                        {['p0', 'p1', 'p2'].map((a) => (
                          <option key={a} value={a}>
                            {label(a)}负责禁止密谋
                          </option>
                        ))}
                      </select>
                    </label>
                    {agreement && (
                      <select
                        aria-label="约定日期"
                        value={agreement.day}
                        onChange={(e) => agree({ ...agreement, day: Number(e.target.value) })}
                      >
                        {[1, 2, 3].map((i) => (
                          <option key={i} value={i}>
                            第 {i} 天
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
          {!v.winner && (
            <button className="primary" onClick={() => submit({ kind: 'continue' }, agreement)}>
              进入第 {t.loop} 轮
            </button>
          )}
        </section>
      )}
      <div className="layout">
        <div className="stack">
          {!!v.characters.length && <Board screen={s} />}
          {(!!s.announcements.length || !shared) && <History screen={s} />}
        </div>
        {!shared && (
          <aside>
            <Advice screen={s} submit={submit} />
            <Manual screen={s} submit={submit} />
          </aside>
        )}
      </div>
    </>
  );
}
function App() {
  const [mode, select] = useState<Mode>(),
    [data, show] = useState<Response>(),
    [busy, lock] = useState(false);
  const host = useRef<Worker | null>(null);
  useEffect(() => {
    if (!mode) return;
    const worker = new GameWorker();
    host.current = worker;
    worker.onmessage = ({ data }: MessageEvent<Response>) => {
      if (worker !== host.current) return;
      show(data);
      lock(false);
      window.scrollTo(0, 0);
    };
    worker.onerror = () => {
      if (worker === host.current) {
        show({ type: 'error', message: '本机裁判未能启动。请重新打开此页面。' });
        lock(false);
      }
    };
    worker.postMessage({ type: 'open', mode } satisfies Request);
    return () => {
      host.current = null;
      worker.terminate();
    };
  }, [mode]);
  function send(r: Request) {
    if (!host.current || busy) return;
    lock(true);
    host.current.postMessage(r);
  }
  function reset() {
    if (
      (data?.type === 'cover' || (data?.type === 'screen' && !data.value.view.winner)) &&
      !window.confirm('放弃当前进度，返回开局？')
    )
      return;
    select(undefined);
    show(undefined);
    lock(false);
  }
  if (!mode) return <Lobby start={select} />;
  return (
    <>
      <Header mode={mode} reset={reset} />
      {busy || !data ? (
        <div className="empty">正在核验局面…</div>
      ) : data.type === 'error' ? (
        <div className="empty" role="alert">
          {data.message}
        </div>
      ) : data.type === 'cover' ? (
        <div className="empty curtain">
          <span className="label">
            已遮挡　/　第 {data.turn.loop} 轮 · 第 {data.turn.day} 天
          </span>
          <h2>请交给{actorName(data.turn)}</h2>
          <p>请其他玩家移开视线。确认席位后再查看行动建议。</p>
          <button
            className="primary"
            onClick={() => send({ type: 'reveal', number: data.turn.number })}
          >
            我是{actorName(data.turn)}，查看局面
          </button>
        </div>
      ) : (
        <Table
          key={data.value.turn.number}
          screen={data.value}
          submit={(choice, agreement) =>
            send({
              type: 'play',
              number: data.value.turn.number,
              actor: data.value.turn.actor!,
              choice,
              agreement,
            })
          }
        />
      )}
    </>
  );
}
createRoot(document.getElementById('root')!).render(
  <main>
    <App />
    <footer>
      FS-01G 初学者剧本　 /　
      可一键采纳建议或手动操作。推演采用抽样，无法保证最优。关闭或刷新页面会结束本局。
    </footer>
  </main>,
);
