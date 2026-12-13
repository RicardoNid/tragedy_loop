import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';

// Native directory selection requires an interactive OS dialog. Substitute that
// boundary in automation, but read every resulting JSON back from the test disk.
async function fileDirectory(page: Page, info: TestInfo) {
  const path = info.outputPath('saved-json');
  await mkdir(path, { recursive: true });
  const writes: string[] = [];
  await page.exposeFunction('writeReviewJson', async (name: string, value: string) => {
    expect(basename(name)).toBe(name);
    expect(name).toMatch(/\.json$/);
    JSON.parse(value);
    await writeFile(join(path, name), value, 'utf8');
    writes.push(name);
  });
  await page.addInitScript(() => {
    (window as any).showDirectoryPicker = async () => ({
      name: '测试诊断目录',
      getFileHandle: async (name: string) => ({
        createWritable: async () => {
          let value = '';
          return {
            write: async (data: string) => {
              value = data;
            },
            close: async () => {
              if ((window as any).failJsonWrite)
                throw new DOMException('test write denial', 'NotAllowedError');
              await (window as any).writeReviewJson(name, value);
            },
            abort: async () => {},
          };
        },
      }),
    });
  });
  return {
    writes,
    files: () => readdir(path),
    read: async (name: string) => JSON.parse(await readFile(join(path, name), 'utf8')),
  };
}
const jsonStatus = (page: Page) => page.getByRole('status', { name: 'JSON 保存状态' });
async function choose(page: Page) {
  await page.getByRole('button', { name: '选择 JSON 保存目录', exact: true }).click();
  await expect(jsonStatus(page)).toContainText('测试诊断目录');
}
async function start(page: Page) {
  await page.getByRole('button', { name: '新建 FS 测试对局' }).click();
  await page.getByRole('button', { name: '开始游戏', exact: true }).click();
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.getByRole('region', { name: '求解器4解空间', exact: true })).toContainText('等待行动牌统一翻开');
}

test('each engine operation updates one cumulative JSON per game, with no polling writes or downloads', async ({
  page,
}, info) => {
  const disk = await fileDirectory(page, info);
  let downloads = 0;
  page.on('download', () => downloads++);
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await choose(page);
  await start(page);
  expect(disk.writes).toHaveLength(3);
  const files = await disk.files();
  expect(files).toHaveLength(1);
  const saved = await disk.read(files[0]!);
  expect(saved.version).toBe(4);
  expect(saved.calls.map((call: any) => call.method)).toEqual(['create', 'submit', 'submit']);
  expect(saved.solverInputs.solver4.current.observations).toEqual(saved.engine.observations);
  await page.getByLabel('审阅笔记').fill('写入同一个 JSON');
  await page.getByRole('button', { name: '上一步', exact: true }).click();
  await page.getByRole('button', { name: '返回当前', exact: true }).click();
  await page.waitForTimeout(2200);
  expect(disk.writes).toHaveLength(3);
  expect(await disk.read(files[0]!)).toEqual(saved);
  const actions = page.getByRole('region', { name: '对局操作', exact: true });
  await actions.getByRole('button', { name: '切换到剧作家操作', exact: true }).click();
  await actions.getByRole('button', { name: '提交剧作家行动牌', exact: true }).click();
  await expect.poll(() => disk.writes.length).toBe(4);
  expect(disk.writes).toEqual([files[0], files[0], files[0], files[0]]);
  const updated = await disk.read(files[0]!);
  expect(updated.calls).toHaveLength(4);
  expect(updated.ui.review.notes).toBe('写入同一个 JSON');
  expect(Object.keys(updated.solverResults).length).toBeGreaterThan(0);
  expect(updated.solverInputs.solver4.current.observations).toEqual(updated.engine.observations);
  await page.getByRole('button', { name: '新建 FS 测试对局' }).click();
  await expect.poll(async () => (await disk.files()).length).toBe(2);
  expect(await disk.files()).toHaveLength(2);
  expect(await disk.read(files[0]!)).toEqual(updated);
  expect(downloads).toBe(0);
});

test('selecting a directory later saves the latest complete run once; cancel keeps that directory', async ({
  page,
}, info) => {
  const disk = await fileDirectory(page, info);
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await start(page);
  await expect(jsonStatus(page)).toContainText('JSON 未写入磁盘');
  expect(await disk.files()).toEqual([]);
  await choose(page);
  expect(disk.writes).toHaveLength(1);
  expect((await disk.read(disk.writes[0]!)).calls).toHaveLength(3);
  await page.evaluate(() => {
    (window as any).showDirectoryPicker = async () => {
      throw new DOMException('cancel', 'AbortError');
    };
  });
  await page.getByRole('button', { name: '更换 JSON 保存目录' }).click();
  await expect(jsonStatus(page)).toContainText('已写入 JSON');
  expect(disk.writes).toHaveLength(1);
  const actions = page.getByRole('region', { name: '对局操作', exact: true });
  await actions.getByRole('button', { name: '切换到剧作家操作', exact: true }).click();
  await actions.getByRole('button', { name: '提交剧作家行动牌', exact: true }).click();
  await expect.poll(() => disk.writes.length).toBe(2);
  expect(disk.writes).toHaveLength(2);
  expect(new Set(disk.writes).size).toBe(1);
});

test('file errors retain pending JSON without timed retry; next operation and manual retry recover', async ({
  page,
}, info) => {
  const disk = await fileDirectory(page, info);
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await choose(page);
  await page.evaluate(() => {
    (window as any).failJsonWrite = true;
  });
  await page.getByRole('button', { name: '新建 FS 测试对局' }).click();
  await expect(jsonStatus(page)).toContainText('JSON 写入失败');
  await expect(page.getByRole('status', { name: '浏览器备份' })).toContainText('备份已保存');
  await page.evaluate(() => {
    (window as any).failJsonWrite = false;
  });
  await page.waitForTimeout(2000);
  expect(disk.writes).toHaveLength(0);
  await page.getByRole('button', { name: '开始游戏', exact: true }).click();
  await expect(jsonStatus(page)).toContainText('已写入 JSON');
  expect(disk.writes).toHaveLength(1);
  const before = await disk.read(disk.writes[0]!);
  expect(before.calls).toHaveLength(2);
  await page.evaluate(() => {
    (window as any).failJsonWrite = true;
  });
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await expect(jsonStatus(page)).toContainText('JSON 写入失败');
  expect(await disk.read(disk.writes[0]!)).toEqual(before);
  await page.evaluate(() => {
    (window as any).failJsonWrite = false;
  });
  await page.getByRole('button', { name: '重试 JSON 保存' }).click();
  await expect(jsonStatus(page)).toContainText('已写入 JSON');
  expect(disk.writes).toHaveLength(2);
  expect((await disk.read(disk.writes[0]!)).calls).toHaveLength(3);
  expect(await disk.files()).toHaveLength(1);
});

test('browser backup failure does not prevent the JSON file from being saved', async ({
  page,
}, info) => {
  const disk = await fileDirectory(page, info);
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await choose(page);
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = () => {
      throw new DOMException('test quota failure', 'QuotaExceededError');
    };
  });
  await page.getByRole('button', { name: '新建 FS 测试对局' }).click();
  await expect(page.getByRole('status', { name: '浏览器备份' })).toContainText('备份失败');
  await expect(jsonStatus(page)).toContainText('已写入 JSON');
  expect((await disk.read(disk.writes[0]!)).calls).toHaveLength(1);
});

test('unsupported file access is explicit and does not silently download duplicate files', async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as any).showDirectoryPicker = undefined;
  });
  let downloads = 0;
  page.on('download', () => downloads++);
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await expect(page.getByRole('button', { name: '选择 JSON 保存目录' })).toBeDisabled();
  await expect(jsonStatus(page)).toContainText('不支持直接更新文件');
  await page.getByRole('button', { name: '新建 FS 测试对局' }).click();
  expect(downloads).toBe(0);
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出审阅记录', exact: true }).click();
  const exported = JSON.parse(await readFile((await (await pending).path())!, 'utf8'));
  expect(exported.histories.p0).toHaveLength(1);
});
