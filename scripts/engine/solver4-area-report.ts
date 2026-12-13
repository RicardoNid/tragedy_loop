import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { canonical, zeroCounters } from '../../packages/engine/src/runtime/model.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';
import type { DeductionRuntime } from '../../packages/engine/src/solver4/runtime.js';

const mode = process.argv[2];
assert.ok(mode === 'before' || mode === 'after', 'Use before or after');
const destination = resolve(process.argv[3] ?? 'products/engine/solver4-area-20261205');
mkdirSync(destination, { recursive: true });
if (mode === 'before')
  assert.ok(
    !existsSync(resolve(destination, 'before.json.gz')),
    'Use a new evidence directory; do not overwrite the baseline',
  );
const sha = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const characters = [
  '男学生',
  '女学生',
  '巫女',
  '大小姐',
  '刑警',
  '偶像',
  '教师',
  '医生',
  '职员',
  '情报商',
];
const areas = ['school', 'shrine', 'hospital', 'city'] as const;
type Scenario = {
  module: 'FS' | 'BTX';
  anniversary: boolean;
  counts: number[];
  closure?: 'open' | 'interrupted';
  guard?: boolean;
  paranoia?: number;
};
const scenarios: Scenario[] = [];
for (const module of ['FS', 'BTX'] as const)
  for (const anniversary of [false, true])
    for (const counts of [
      [2, 2],
      [2, 2, 2, 2],
      [2, 4, 3, 1],
      [4, 4],
    ])
      scenarios.push({ module, anniversary, counts });
for (const closure of ['open', 'interrupted'] as const)
  scenarios.push({ module: 'FS', anniversary: false, counts: [2, 2], closure });
scenarios.push({ module: 'FS', anniversary: false, counts: [2, 2], guard: true });
for (const paranoia of [2, 3])
  scenarios.push({ module: 'BTX', anniversary: false, counts: [2, 2], paranoia });

function run(scenario: Scenario) {
  const pack = compileOfficial(scenario.module, scenario.anniversary);
  const placements = scenario.counts.flatMap(
    (count, i) => Array(count).fill(areas[i]) as PlayerView['characters'][number]['area'][],
  );
  const opening: PlayerView = {
    revision: 0,
    module: scenario.module,
    anniversary: scenario.anniversary,
    loops: 2,
    days: 3,
    loop: 1,
    day: 1,
    phase: 'discussion',
    captain: 'p0',
    discussionAllowed: true,
    boards: { hospital: 0, school: 0, shrine: 0, city: 0 },
    characters: placements.map((area, i) => {
      const character = characters[i]!;
      assert.ok(pack.characters[character], character);
      return {
        id: String(i),
        character,
        area,
        status: 'alive',
        counters: {
          ...zeroCounters(),
          ...(i === 0 ? { paranoia: scenario.paranoia ?? 0 } : {}),
          ...(i === 1 && scenario.guard ? { guard: 1 } : {}),
        },
      };
    }),
    incidents: [],
    placements: [],
    hands: {},
    observations: [],
  };
  const solver = new Solver4(pack, opening);
  const entry: Observation = {
    sequence: 1,
    loop: 1,
    day: 1,
    phase: 'day-end',
    type: 'boundary',
    data: {},
  };
  const closing: Observation = {
    sequence: 2,
    loop: 1,
    day: 2,
    phase: 'day-start',
    type: 'boundary',
    data: {},
    ...(scenario.closure !== 'open'
      ? {
          completion: {
            scope: 'window',
            loop: 1,
            day: 1,
            phase: 'day-end',
            interrupted: scenario.closure === 'interrupted',
          },
        }
      : {}),
  };
  solver.append([entry]);
  // Count real reads of the retained public entry board, without changing rules.
  const runtime = (solver as unknown as { current: DeductionRuntime }).current;
  const board = (
    runtime.causal as unknown as {
      endEntry: { characters: Map<string, PlayerView['characters'][number]> };
    }
  ).endEntry.characters;
  const originalGet = board.get.bind(board),
    originalValues = board.values.bind(board);
  const work = { characterLookups: 0, scannedCharacters: 0, constraintExecutions: 0 };
  board.get = (id) => {
    work.characterLookups++;
    return originalGet(id);
  };
  board.values = function* () {
    for (const value of originalValues()) {
      work.scannedCharacters++;
      yield value;
    }
  } as typeof board.values;
  const offset = runtime.executions.length;
  try {
    solver.append([closing]);
  } finally {
    board.get = originalGet;
    board.values = originalValues;
  }
  work.constraintExecutions = runtime.executions.length - offset;
  const result = {
    snapshot: solver.snapshot(),
    inferences: solver.inferenceRules(),
    sourceTrace: solver.sourceTrace(),
  };
  return {
    scenario,
    ruleDigest: pack.digest,
    opening,
    observations: [entry, closing],
    work,
    result,
    resultHash: sha(result),
  };
}

const runs = scenarios.map(run);
const sourceFiles = [
  'packages/engine/src/runtime/knowledge-conditions.ts',
  'packages/engine/src/runtime/knowledge-scope.ts',
  'packages/engine/src/runtime/knowledge-region.ts',
];
const source = Object.fromEntries(
  sourceFiles.filter(existsSync).map((path) => [path, readFileSync(path, 'utf8')]),
);
const evidence = { mode, source, runs };
writeFileSync(resolve(destination, `${mode}.json.gz`), gzipSync(JSON.stringify(evidence)));
if (mode === 'before') {
  console.log(
    JSON.stringify(
      { mode, cases: runs.length, work: runs.map((r) => ({ ...r.scenario, ...r.work })) },
      null,
      2,
    ),
  );
} else {
  const before = JSON.parse(
    gunzipSync(readFileSync(resolve(destination, 'before.json.gz'))).toString(),
  ) as typeof evidence;
  assert.equal(before.runs.length, runs.length);
  const differences = runs.flatMap((r, i) => {
    const prior = before.runs[i]!;
    return prior.resultHash === r.resultHash &&
      prior.ruleDigest === r.ruleDigest &&
      canonical(prior.opening) === canonical(r.opening)
      ? []
      : [i];
  });
  const summary = {
    cases: runs.length,
    differences,
    checks: '候选、联合关系、完整证明图、推导记录、来源跟踪逐项规范化比较',
    rows: runs.map((r, i) => ({
      scenario: r.scenario,
      before: before.runs[i]!.work,
      after: r.work,
    })),
  };
  writeFileSync(resolve(destination, 'comparison.json'), JSON.stringify(summary, null, 2));
  const esc = (s: unknown) =>
    String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const rows = summary.rows
    .map(
      ({ scenario: s, before: b, after: a }) =>
        `<tr><td>${s.module}${s.anniversary ? ' 周年' : ''}</td><td>${s.counts.join(' / ')}</td><td>${esc(s.closure ?? (s.guard ? '守护' : s.paranoia !== undefined ? '不安' + s.paranoia : '完整闭合'))}</td><td>${b.characterLookups} → ${a.characterLookups}</td><td>${b.scannedCharacters} → ${a.scannedCharacters}</td><td>${b.constraintExecutions} → ${a.constraintExecutions}</td></tr>`,
    )
    .join('');
  writeFileSync(
    resolve(destination, 'report.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>求解器4区域筛选对照</title><style>body{font:16px/1.7 system-ui,sans-serif;max-width:1100px;margin:30px auto;padding:20px;color:#172b33}table{border-collapse:collapse;width:100%}td,th{border:1px solid #aaa;padding:8px;text-align:left}pre{white-space:pre-wrap}</style><h1>求解器4：按区域筛选计算量对照</h1><p>2026年12月5日。${runs.length}组相同输入；输出差异 ${differences.length} 组。${esc(summary.checks)}。</p><p>仅测日末完整公开窗口的局部筛选；角色查找是入口盘面 Map.get 的实际调用次数，扫描量是 Map.values 实际产出的角色数。包含建立索引的成本。约束执行数另列。这些计数不是总耗时或完整历史搜索的提速比例。</p><table><tr><th>模组</th><th>各区域人数</th><th>场景</th><th>角色查找</th><th>角色扫描</th><th>约束执行</th></tr>${rows}</table><p>当前角色实例取公开盘面的不同布局；不声称覆盖所有合法完整对局。未闭合、中断、守护及病毒门槛用例同时保留。异常条件使用原计算路径；本优化不放宽完整窗口与保护条件。</p><p>前后输入、输出及修改前源码保存在 before.json.gz、after.json.gz；机器摘要见 comparison.json。报告为自包含阅读页，人工阅读验收待确认。</p><pre>pnpm exec tsx scripts/engine/solver4-area-report.ts before [证据目录]\npnpm exec tsx scripts/engine/solver4-area-report.ts after [证据目录]</pre></html>`,
  );
  console.log(JSON.stringify(summary, null, 2));
  assert.deepEqual(
    differences,
    [],
    'Investigate against facts and native execution before continuing',
  );
}
