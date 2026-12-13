import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const html = process.env.SOLVER14_GUI_HTML && resolve(process.env.SOLVER14_GUI_HTML);
if (!html || !existsSync(html)) throw Error('SOLVER14_GUI_HTML must select a built independent HTML artifact');
process.env.REVIEW_FILE_UI = pathToFileURL(html).href;
const results = process.env.SOLVER14_GUI_OUTPUT
  ? resolve(process.env.SOLVER14_GUI_OUTPUT) : resolve(dirname(html), 'gui-results');
export default defineConfig({
  testDir: resolve(root, 'e2e/review'),
  testMatch: ['solver4.spec.ts', 'card-reveal.spec.ts', 'solver4-sources.spec.ts'],
  grepInvert: /@http/, workers: 1, timeout: 60000,
  reporter: [['list'], ['json', { outputFile: resolve(results, 'report.json') }]],
  outputDir: resolve(results, 'artifacts'),
  use: { offline: true, channel: 'msedge', headless: true, viewport: { width: 1440, height: 1100 },
    screenshot: 'only-on-failure', trace: 'retain-on-failure' },
});
