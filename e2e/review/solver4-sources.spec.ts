import { test, expect } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { revealCards } from './card-reveal';

test('source rule report opens offline and filters both arrival dependencies', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(pathToFileURL(resolve('docs/architecture/solver4-source-tracing.html')).href);
  await expect(page.getByRole('heading', { name: '求解器4：来源追溯与登场影响' })).toBeVisible();
  await page.locator('#pack').selectOption('2');
  await page.locator('#query').fill('巨大定时炸弹X');
  await page.locator('#impact').selectOption('independent');
  await expect(page.locator('#rows')).toContainText('巨大定时炸弹X');
  await expect(page.locator('#rows')).not.toContainText('需核对');
  await page.locator('#query').fill('神灵');
  await page.locator('#impact').selectOption('deity');
  await expect(page.locator('#rows')).toContainText('神灵');
  await page.locator('#rows details').first().locator('summary').click();
  await expect(page.locator('#rows')).toContainText('enterLoop');
  await page.locator('#pack').selectOption({ label: 'MZ 标准版' });
  await page.locator('#query').fill('sameAreaIncidentSuppression');
  await expect(page.locator('#rows')).toContainText('预言家');
  await page.locator('#rows details').first().locator('summary').click();
  await expect(page.locator('#rows')).toContainText('已登场且存活');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('solver4 offline screen exposes source trace and explicit roster basis', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await page.getByRole('button', { name: '新建 FS 测试对局', exact: true }).click();
  await page.getByRole('button', { name: '开始游戏', exact: true }).click();
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await revealCards(page);
  const panel = page.getByRole('region', { name: '求解器4解空间', exact: true });
  await expect(panel.getByRole('table', { name: '角色 × 初始身份', exact: true })).toBeVisible({ timeout: 15000 });
  await panel.locator('.solver4-sources > summary').click();
  await expect(panel.getByLabel('查找来源')).toBeVisible();
  await expect(panel.locator('.solver4-sources')).toContainText('当前结论以已公开角色为条件');
  await panel.getByRole('combobox', { name: '来源判断', exact: true }).selectOption('excluded');
  await expect(panel.locator('.solver4-sources')).toContainText('显示前');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
