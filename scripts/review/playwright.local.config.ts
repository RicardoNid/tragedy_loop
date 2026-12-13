import { defineConfig } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
process.env.REVIEW_FILE_UI = pathToFileURL(resolve('tragedy-test-ui.html')).href;
export default defineConfig({
  testDir: '../../e2e/review',
  grepInvert: /@http/,
  workers: 1,
  timeout: 60000,
  reporter: process.env.REVIEW_JSON_REPORT
    ? [['list'], ['json', { outputFile: process.env.REVIEW_JSON_REPORT }]]
    : 'list',
  outputDir: '../../products/review/local-browser-results',
  use: {
    offline: true,
    channel: 'msedge',
    headless: true,
    viewport: { width: 1440, height: 1100 },
  },
});
