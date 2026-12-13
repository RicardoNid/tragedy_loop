/** Larger legal scripts, frozen-source generation/replay, and isolated serial
 * solver comparisons. Preparation/generation never starts either solver. */
import assert from 'node:assert/strict';
import { createHash, randomInt } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { CharacterSetup, GameSetup } from '../../packages/contracts/src/game.js';
import type { Diagnostic, RulePack } from '../../packages/engine/src/runtime/model.js';
import type { CampaignCase } from './solver14-cases.js';
import type { MeasuredRun } from './solver14-soak.js';
import { generateStageReport } from './solver14-stage-report.js';

const here = fileURLToPath(import.meta.url);
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const read = <T = any>(file: string): T => JSON.parse(readFileSync(file, 'utf8'));
const json = (file: string, value: unknown) => {
  writeFileSync(file + '.tmp', JSON.stringify(value, null, 2));
  renameSync(file + '.tmp', file);
};
const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const load = (source: string, path: string) => import(pathToFileURL(resolve(source, path)).href);
const shuffle = <T>(values: readonly T[], draw: (n: number) => number) => {
  const out = [...values];
  for (let i = out.length - 1; i > 0; i--) {
    const j = draw(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};
const drawFrom = (seed: number) => (limit: number) => {
  assert.ok(limit > 0);
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 2 ** 32) * limit);
};

export interface ScaleRequest {
  script: number;
  module: GameSetup['module'];
  anniversary: boolean;
  seed: number;
  targetCharacters: number;
  days: number;
  loops: number;
  theme: number;
}
export interface ScaleDependencies {
  randomSetup: typeof import('./solver14-cases.js').randomSetup;
  validateSetup: (pack: RulePack, setup: GameSetup) => Diagnostic[];
  initialRoleViolation: typeof import('../../packages/engine/src/runtime/setup-rules.js').initialRoleViolation;
  requiredAttribute: typeof import('../../packages/engine/src/runtime/setup-rules.js').requiredAttribute;
  boards: readonly ('hospital' | 'shrine' | 'city' | 'school')[];
}
type Source = { root: string; fingerprint: string; sha256: string };
type SetupRecord = {
  request: ScaleRequest;
  acceptedSeed: number;
  attempt: number;
  setup: GameSetup;
  setupSha256: string;
  rejectedCandidates: number;
};
type Entry = {
  id: string;
  script: number;
  path: number;
  pathSeed?: number;
  mode: string;
  status: string;
  file?: string;
  sha256?: string;
  historySha256?: string;
  observations?: number;
  choices?: number;
  winner?: string;
  escaped?: boolean;
  failureAnnouncements?: number;
  generation?: MeasuredRun;
};
type Manifest = {
  schema: 1;
  createdAt: string;
  masterSeed: number;
  toolSha256: string;
  requestedScripts: number;
  requestedPaths: number;
  requests: ScaleRequest[];
  generationSource?: Source;
  solveSource?: Source;
  existingScriptGroup?: {
    campaign: string;
    script: number;
    setupSha256: string;
    selectionEvidence: string;
  };
  setups: {
    script: number;
    status: string;
    file?: string;
    process?: MeasuredRun;
    record?: SetupRecord;
  }[];
  entries: Entry[];
};

export function scaleRequests(count: number, seed: number): ScaleRequest[] {
  assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 10000);
  assert.ok(Number.isSafeInteger(seed) && seed > 0);
  const draw = drawFrom(seed);
  const profiles = shuffle(
    ['FS', 'BTX', 'MC', 'MZ'].flatMap((module) =>
      [false, true].map((anniversary) => ({ module: module as GameSetup['module'], anniversary })),
    ),
    draw,
  );
  return Array.from({ length: count }, (_, script) => ({
    script,
    ...profiles[script % profiles.length]!,
    seed: ((seed + script * 7919) % 2147480000) + 1,
    targetCharacters: 8 + draw(5),
    days: 4 + draw(3),
    loops: 2 + draw(2),
    theme: draw(3),
  }));
}

/** Rejection sampling uses the forward setup validator after each extension.
 * Rejected proposals are recorded, never accepted by relaxing a rule. */
export function expandSetup(
  pack: RulePack,
  request: ScaleRequest,
  deps: ScaleDependencies,
  recordRejection: (entry: unknown) => void = () => {},
): SetupRecord {
  assert.ok(request.targetCharacters >= 8 && request.targetCharacters <= 12);
  assert.ok(request.days >= 4 && request.days <= 6 && request.loops >= 2 && request.loops <= 3);
  let rejectedCandidates = 0;
  for (let attempt = 0; attempt < 200; attempt++) {
    const acceptedSeed = ((request.seed + attempt * 104729) % 2147480000) + 1;
    const draw = drawFrom(acceptedSeed ^ 0x51ca1e);
    let setup: GameSetup;
    try {
      setup = structuredClone(deps.randomSetup(pack, acceptedSeed, request.theme));
    } catch (error) {
      recordRejection({ attempt, seed: acceptedSeed, stage: 'base-setup', error: String(error) });
      continue;
    }
    setup.days = request.days;
    setup.loops = request.loops;
    // Retain the base incidents/culprits, but cover the entire longer calendar.
    const days = shuffle(
      Array.from({ length: setup.days }, (_, i) => i + 1),
      draw,
    );
    setup.incidents = setup.incidents
      .map((incident, i) => ({ ...incident, day: days[i]! }))
      .sort((a, b) => a.day - b.day);
    const baseErrors = deps.validateSetup(pack, setup);
    if (baseErrors.length || setup.characters.length > request.targetCharacters) {
      recordRejection({
        attempt,
        seed: acceptedSeed,
        stage: 'expanded-calendar',
        diagnostics: baseErrors,
      });
      continue;
    }
    const names = new Set(setup.characters.map((c) => c.character));
    for (const def of shuffle(
      Object.values(pack.characters).filter(
        (c) => c.supported && !names.has(c.name) && !c.construction?.replacementOnly,
      ),
      draw,
    )) {
      if (setup.characters.length === request.targetCharacters) break;
      if (deps.initialRoleViolation(pack, setup.y, def.name, '平民')) continue;
      const attr = deps.requiredAttribute(pack, setup.y, setup.x, def.name, '平民');
      if (attr && !def.attributes.includes(attr)) continue;
      const areas = def.construction?.initialArea === 'any-board' ? deps.boards : def.initial;
      if (!areas.length) continue;
      const character: CharacterSetup = {
        id: 'extra' + setup.characters.length,
        character: def.name,
        identity: '平民',
        initialArea: areas[draw(areas.length)]!,
      };
      const arrival = def.construction?.arrival;
      if (arrival) character[arrival.parameter] = 1 + draw(setup[arrival.maximum]);
      const parameter = def.construction?.parameter;
      if (parameter)
        character[parameter.key] =
          parameter.minimum +
          draw(
            Math.min(parameter.maximum ?? parameter.minimum + 4, parameter.minimum + 4) -
              parameter.minimum +
              1,
          );
      if (def.abilityArea)
        character[def.abilityArea.publicMarker] = deps.boards[draw(deps.boards.length)]!;
      if (def.construction?.allocation === 'copy-other') {
        const targets = setup.characters.filter((c) => c.identity === '平民' && !c.reverseIdentity);
        if (!targets.length) continue;
        character.copiedFrom = targets[draw(targets.length)]!.id;
      }
      const candidate = { ...setup, characters: [...setup.characters, character] };
      const diagnostics = deps.validateSetup(pack, candidate);
      if (diagnostics.length) {
        rejectedCandidates++;
        recordRejection({
          attempt,
          seed: acceptedSeed,
          stage: 'civilian-extension',
          character,
          diagnostics,
        });
        continue;
      }
      setup = candidate;
      names.add(def.name);
    }
    const diagnostics = deps.validateSetup(pack, setup);
    if (setup.characters.length !== request.targetCharacters || diagnostics.length) {
      recordRejection({
        attempt,
        seed: acceptedSeed,
        stage: 'final-setup',
        characters: setup.characters.length,
        diagnostics,
      });
      continue;
    }
    assert.equal(new Set(setup.characters.map((c) => c.character)).size, setup.characters.length);
    return {
      request,
      acceptedSeed,
      attempt,
      setup,
      setupSha256: hash(JSON.stringify(setup)),
      rejectedCandidates,
    };
  }
  throw Error('No legal expanded setup after 200 recorded attempts');
}

function sourceInfo(directory: string): Source {
  const root = resolve(directory),
    fingerprint = resolve(root, '../source-fingerprint.json');
  assert.ok(
    existsSync(fingerprint),
    'An explicit frozen source directory with adjacent source-fingerprint.json is required',
  );
  const manifest = read(fingerprint);
  for (const file of manifest.files) {
    const target = resolve(root, file.path),
      inside = relative(root, target);
    assert.ok(
      !inside.startsWith('..') && !isAbsolute(inside),
      'Invalid frozen source manifest path',
    );
    assert.equal(hash(readFileSync(target)), file.sha256, 'Frozen source changed: ' + file.path);
  }
  return { root, fingerprint, sha256: hash(readFileSync(fingerprint)) };
}
async function dependencies(source: string) {
  const [cases, setup, rules, model] = await Promise.all([
    load(source, 'scripts/engine/solver14-cases.ts'),
    load(source, 'packages/engine/src/runtime/setup.ts'),
    load(source, 'packages/engine/src/runtime/setup-rules.ts'),
    load(source, 'packages/engine/src/runtime/model.ts'),
  ]);
  return { ...cases, ...setup, ...rules, boards: model.BOARDS } as ScaleDependencies &
    typeof import('./solver14-cases.js');
}
function prepare(out: string, count: number, seed: number) {
  assert.ok(!existsSync(join(out, 'manifest.json')), 'Refusing to overwrite an existing campaign');
  for (const dir of [
    '',
    'requests',
    'setups',
    'cases',
    'results',
    'verification',
    'generation',
    'issues',
    'tool-source',
  ])
    mkdirSync(join(out, dir), { recursive: true });
  const requests = scaleRequests(count, seed);
  const manifest: Manifest = {
    schema: 1,
    createdAt: new Date().toISOString(),
    masterSeed: seed,
    toolSha256: hash(readFileSync(here)),
    requestedScripts: count,
    requestedPaths: count * 3,
    requests,
    setups: [],
    entries: [],
  };
  for (const request of requests) json(join(out, 'requests', `s${request.script}.json`), request);
  copyFileSync(here, join(out, 'tool-source', 'solver14-scale-campaign.ts'));
  json(join(out, 'manifest.json'), manifest);
  json(join(out, 'status.json'), {
    status: 'prepared-not-generated',
    plannedScripts: count,
    plannedPaths: count * 3,
    paths: 0,
    updatedAt: new Date().toISOString(),
  });
  report(out);
  emit({ prepared: out, scripts: count, plannedPaths: count * 3, masterSeed: seed });
}

function report(out: string) {
  const manifest = read<Manifest>(join(out, 'manifest.json'));
  const status = read(join(out, 'status.json'));
  const results = manifest.entries.flatMap((e) => {
    const path = join(out, 'results', e.id + '.json.gz');
    return existsSync(path) ? [JSON.parse(gunzipSync(readFileSync(path)).toString())] : [];
  });
  const successful = manifest.entries.filter((e) => e.status === 'complete');
  const failed = manifest.entries.filter((e) => e.status !== 'complete');
  const summary = {
    status,
    requestedScripts: manifest.requestedScripts,
    requestedPaths: manifest.requestedPaths,
    generatedScripts: manifest.setups.filter((s) => s.status === 'complete').length,
    newRandomScripts: manifest.existingScriptGroup
      ? 0
      : manifest.setups.filter((s) => s.status === 'complete').length,
    existingScriptGroup: manifest.existingScriptGroup ?? null,
    setupFailures: manifest.setups.filter((s) => s.status !== 'complete').length,
    generatedPaths: successful.length,
    generationFailures: failed.length,
    notAttemptedPaths: manifest.requestedPaths - manifest.entries.length,
    escapedPaths: successful.filter((e) => e.escaped).length,
    loopFailurePaths: successful.filter((e) => e.failureAnnouncements).length,
    threeDistinctPathSeeds: manifest.requests.filter((r) => {
      const entries = successful.filter((e) => e.script === r.script);
      return entries.length === 3 && new Set(entries.map((e) => e.pathSeed)).size === 3;
    }).length,
    threeDistinctHistories: manifest.requests.filter((r) => {
      const entries = successful.filter((e) => e.script === r.script);
      return entries.length === 3 && new Set(entries.map((e) => e.historySha256)).size === 3;
    }).length,
    solvedPaths: results.length,
    completed1: results.filter((r) => r.one?.status === 'complete').length,
    completed4: results.filter((r) => r.four?.status === 'complete').length,
    timeouts1: results.filter((r) => r.one?.status === 'timeout').length,
    timeouts4: results.filter((r) => r.four?.status === 'timeout').length,
    witnessRejections: results.filter(
      (r) =>
        r.comparison?.firstTruthExclusion1 ||
        r.comparison?.firstTruthExclusion4 ||
        r.joint1 === 'excluded' ||
        r.joint4 === 'excluded',
    ).length,
    verificationFailures: results.filter((r) => r.verification.status !== 'complete').length,
    generationSource: manifest.generationSource,
    solveSource: manifest.solveSource,
    pathsSummary: results.map((r) => ({
      id: r.request.id,
      version: r.request.version,
      one: r.one?.status ?? 'not-run',
      four: r.four?.status ?? 'not-run',
      joint1: r.joint1,
      joint4: r.joint4,
      differences: r.comparison?.different,
      witnessed: r.comparison?.witnessedConflict,
      truth1: r.comparison?.firstTruthExclusion1?.through,
      truth4: r.comparison?.firstTruthExclusion4?.through,
    })),
  };
  json(join(out, 'summary.json'), summary);
  const esc = (v: unknown) =>
    String(v ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
    );
  const rows = manifest.requests
    .map((r) => {
      const setup = manifest.setups.find((s) => s.script === r.script),
        entries = manifest.entries.filter((e) => e.script === r.script);
      return `<tr><td>s${r.script}</td><td>${r.module}${r.anniversary ? ' 周年' : ''}</td><td>${r.targetCharacters}人 / ${r.days}天 / ${r.loops}轮</td><td>${r.seed} / ${setup?.record?.acceptedSeed ?? '—'}</td><td>${setup?.status ?? '尚未生成'}</td><td>${entries.map((e) => `${e.id}：${e.status}${e.file ? ` · <a href="${e.file}">完整输入</a>` : ''}${e.escaped ? ' · 逃脱' : ''}${e.failureAnnouncements ? ' · 含失败公告' : ''}`).join('<br>') || '尚未生成'}</td></tr>`;
    })
    .join('');
  writeFileSync(
    join(out, 'scale-report.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>扩大剧本规模交叉测试</title><style>body{font:15px/1.7 system-ui;margin:28px;background:#f3f6fa;color:#173047}main{max-width:1400px;margin:auto}section{background:white;padding:22px;margin:20px 0;overflow:auto}table{width:100%;border-collapse:collapse}th,td{padding:8px;border:1px solid #cbd6e0;text-align:left;vertical-align:top}pre{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#145b9a}</style><main><h1>8–12人、4–6天、2–3轮回：随机交叉测试</h1><section><p>状态：${esc(status.status)}。计划${manifest.requestedScripts}个剧本／${manifest.requestedPaths}条路径；成功生成${summary.generatedPaths}条，生成失败${summary.generationFailures}条，未尝试${summary.notAttemptedPaths}条。完成求解1号${summary.completed1}条、4号${summary.completed4}条。每脚本3个不同随机路径种子；成功得到3条不同公开历史的脚本${summary.threeDistinctHistories}个。</p><p>基于现有randomSetup增加合法平民角色；角色不重复，初始区域、登场、数值参数、领地和复制配置按声明处理，所有扩容均经validateSetup验证。既有事件及犯人保留，日期随机分布到完整日历。新增数值参数采样最小值至最小值+4范围（同时遵守声明上限）。基础生成器仍排除配对副线，未宣称全部机制覆盖。</p><p>正向generateCase及replay必须完整；失败记录保留，不用新路径掩盖失败。每条求解前在指定冻结源重放校验。1/4串行、先后次序交替，相同输入与预算；每阶段15秒，每求解器每路径120秒。主循环没有自动调用求解：prepare、generate、run分开。真实剧本仅用于外部见证核验，不作为推理假设；未执行到终点联合校验标为not-reached。</p><p>七阶段性能见<a href="stage-performance.html">阶段报告</a>（运行求解后生成）；原始摘要<a href="summary.json">summary.json</a>，来源、种子、请求与逐路径状态<a href="manifest.json">manifest.json</a>。生成中的规则拒绝记录位于generation/*.jsonl。人工界面验收：待人类验收。</p></section><section><table><tr><th>剧本</th><th>模组</th><th>规模</th><th>请求种子／接受种子</th><th>配置状态</th><th>路径</th></tr>${rows}</table></section><section><h2>求解结果</h2><pre>${esc(JSON.stringify(summary.pathsSummary, null, 2))}</pre></section></main></html>`,
  );
  if (manifest.existingScriptGroup) {
    const file = join(out, 'scale-report.html');
    writeFileSync(file, readFileSync(file, 'utf8')
      .replace('<title>扩大剧本规模交叉测试</title>', '<title>既有剧本补充路径对照</title>')
      .replace('<main>', `<main><section><p><b>本批为既有s${manifest.existingScriptGroup.script}剧本的补充路径组，新增随机剧本数为0。</b>与原规模基线、版本复测分别计数，不重复计入新增剧本。原始剧本来源：${esc(manifest.existingScriptGroup.campaign)}。</p></section>`));
  }
  return summary;
}

async function generate(source: Source, out: string, limit: number) {
  assert.ok(Number.isSafeInteger(limit) && limit > 0, 'Invalid generation limit');
  const manifest = read<Manifest>(join(out, 'manifest.json'));
  if (manifest.generationSource)
    assert.equal(manifest.generationSource.sha256, source.sha256, 'Do not mix generation sources');
  manifest.generationSource = source;
  const { runProcess } = await load(source.root, 'scripts/engine/solver14-soak.ts');
  const save = (status: string, active: unknown = null) => {
    json(join(out, 'manifest.json'), manifest);
    json(join(out, 'status.json'), {
      status,
      pid: process.pid,
      active,
      paths: 0,
      updatedAt: new Date().toISOString(),
      generationSource: source,
    });
    report(out);
  };
  save('generating');
  for (const request of manifest.requests.slice(0, limit)) {
    let setup = manifest.setups.find((s) => s.script === request.script);
    const requestFile = join(out, 'requests', `s${request.script}.json`),
      setupFile = join(out, 'setups', `s${request.script}.json`);
    if (!setup) {
      save('generating', { script: request.script, stage: 'legal-setup' });
      const process = (await runProcess(
        [
          '--import',
          'tsx',
          here,
          '--setup-worker',
          source.root,
          requestFile,
          setupFile,
          join(out, 'generation', `s${request.script}-rejections.jsonl`),
        ],
        'generation',
        'setup',
        { perStageMs: 45000, perPathMs: 60000 },
        Number.MAX_SAFE_INTEGER,
      )) as MeasuredRun;
      setup = {
        script: request.script,
        status: process.status,
        process,
        ...(process.status === 'complete' && {
          file: `setups/s${request.script}.json`,
          record: read<SetupRecord>(setupFile),
        }),
      };
      manifest.setups.push(setup);
    }
    for (let path = 0; path < 3; path++) {
      const id = `s${request.script}-p${path}`;
      if (manifest.entries.some((e) => e.id === id)) continue;
      const mode = Math.floor((request.script * 3 + path) / 2) % 2 ? 'windows' : 'incremental';
      if (setup.status !== 'complete') {
        manifest.entries.push({ id, script: request.script, path, mode, status: 'setup-failed' });
        continue;
      }
      save('generating', { id, stage: 'forward-and-replay' });
      const file = join(out, 'cases', id + '.json');
      const generation = (await runProcess(
        ['--import', 'tsx', here, '--path-worker', source.root, setupFile, file, String(path)],
        'generation',
        mode,
        { perStageMs: 45000, perPathMs: 60000 },
        Number.MAX_SAFE_INTEGER,
      )) as MeasuredRun;
      const c = existsSync(file) ? read<CampaignCase>(file) : undefined;
      const entry: Entry = {
        id,
        script: request.script,
        path,
        mode,
        status: generation.status,
        generation,
        ...(c && {
          file: `cases/${id}.json`,
          pathSeed: c.pathSeed,
          sha256: hash(readFileSync(file)),
          historySha256: hash(JSON.stringify(c.history)),
          observations: c.history.length,
          choices: c.choices.length,
          winner: c.winner,
          escaped:
            c.winner === 'protagonists' &&
            c.history.some((o) => o.completion?.phase === 'loop-end') &&
            !c.history.some((o) => o.phase === 'final-guess'),
          failureAnnouncements: c.history.filter((o) => o.type === 'failure').length,
        }),
      };
      manifest.entries.push(entry);
      save('generating');
      emit({
        generated: id,
        status: entry.status,
        characters: setup.record!.setup.characters.length,
        observations: entry.observations,
      });
    }
  }
  const failures = manifest.entries.filter((e) => e.status !== 'complete').length;
  save(
    failures
      ? 'generated-with-failures'
      : manifest.entries.length === manifest.requestedPaths
        ? 'generated-awaiting-run'
        : 'partially-generated',
  );
  if (failures) process.exitCode = 1;
}

async function run(source: Source, out: string, limit: number) {
  assert.ok(Number.isSafeInteger(limit) && limit > 0, 'Invalid path limit');
  const manifest = read<Manifest>(join(out, 'manifest.json'));
  assert.ok(manifest.entries.length, 'Generate cases first');
  if (manifest.solveSource)
    assert.equal(
      manifest.solveSource.sha256,
      source.sha256,
      'Do not mix solver revisions in this campaign',
    );
  manifest.solveSource = source;
  json(join(out, 'manifest.json'), manifest);
  const { runProcess, comparePerformance } = await load(
    source.root,
    'scripts/engine/solver14-soak.ts',
  );
  const { compare } = await load(source.root, 'scripts/engine/solver14-campaign.ts');
  const { trueLiterals } = await load(source.root, 'scripts/engine/solver14-worker.ts');
  const budgets = { perStageMs: 15000, perPathMs: 120000 };
  let active: unknown = null;
  const save = (status: string) => {
    json(join(out, 'status.json'), {
      status,
      pid: process.pid,
      active,
      budgets,
      updatedAt: new Date().toISOString(),
      solveSource: source,
    });
    report(out);
  };
  const heartbeat = setInterval(
    () =>
      json(join(out, 'heartbeat.json'), { pid: process.pid, at: new Date().toISOString(), active }),
    5000,
  );
  save('running');
  try {
    for (const entry of manifest.entries.filter((e) => e.status === 'complete').slice(0, limit)) {
      const resultFile = join(out, 'results', entry.id + '.json.gz');
      if (existsSync(resultFile)) continue;
      const file = join(out, entry.file!);
      assert.equal(hash(readFileSync(file)), entry.sha256, 'Saved case changed');
      const c = read<CampaignCase>(file);
      active = { id: entry.id, stage: 'frozen-forward-verification' };
      save('running');
      const verification = (await runProcess(
        [
          '--import',
          'tsx',
          here,
          '--verify-worker',
          source.root,
          file,
          join(out, 'verification', entry.id + '.json'),
        ],
        'verification',
        entry.mode,
        { perStageMs: 45000, perPathMs: 60000 },
        Number.MAX_SAFE_INTEGER,
      )) as MeasuredRun;
      const request = {
        id: entry.id,
        version: 'scale-' + source.sha256.slice(0, 12),
        module: c.setup.module,
        anniversary: c.setup.anniversary,
        mode: entry.mode,
        seed: c.seed,
        pathSeed: c.pathSeed,
        source,
      };
      if (verification.status !== 'complete') {
        const skipped = (solver: string): MeasuredRun => ({
          solver,
          status: 'not-run-invalid-forward',
          mode: entry.mode,
          durationMs: 0,
          budgets,
          stages: [],
          measurements: [],
          checkpoints: [],
          error: verification.error,
        });
        writeFileSync(
          resultFile,
          gzipSync(
            JSON.stringify({
              request,
              verification,
              one: skipped('1'),
              four: skipped('4'),
              joint1: 'not-run-invalid-forward',
              joint4: 'not-run-invalid-forward',
            }),
          ),
        );
        save('running');
        continue;
      }
      const runs = new Map<string, MeasuredRun>();
      for (const solver of (entry.script * 3 + entry.path) % 2 ? ['4', '1'] : ['1', '4']) {
        active = { id: entry.id, stage: 'solve', solver };
        save('running');
        runs.set(
          solver,
          await runProcess(
            [
              '--import',
              'tsx',
              join(source.root, 'scripts/engine/solver14-soak-worker.ts'),
              'solve',
              file,
              solver,
              entry.mode,
            ],
            solver,
            entry.mode,
            budgets,
            Number.MAX_SAFE_INTEGER,
          ),
        );
      }
      const one = runs.get('1')!,
        four = runs.get('4')!,
        comparison = compare(one, four),
        speed = comparePerformance(one, four);
      const record = {
        request,
        verification,
        one,
        four,
        comparison,
        speed,
        actualJoint: trueLiterals(c.setup),
        joint1: one.joint?.result ?? 'not-reached',
        joint4: four.joint?.result ?? 'not-reached',
      };
      writeFileSync(resultFile, gzipSync(JSON.stringify(record)));
      if (
        comparison.different ||
        comparison.firstTruthExclusion1 ||
        comparison.firstTruthExclusion4 ||
        one.status !== 'complete' ||
        four.status !== 'complete' ||
        speed.some((s: any) => s.significant)
      )
        json(join(out, 'issues', entry.id + '.json'), {
          request,
          comparison,
          actualJoint: record.actualJoint,
          joint1: record.joint1,
          joint4: record.joint4,
          one: { status: one.status, stage: one.stage, error: one.error },
          four: { status: four.status, stage: four.stage, error: four.error },
          speed: speed.filter((s: any) => s.significant),
        });
      save('running');
      generateStageReport(out);
      emit({
        id: entry.id,
        one: one.status,
        four: four.status,
        differences: comparison.different,
        joint1: record.joint1,
        joint4: record.joint4,
      });
    }
    active = null;
    save('completed-requested-batch');
  } catch (error) {
    active = { error: String(error) };
    save('error');
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

async function worker(command: string, source: string, args: string[]) {
  assert.ok(['--setup-worker', '--path-worker', '--verify-worker'].includes(command));
  const { compileOfficial } = await load(source, 'packages/content/src/official/compile.ts');
  if (command === '--setup-worker') {
    const [requestFile, setupFile, rejectionFile] = args;
    const request = read<ScaleRequest>(requestFile!);
    emit({ type: 'stage', name: 'legal-setup', through: 0 });
    writeFileSync(rejectionFile!, '');
    const record = expandSetup(
      compileOfficial(request.module, request.anniversary),
      request,
      await dependencies(source),
      (rejection) => appendFileSync(rejectionFile!, JSON.stringify(rejection) + '\n'),
    );
    json(setupFile!, record);
    emit({ type: 'done' });
  } else if (command === '--path-worker') {
    const [setupFile, caseFile, pathText] = args;
    const record = read<SetupRecord>(setupFile!),
      deps = await dependencies(source);
    emit({ type: 'stage', name: 'generate-and-replay', through: 0 });
    const c = deps.generateCase(
      record.request.script,
      record.setup,
      record.acceptedSeed,
      Number(pathText),
      'scale-' + ['arrivals', 'territory', 'copy-and-transform'][record.request.theme],
    );
    json(caseFile!, c);
    assert.equal(c.forward, 'complete', 'Incomplete forward path is not a successful sample');
    assert.equal(c.replay, 'replayed');
    assert.ok(c.winner);
    emit({ type: 'done' });
  } else {
    const [caseFile, output] = args,
      c = read<CampaignCase>(caseFile!);
    const { validateSetup } = await load(source, 'packages/engine/src/runtime/setup.ts');
    const { replay } = await load(source, 'packages/engine/src/runtime/replay.ts');
    emit({ type: 'stage', name: 'frozen-forward-verification', through: c.history.length });
    const pack = compileOfficial(c.setup.module, c.setup.anniversary),
      diagnostics = validateSetup(pack, c.setup);
    assert.deepEqual(diagnostics, []);
    const result = replay(pack, {
      setup: c.setup,
      choices: c.choices,
      expectedObservations: { protagonists: c.history },
      stepBudget: 100000,
    });
    json(output!, {
      status: result.status,
      diagnostics,
      expectedWinner: c.winner,
      actualWinner: result.state?.winner,
      inputSha256: hash(readFileSync(caseFile!)),
    });
    assert.equal(result.status, 'replayed');
    assert.equal(result.state?.winner, c.winner);
    assert.ok(result.state?.winner);
    emit({ type: 'done' });
  }
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/solver14-scale-campaign.ts')) {
  const [command, first, second, third, fourth] = process.argv.slice(2);
  try {
    if (command?.startsWith('--')) await worker(command, resolve(first!), process.argv.slice(4));
    else if (command === 'prepare')
      prepare(resolve(first!), Number(second ?? 12), Number(third ?? randomInt(1, 2147480000)));
    else if (command === 'generate')
      await generate(
        sourceInfo(first!),
        resolve(second!),
        Number(third ?? Number.MAX_SAFE_INTEGER),
      );
    else if (command === 'run')
      await run(sourceInfo(first!), resolve(second!), Number(third ?? Number.MAX_SAFE_INTEGER));
    else if (command === 'report') emit(report(resolve(first!)));
    else
      throw Error(
        'Use prepare <out> [scripts=12] [seed]; generate <frozen-source> <out> [script-limit]; run <frozen-source> <out> [path-limit]; report <out>',
      );
    void fourth;
  } catch (error) {
    if (command?.startsWith('--'))
      emit({ type: 'error', error: String((error as Error).stack ?? error) });
    else console.error(error);
    process.exitCode = 1;
  }
}
