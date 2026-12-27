import path from 'node:path';

import { defineConfig, devices } from '@playwright/test';

const pluginDir = process.env.UI_E2E_PLUGIN_DIR;
const baseURL = process.env.UI_E2E_BASE_URL;
const outputDir = process.env.UI_E2E_OUTPUT_DIR;

if (!pluginDir || !baseURL || !outputDir) {
  throw new Error('UI plugin E2E must be launched via pnpm test:e2e');
}

export default defineConfig({
  testDir: path.join(pluginDir, 'test/e2e'),
  testMatch: ['*.spec.tsx'],
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  outputDir,
  reporter: [['list']],
  use: {
    baseURL,
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
