import { test, expect } from '@playwright/test';
import { revealCards } from './card-reveal';

for (const module of ['FS', 'BTX'] as const)
  for (const anniversary of [false, true]) {
    test(`solver4 ${module}${anniversary ? ' anniversary' : ''} live tables and public history`, async ({
      page,
    }) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(process.env.REVIEW_FILE_UI ?? '/');
      if (anniversary) await page.getByLabel('六模组周年追加').check();
      await page.getByRole('button', { name: `新建 ${module} 测试对局`, exact: true }).click();
      const panel = page.getByRole('region', { name: '求解器4解空间', exact: true });
      await expect(panel.locator('[aria-live]')).toContainText('等待首批角色登场');
      await expect(panel.getByRole('table')).toHaveCount(0);
      await page.getByRole('button', { name: '开始游戏', exact: true }).click();
      await page.getByRole('button', { name: '继续', exact: true }).click();
      await expect(panel.locator('[aria-live]')).toContainText('等待行动牌统一翻开');
      await expect(panel.getByRole('table')).toHaveCount(0);
      await revealCards(page);
      await expect(panel.getByRole('table')).toHaveCount(3, { timeout: 15000 });
      await expect(panel.locator('[aria-live]')).toContainText(/已更新|持续求解中/);
      await expect(
        panel.getByRole('table', { name: '角色 × 初始身份', exact: true }).locator('tbody tr'),
      ).toHaveCount(module === 'FS' ? 6 : 7);
      const firstRevision = await panel.getAttribute('data-revision');
      const firstThrough = await panel.getAttribute('data-evidence-through');
      const relations = panel.getByRole('region', { name: '求解器4集合逻辑关系' });
      await expect(relations).toContainText('仅显示特殊制作限制和当前有效的联合结论');
      await expect(relations.locator('[data-kind="record"]')).toHaveCount(0);
      await expect(relations.locator('[data-kind="setup"]')).toHaveCount(module === 'BTX' ? 1 : 0);
      if (module === 'BTX') {
        await expect(relations.locator('[data-kind="setup"] > p')).toHaveText(
          '若采用规则 Y「和我签订契约吧！」，「关键人物」必须具有「少女」属性。',
        );
        await expect(relations.locator('details')).not.toHaveAttribute('open');
        await relations.getByText('依据', { exact: true }).click();
        await expect(relations.getByText('剧本制作时的特殊限制。', { exact: true })).toBeVisible();
        await relations.getByText('依据', { exact: true }).click();
        await expect(
          panel
            .getByRole('table', { name: '角色 × 初始身份', exact: true })
            .getByRole('cell', { name: '医生 · 关键人物：可能是', exact: true }),
        ).toHaveText('?');
      }
      await expect(relations).not.toContainText(
        /名额集合|联合取值|其他集合关系|关系查看范围|集合变量|因果残片/,
      );
      await expect(relations).not.toContainText(/候选集合\s*\d|分支\s*\d|\d+\s*\/\s*\d+/);
      await expect(relations).not.toContainText(/规则 Y =|规则 X =/);
      await expect(panel).not.toContainText(/求解次数|原始关系|特殊参数|证明节点/);
      await page.getByRole('button', { name: '上一步', exact: true }).click();
      await expect(panel).not.toHaveAttribute('data-revision', firstRevision!);
      await expect(panel.locator('[aria-live]')).toContainText('等待行动牌统一翻开');
      await page.getByRole('button', { name: '返回当前', exact: true }).click();
      await expect(panel).toHaveAttribute('data-revision', firstRevision!);
      await expect(panel).toHaveAttribute('data-evidence-through', firstThrough!);
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      const calls = await page.evaluate(
        () =>
          new Promise<any[]>((resolve, reject) => {
            const request = indexedDB.open('tragedy-review-log');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const db = request.result;
              const query = db.transaction('calls').objectStore('calls').getAll();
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
      expect(calls.every((c) => ['create', 'submit', 'fixture'].includes(c.method))).toBe(true);
      for (const call of calls.filter((c) => c.solverInputs)) {
        expect(call.solverInputs.solver4.opening.secret).toBeUndefined();
        expect(call.solverInputs.solver4.current.secret).toBeUndefined();
        expect(call.solverInputs.solver4.current.observations).toEqual(call.engine.observations);
        expect(call.solverInputs.solver4.current.revision).toBe(call.solverInputs.solver1.revision);
      }
      expect(errors).toEqual([]);
    });
  }
