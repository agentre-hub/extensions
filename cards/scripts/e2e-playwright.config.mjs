import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const agentreRoot = process.env.AGENTRE_REPO?.trim();
if (!agentreRoot) {
  throw new Error(
    'AGENTRE_REPO environment variable is required (path to an agentre checkout with e2e dependencies installed).',
  );
}
const { defineConfig, devices } = await import(
  pathToFileURL(path.join(agentreRoot, 'e2e/node_modules/@playwright/test/index.mjs')).href
);

const here = path.dirname(fileURLToPath(import.meta.url));
const baseURL = process.env.CARDS_E2E_BASE_URL;
const outputDir = process.env.CARDS_E2E_OUTPUT_DIR;

if (!baseURL || !outputDir) {
  throw new Error('cards E2E must be launched via cards/scripts/run-e2e.mjs');
}

export default defineConfig({
  testDir: path.resolve(here, '../test/e2e'),
  testMatch: ['cards.spec.tsx'],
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
