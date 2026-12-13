import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

async function downloadRun(page: Page, button: string) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: button, exact: true }).click();
  return JSON.parse(await readFile((await (await pending).path())!, 'utf8'));
}
async function start(page: Page) {
  await page.getByRole('button', { name: '新建 FS 测试对局' }).click();
  await page.getByRole('button', { name: '开始游戏', exact: true }).click();
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.getByRole('region', { name: '求解器4解空间', exact: true })).toContainText('等待行动牌统一翻开');
}
async function storedCalls(page: Page) {
  return page.evaluate(
    () =>
      new Promise<any[]>((resolve, reject) => {
        const request = indexedDB.open('tragedy-review-log');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result,
            query = db.transaction('calls').objectStore('calls').getAll();
          query.onsuccess = () => {
            db.close();
            resolve(query.result);
          };
          query.onerror = () => {
            db.close();
            reject(query.error);
          };
        };
      }),
  );
}
test('one saved call per engine operation; idle polling and inspection never write', async ({
  page,
}) => {
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await start(page);
  const calls = await storedCalls(page);
  expect(calls).toHaveLength(3);
  expect(calls.map((c) => c.method).sort()).toEqual(['create', 'submit', 'submit']);
  await page.evaluate(() => {
    (window as any).logWrites = 0;
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      (window as any).logWrites++;
      return original.apply(this, args);
    };
  });
  await page.getByLabel('审阅笔记').fill('死亡后关键人物应确定');
  await page.getByRole('button', { name: '上一步', exact: true }).click();
  await page.getByRole('button', { name: '返回当前', exact: true }).click();
  await page.waitForTimeout(2200); // Span several UI polling cycles; absence of writes is the assertion.
  expect(await storedCalls(page)).toEqual(calls);
  expect(await page.evaluate(() => (window as any).logWrites)).toBe(0);
  const actions = page.getByRole('region', { name: '对局操作', exact: true });
  await actions.getByRole('button', { name: '切换到剧作家操作', exact: true }).click();
  await actions.getByRole('button', { name: '提交剧作家行动牌', exact: true }).click();
  expect(await storedCalls(page)).toHaveLength(4);
  expect(await page.evaluate(() => (window as any).logWrites)).toBe(2); // one games row and one calls row in one transaction
  await page.reload();
  const saved = await downloadRun(page, '导出最近诊断（含剧透）');
  expect(saved.version).toBe(4);
  expect(saved.ui.review.notes).toContain('关键人物');
  expect(saved.engine.choices).toHaveLength(3);
  for (const call of saved.calls) {
    expect(call.status).toBe('completed');
    expect(call.solverInputs.solver4.current.observations).toEqual(call.engine.observations);
    expect(call.solverInputs.solver4.current.revision).toBe(call.solverInputs.solver1.revision);
    expect(call.solverInputs.solver4.current.secret).toBeUndefined();
  }
});
test('ordinary review export includes the current public solver results and notes without a polling save', async ({
  page,
}) => {
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await start(page);
  await page.getByLabel('审阅笔记').fill('检查求解器输出');
  const data = await downloadRun(page, '导出审阅记录');
  expect(data.notes).toContain('求解器输出');
  expect(
    Object.values(data.solverResults).some(
      (v: any) => v.solver4?.status === 'awaiting-reveal',
    ),
  ).toBe(true);
  expect(JSON.stringify(data)).not.toContain('"secret"');
  expect(await storedCalls(page)).toHaveLength(3);
});
test('failed storage has no timed retry; the next engine operation recovers once', async ({
  page,
}) => {
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    (window as any).failRunStorage = true;
    IDBObjectStore.prototype.put = function (...args) {
      if ((window as any).failRunStorage)
        throw new DOMException('test quota failure', 'QuotaExceededError');
      return original.apply(this, args);
    };
  });
  await page.getByRole('button', { name: '新建 FS 测试对局' }).click();
  await expect(page.getByRole('status', { name: '浏览器备份' })).toContainText('浏览器备份失败');
  await page.evaluate(() => {
    (window as any).failRunStorage = false;
  });
  await page.waitForTimeout(2000);
  expect(await storedCalls(page)).toHaveLength(0);
  await page.getByRole('button', { name: '开始游戏', exact: true }).click();
  await expect(page.getByRole('status', { name: '浏览器备份' })).toContainText('浏览器备份已保存');
  expect(await storedCalls(page)).toHaveLength(2);
});
test('failed creation is saved once and survives reload', async ({ page }) => {
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await page.getByText('导入测试剧本', { exact: true }).click();
  await page
    .getByRole('textbox', { name: '剧本 JSON' })
    .fill(JSON.stringify({ module: 'invalid' }));
  await page.getByRole('button', { name: '校验并开局' }).click();
  await expect(page.getByRole('status', { name: '浏览器备份' })).toContainText('浏览器备份已保存');
  expect(await storedCalls(page)).toHaveLength(1);
  await page.reload();
  const log = await downloadRun(page, '导出最近诊断（含剧透）');
  expect(log.calls).toHaveLength(1);
  expect(log.calls[0]).toMatchObject({ method: 'create', status: 'error' });
});
test('multiple sessions remain separately exportable', async ({ page }) => {
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await start(page);
  const firstId = (await storedCalls(page))[0].gameId;
  await start(page);
  await page.reload();
  const latest = await downloadRun(page, '导出最近诊断（含剧透）');
  expect(latest.id).not.toBe(firstId);
  expect(latest.calls).toHaveLength(3);
  await page.getByText('本地运行记录（含剧透）', { exact: true }).click();
  await page.getByRole('combobox', { name: '已保存的运行' }).selectOption(firstId);
  const old = await downloadRun(page, '导出所选运行记录');
  expect(old.id).toBe(firstId);
  expect(old.calls).toHaveLength(3);
});
test('version one records remain exportable after database upgrade', async ({ page }) => {
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('tragedy-review-log', 1);
        request.onupgradeneeded = () =>
          request.result
            .createObjectStore('games', { keyPath: 'id' })
            .createIndex('updated', 'updated');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result,
            tx = db.transaction('games', 'readwrite');
          tx.objectStore('games').put({
            id: 'legacy-run',
            updated: 1,
            engine: { setup: { module: 'FS' } },
            checkpoints: [],
            calculations: [],
            passes: { 1: { status: 'exact' } },
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
        };
      }),
  );
  const data = await downloadRun(page, '导出最近诊断（含剧透）');
  expect(data.id).toBe('legacy-run');
  expect(data.passes['1'].status).toBe('exact');
  expect(data.calls).toEqual([]);
});
