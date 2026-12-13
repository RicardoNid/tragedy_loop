import { test, expect } from '@playwright/test';
import { revealCards } from './card-reveal';

test('local BTX creates no solver4 worker until all action cards are revealed', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).createdWorkers = 0;
    const Original = Worker;
    (window as any).Worker = class extends Original {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        (window as any).createdWorkers++;
      }
    };
  });
  await page.goto(process.env.REVIEW_FILE_UI ?? '/');
  await page.getByRole('button', { name: '新建 BTX 测试对局', exact: true }).click();
  await page.getByRole('button', { name: '开始游戏', exact: true }).click();
  await page.getByRole('button', { name: '继续', exact: true }).click();
  const panel = page.getByRole('region', { name: '求解器4解空间', exact: true });
  await expect(panel).toContainText('等待行动牌统一翻开');
  await expect(panel.getByRole('table')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).createdWorkers)).toBe(1);
  await revealCards(page);
  await expect(panel.getByRole('table')).toHaveCount(3);
  expect(await page.evaluate(() => (window as any).createdWorkers)).toBe(2);
  await expect(panel).toHaveAttribute('data-evidence-through', /[1-9]\d*/);
  await expect(panel).not.toContainText('等待行动牌统一翻开');
});
