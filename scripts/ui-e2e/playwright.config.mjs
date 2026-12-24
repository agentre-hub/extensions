import path from 'node:path';
import { pathToFileURL } from 'node:url';

const agentreRoot = process.env.AGENTRE_REPO?.trim();
if (!agentreRoot) {
  throw new Error(
    'AGENTRE_REPO environment variable is required (path to an agentre checkout with e2e dependencies installed).',
  );
}
const { defineConfig, devices } = await import(
  pathToFileURL(path.join(agentreRoot, 'e2e/node_modules/@playwright/test/index.mjs')).href
);

const pluginDir = process.env.UI_E2E_PLUGIN_DIR;
const baseURL = process.env.UI_E2E_BASE_URL;
const outputDir = process.env.UI_E2E_OUTPUT_DIR;

if (!pluginDir || !baseURL || !outputDir) {
  throw new Error('UI plugin E2E must be launched via pnpm run test:e2e in the plugin directory');
}

export default defineConfig({
  testDir: path.join(pluginDir, 'test/e2e'),
  testMatch: [`${path.basename(pluginDir)}.spec.tsx`],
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
