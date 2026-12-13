import { expect, type Page } from '@playwright/test';

export async function revealCards(page: Page) {
  const actions = page.getByRole('region', { name: '对局操作', exact: true });
  await actions.getByRole('button', { name: '切换到剧作家操作', exact: true }).click();
  await actions.getByRole('button', { name: '提交剧作家行动牌', exact: true }).click();
  for (const name of ['主人公 1', '主人公 2', '主人公 3']) {
    await page.getByRole('button', { name, exact: true }).click();
    const button = actions.getByRole('button', { name: '盖放行动牌', exact: true });
    await expect(button).toBeEnabled();
    await expect(page.getByRole('region', { name: '求解器4解空间', exact: true })).toContainText('等待行动牌统一翻开');
    await button.click();
  }
}
