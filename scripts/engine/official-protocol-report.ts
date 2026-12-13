/** Strict, versioned evidence for unchanged legacy commands. Never overwrites
 * the reviewed tutorial histories, their metadata or source provenance. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtures, hash, type History } from '../../tests/engine/official-harness.js';
import { buildOfficialProtocolManifest, reviewedProtocolHistories } from '../../tests/engine/official-protocol-migration.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = resolve(root, 'products/engine/official-protocol');
const historyPath = resolve(root, 'products/engine/tutorials/histories.json');
const metadataPath = resolve(root, 'products/engine/tutorials/verification.json');
const historyBytes = readFileSync(historyPath), metadataBytes = readFileSync(metadataPath);
const histories = JSON.parse(historyBytes.toString('utf8')) as History[];
const metadata = JSON.parse(metadataBytes.toString('utf8')) as { historiesHash: string; fixturesHash: string };
assert.equal(hash(histories), metadata.historiesHash);
assert.equal(hash(fixtures), metadata.fixturesHash);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? files(resolve(directory, entry.name)) : [resolve(directory, entry.name)]);
const inputs = [...files(resolve(root, 'packages/engine/src/runtime')), ...files(resolve(root, 'packages/content/src')),
  ...files(resolve(root, 'packages/contracts/src')), resolve(root, 'tests/engine/official-harness.ts'),
  resolve(root, 'tests/engine/official-protocol-migration.ts'), resolve(root, 'tests/engine/official-protocol.test.ts'),
  resolve(root, 'scripts/engine/official-protocol-report.ts')].sort();
const fingerprint = () => inputs.map(path => ({ path: relative(root, path).replaceAll('\\', '/'), sha256: sha(readFileSync(path)) }));
const started = new Date().toISOString(), before = fingerprint();
const manifest = buildOfficialProtocolManifest(histories);
reviewedProtocolHistories(histories, manifest);
assert.deepEqual(fingerprint(), before, 'Runtime or migration inputs changed during verification');
assert(readFileSync(historyPath).equals(historyBytes), 'Old histories changed during verification');
assert(readFileSync(metadataPath).equals(metadataBytes), 'Old tutorial metadata changed during verification');
const report = { ...manifest, generated: { started, ended: new Date().toISOString(), inputs: before,
  sourceFiles: [{ path: relative(root, historyPath).replaceAll('\\', '/'), sha256: sha(historyBytes) },
    { path: relative(root, metadataPath).replaceAll('\\', '/'), sha256: sha(metadataBytes) }],
  mode: 'unchanged-original-commands', hashBridgePassed: true, budgetResumeRetryAcceptance: 'run official-harness.verify separately',
  humanAcceptance: '待人类验收' } };
const esc = (value: unknown) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const tables = manifest.entries.map(entry => {
  const h = entry.history;
  return `<details><summary>${esc(h.scenario)} · ${esc(h.winner)} · ${h.steps.length} 条原命令 · 旧协议兼容</summary>
  <p>赢家、轮、日、完整事件数组：与旧记录一致。旧规则摘要：<code>${entry.sourceRuleDigest}</code>；当前规则摘要：<code>${h.ruleDigest}</code>。</p>
  <p>原历史摘要：<code>${entry.sourceHistoryHash}</code>；当前完整历史摘要：<code>${entry.currentHistoryHash}</code>。</p>
  <div class="scroll"><table><thead><tr><th>检查点</th><th>旧状态摘要</th><th>新完整状态摘要</th><th>精确桥接结果</th></tr></thead><tbody>${entry.checkpoints.map(point =>
    `<tr><td>${point.step < 0 ? '初始' : '命令 ' + point.step}</td><td><code>${point.previous.state}</code></td><td><code>${point.current.state}</code></td><td>状态及五方视图通过；completion ${point.omitted.completionFields} 个；卡牌完成标记 ${point.omitted.cardsComplete ? 'yes' : '无'}${point.omitted.visibleBoardSnapshots.length ? '<br>严格事件盘面快照：' + point.omitted.visibleBoardSnapshots.map(snapshot => esc(snapshot.path + ' / ' + snapshot.fields.join(', '))).join('；') : ''}</td></tr>`).join('')}</tbody></table></div></details>`;
}).join('');
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>官方旧历史协议兼容证据</title>
<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;max-width:1180px;margin:32px auto;padding:0 20px;line-height:1.7;background:#f5f7fa;color:#172c42}section,details{background:white;padding:18px;margin:18px 0;border-radius:8px}summary{cursor:pointer;font-weight:700}.notice{border-left:5px solid #b76517;padding:14px;background:#fff3df}code{overflow-wrap:anywhere}table{border-collapse:collapse;width:100%;font-size:12px}td,th{border:1px solid #c8d3df;padding:8px;text-align:left;vertical-align:top}.scroll{overflow:auto}a{color:#1758a4}</style></head><body>
<h1>官方旧历史：严格协议兼容证据</h1><p>生成时间：${esc(new Date(report.generated.ended).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }))}（北京时间）</p>
<p class="notice">这是共用规则内核的旧命令与协议兼容证据，覆盖八个模组的既有官方对局，不表示全部规则均已独立验收。人工验收：待人类验收。</p>
<section><h2>结果与边界</h2><p>${manifest.games} 局、${manifest.commands} 条原始完整命令全部合法；${manifest.checkpoints} 个完整状态及 ${manifest.views} 个五方视图均与旧固定摘要完成严格桥接。每局赢家、轮、日和完整事件数组一致。没有重新选动作、重绑定决策ID或改变旧期望。</p>
<p>v2 只允许四类差异：还原旧 ruleDigest；删除各观察通道公告新增的 completion 字段；删除值严格为 yes 且 cards-part 为 3 的 cards-complete 标记；对已审核的事件起点盘面快照删除新增的 attachments/curses 字段。其他状态、视图、私有字段、命令和顺序差异立即失败。后续预算、JSON 恢复和重试仍对当前完整检查点比较，不删除新字段。</p>
<p>事件快照迁移仅限 HSA 已发生「失踪」、尚未结算的第 0 步原生选择窗口，路径为 batch.frames[*].bound.beforeVisible。JSON 必须规范化，字段和嵌套项有严格结构；角色、区域、指示物、EX 与全部新增附件/诅咒牌必须逐值等于尚未变化的入口盘面。缺失、伪造、额外字段、错误类型、已推进步骤及其他作用域均拒绝。旧 16 局实际只有 HSA-01G 的命令 10、33、53、73 共 4 个检查点新增 curses；没有 attachments 差异，原有公开公告完全一致。</p>

<p>旧 historiesHash：<code>${manifest.sourceHistoriesHash}</code>。原 tutorials/histories.json、verification.json 和来源材料未改动。当前完整 historiesHash：<code>${manifest.historiesHash}</code>。输入文件检查前后相同。</p>
<p><a href="manifest.json">版本化清单：原命令、旧/新完整检查点及来源绑定</a>。复现：<code>pnpm exec tsx scripts/engine/official-protocol-report.ts</code>；回归：<code>pnpm exec tsx --test tests/engine/official-protocol.test.ts</code>。本工具仅写本独立报告目录。</p></section>
<section><h2>逐检查点桥接</h2>${tables}</section></body></html>`;
mkdirSync(output, { recursive: true });
writeFileSync(resolve(output, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
writeFileSync(resolve(output, 'index.html'), html);
console.log(JSON.stringify({ output, games: manifest.games, commands: manifest.commands,
  checkpoints: manifest.checkpoints, views: manifest.views, sourceHistoriesHash: manifest.sourceHistoriesHash }));
