// 界面插件浏览器测试的共用入口，由各插件目录下的 pnpm run test:e2e 启动：
// 用 agentre 检出里的 Vite 起测试页，再用其中的 Playwright 运行该插件的 test/e2e/<插件名>.spec.tsx。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = process.cwd();
const pluginName = path.basename(pluginDir);
const agentreRoot = process.env.AGENTRE_REPO?.trim();
if (!agentreRoot) {
  console.error(
    'AGENTRE_REPO environment variable is required (path to an agentre checkout with frontend and e2e dependencies installed).',
  );
  process.exit(1);
}
const playwrightCli = path.join(agentreRoot, 'e2e/node_modules/@playwright/test/cli.js');
const viteBin = path.join(agentreRoot, 'frontend/node_modules/.bin/vite');

function reservePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForUrl(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function waitExit(child) {
  return new Promise((resolve) => {
    child.once('error', (err) => resolve({ code: 1, err }));
    child.once('exit', (code, signal) => resolve({ code: code ?? 1, signal }));
  });
}

async function main() {
  if (!fs.existsSync(playwrightCli)) {
    throw new Error(`Playwright CLI not found at ${playwrightCli}`);
  }
  if (!fs.existsSync(viteBin)) {
    throw new Error(`Vite binary not found at ${viteBin}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `agentre-${pluginName}-e2e-`));
  const outputDir = path.join(tmpDir, 'pw-out');
  fs.mkdirSync(outputDir, { recursive: true });

  const port = await reservePort();
  const baseURL = `http://127.0.0.1:${port}`;
  let vite = null;
  let failure = null;

  try {
    vite = spawn(
      viteBin,
      [
        '--config',
        path.join(here, 'vite.config.mjs'),
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--strictPort',
      ],
      {
        cwd: path.join(agentreRoot, 'frontend'),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, AGENTRE_REPO: agentreRoot, UI_E2E_PLUGIN_DIR: pluginDir },
      },
    );

    let viteLogs = '';
    vite.stdout.on('data', (d) => { viteLogs += d.toString(); });
    vite.stderr.on('data', (d) => { viteLogs += d.toString(); });

    const viteExit = waitExit(vite);
    await Promise.race([
      waitForUrl(baseURL),
      viteExit.then((res) => {
        throw new Error(`Vite exited early (code ${res.code}):\n${viteLogs}`);
      }),
    ]);

    const pw = spawn(
      process.execPath,
      [
        playwrightCli,
        'test',
        '--config',
        path.join(here, 'playwright.config.mjs'),
        ...process.argv.slice(2),
      ],
      {
        cwd: path.join(agentreRoot, 'e2e'),
        stdio: 'inherit',
        env: {
          ...process.env,
          NODE_PATH: path.join(agentreRoot, 'e2e/node_modules'),
          AGENTRE_REPO: agentreRoot,
          UI_E2E_PLUGIN_DIR: pluginDir,
          UI_E2E_BASE_URL: baseURL,
          UI_E2E_OUTPUT_DIR: outputDir,
        },
      },
    );

    const pwResult = await waitExit(pw);
    if (pwResult.code !== 0) {
      throw new Error(`Playwright exited with code ${pwResult.code}`);
    }
  } catch (err) {
    failure = err;
  } finally {
    if (vite && vite.exitCode === null) {
      vite.kill('SIGTERM');
    }
    if (!failure) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (failure) {
    console.error(failure instanceof Error ? failure.message : String(failure));
    process.exit(1);
  }
}

await main();
