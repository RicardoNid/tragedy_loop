import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
const installed = existsSync(chromium.executablePath());
const browser = await chromium.launch(
  installed ? {} : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' },
);
const url = new URL('../../products/decision/index.html', import.meta.url).href;
try {
  for (const width of [1366, 390]) {
    const p = await browser.newPage({ viewport: { width, height: 860 } });
    p.setDefaultTimeout(20000);
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('request', (r) => {
      if (/^https?:/.test(r.url())) errors.push(r.url());
    });
    const button = (text) => p.getByRole('button', { name: text });
    const adopt = button('一键采纳建议');
    const strict = width === 390;
    const layout = async () =>
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const reveal = async (re) => {
      await button(re).waitFor();
      assert.equal(await adopt.count(), 0);
      assert.equal(await p.locator('.sheet,.advice,.manual,.history,.secret').count(), 0);
      assert.doesNotMatch(await p.locator('body').innerText(), /关键人物|杀手|负责禁止密谋/);
      await button(re).click();
      await p.locator('.manual').waitFor();
    };
    const row = async (i, card, target) => {
      await p.getByLabel('行动牌 ' + i).selectOption(card);
      await p.getByLabel('放置位置 ' + i).selectOption(target);
    };
    const play = async () => button('确认盖牌').click();
    await p.goto(url);
    await button(/开始对局/).waitFor();
    await layout();
    assert.equal(await p.locator('h2').innerText(), '初学者剧本');
    if (strict) await button(/严格分席/).click();
    await button(/开始对局/).click();
    const stepCount = strict ? 3 : 1;
    for (let loop = 1; loop <= stepCount; loop++) {
      await button('进入第 ' + loop + ' 轮').waitFor();
      if (strict && loop === 1) await p.getByLabel('禁止密谋分工').selectOption('p1');
      await layout();
      await button('进入第 ' + loop + ' 轮').click();
      await reveal(/我是剧作家/);
      for (let day = 1; day <= (strict ? 1 : 3); day++) {
        await p.locator('.secret').waitFor();
        assert.match(await p.locator('.secret').innerText(), /谋杀计划/);
        assert.doesNotMatch(await p.locator('.manual').innerText(), /轮前约定/);
        assert.equal(await p.locator('.person').count(), 6);
        assert.ok(await button('确认盖牌').isDisabled());
        if (loop === 1 && day === 1) {
          await p.locator('[data-status=ready],[data-status=waiting]').waitFor();
          const text = await p.locator('.advice h3').innerText();
          if (strict && text === '暂不推荐') {
            assert.equal(await adopt.count(), 0);
            assert.match(await p.locator('.advice').innerText(), /各批次结果未稳定/);
          } else {
            assert.equal(text.split('→').length, 4);
            assert.ok(await adopt.isVisible());
          }
          assert.equal(await p.getByLabel('行动牌 1').inputValue(), '');
        }
        await row(1, 'mastermind-0', 'hospital');
        assert.ok(await p.getByLabel('放置位置 2').locator('option[value=hospital]').isDisabled());
        await row(2, 'mastermind-1', strict ? 'girlStudent' : 'city');
        await row(3, 'mastermind-6', 'shrine');
        await layout();
        await play();
        for (let step = 0; step < 3; step++) {
          const actor = 'p' + ((day + loop + step - 2) % 3);
          if (strict || !step) await reveal(/我是主人公/);
          await p
            .getByLabel('行动牌 1')
            .locator('option[value="' + actor + '-0"]')
            .waitFor({ state: 'attached' });
          assert.equal(await p.locator('.secret').count(), 0);
          assert.doesNotMatch(await p.locator('.sheet').innerText(), /关键人物|杀手|杀人狂/);
          assert.equal(await p.locator('.play.m').filter({ hasText: '盖牌' }).count(), 3);
          if (step) {
            assert.equal(
              await p
                .locator('.play:not(.m)')
                .filter({ hasText: strict ? '盖牌' : '横向移动' })
                .count(),
              step,
            );
          }
          if (strict && loop === 1)
            assert.match(await p.locator('.manual').innerText(), /主人公 2负责禁止密谋/);
          if (loop === 1 && day === 1 && step === 0) {
            await p.locator('[data-status=ready],[data-status=waiting]').waitFor();
            if (!strict) assert.match(await p.locator('.advice h3').innerText(), /→/);
            assert.equal(await p.getByLabel('行动牌 1').inputValue(), '');
          }
          await row(1, actor + '-0', ['hospital', 'city', 'school'][step]);
          if (loop === 1 && day === 1 && step === 0) {
            await button('重新计算').click();
            await button('暂停').click();
            await p.locator('[data-status=paused]').waitFor();
            assert.equal(await adopt.count(), 0);
            assert.equal(await p.getByLabel('行动牌 1').inputValue(), actor + '-0');
          }
          await layout();
          await play();
        }
        await reveal(/我是剧作家/);
        assert.match(await p.locator('.history').innerText(), /横向移动/);
        await button('结束本阶段').click();
        await button('确认行动').click();
      }
    }
    await p.getByRole('heading', { name: strict ? '剧作家获胜' : '主人公获胜' }).waitFor();
    assert.equal(await p.locator('.manual,.advice,.secret').count(), 0);
    if (!strict) assert.match(await p.locator('.history').innerText(), /自杀/);
    await layout();
    await button('重新开局').click();
    await button(/开始对局/).waitFor();
    if (!strict) {
      // Follow the displayed recommendations through reveal. Even a different
      // draft in the manual form must not change what the player adopts.
      await button(/开始对局/).click();
      await button('进入第 1 轮').click();
      await reveal(/我是剧作家/);
      const cards = [];
      for (const owner of ['剧作家', '主人公 1', '主人公 2', '主人公 3']) {
        await p.getByRole('heading', { name: owner + ' · 盖牌' }).waitFor();
        await adopt.waitFor();
        const plays = await p.locator('.advice h3 span').allTextContents();
        assert.equal(plays.length, owner === '剧作家' ? 3 : 1);
        cards.push(...plays.map((play) => owner + ' ' + play));
        if (owner === '剧作家') await row(1, 'mastermind-0', 'hospital');
        assert.ok(await button('确认盖牌').isDisabled());
        await adopt.click();
        if (owner === '剧作家') await reveal(/我是主人公 1/);
      }
      await reveal(/我是剧作家/);
      const flipped = await p.locator('.history').innerText();
      for (const card of cards) assert.ok(flipped.includes(card), card);
      await adopt.waitFor();
      assert.equal(await p.locator('.advice h3').innerText(), '结束本阶段');
      assert.ok(await button('确认行动').isDisabled());
      await adopt.click();
      await button('进入第 2 轮').waitFor();
      assert.equal(await adopt.count(), 0);
      await button('进入第 2 轮').click();
      await reveal(/我是剧作家/);
      await adopt.click();
      await reveal(/我是主人公 2/);
      await p.locator('[data-status=ready],[data-status=waiting]').waitFor();
      assert.equal(await p.locator('.advice h3').innerText(), '禁止移动 → 女学生');
      assert.match(await p.locator('.metrics').innerText(), /核验局面 16.*完整试算 96/);
      await adopt.click();
      await p.getByRole('heading', { name: '主人公 3 · 盖牌' }).waitFor();
      assert.equal(await p.locator('.play:not(.m)').count(), 1);
      assert.match(await p.locator('.play:not(.m)').innerText(), /主人公 2 · 禁止移动/);
      console.log('FS-01G loop 2 day 1 shared recommendation and single-seat adoption passed');
      console.log('One-click adoption passed for both sides and the ability menu');
    }
    assert.deepEqual(errors, []);
    await p.close();
    console.log(
      'FS-01G offline, ' +
        width +
        'px, ' +
        (strict ? 'seat / three loops' : 'team / three days') +
        ' passed',
    );
  }
} finally {
  await browser.close();
}
