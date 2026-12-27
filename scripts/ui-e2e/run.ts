// 界面插件浏览器测试的入口：node scripts/ui-e2e/run.ts <插件目录> [Playwright 参数…]
// 用 agentre 检出里的 Vite 起测试页（页面要用它的 SurfaceFrame 组件），再运行插件的 test/e2e/*.spec.tsx。

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
const repoRoot = path.resolve(here, '../..');
const [pluginName, ...playwrightArgs] = process.argv.slice(2);
const pluginDir = path.join(repoRoot, pluginName);
const agentreRoot = process.env.AGENTRE_REPO?.trim() ?? '';
if (!agentreRoot) {
  console.error(
    'AGENTRE_REPO environment variable is required (path to an agentre checkout with frontend dependencies installed).',
  );
  process.exit(1);
}
const playwrightCli = path.join(repoRoot, 'node_modules/@playwright/test/cli.js');
const viteBin = path.join(agentreRoot, 'frontend/node_modules/.bin/vite');

function reservePort(): Promise<number> {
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

async function waitForUrl(url: string, timeoutMs = 20_000) {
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

function waitExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    child.once('error', () => resolve(1));
    child.once('exit', (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<void> {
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
  let vite: ChildProcess | null = null;
  let failure: unknown = null;

  try {
    vite = spawn(
      viteBin,
      [
        '--config',
        path.join(here, 'vite.config.ts'),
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
    vite.stdout?.on('data', (d: Buffer) => { viteLogs += d.toString(); });
    vite.stderr?.on('data', (d: Buffer) => { viteLogs += d.toString(); });

    const viteExit = waitExit(vite);
    await Promise.race([
      waitForUrl(baseURL),
      viteExit.then((code) => {
        throw new Error(`Vite exited early (code ${code}):\n${viteLogs}`);
      }),
    ]);

    const pw = spawn(
      process.execPath,
      [
        playwrightCli,
        'test',
        '--config',
        path.join(here, 'playwright.config.ts'),
        ...playwrightArgs,
      ],
      {
        cwd: repoRoot,
        stdio: 'inherit',
        env: {
          ...process.env,
          UI_E2E_PLUGIN_DIR: pluginDir,
          UI_E2E_BASE_URL: baseURL,
          UI_E2E_OUTPUT_DIR: outputDir,
        },
      },
    );

    const pwCode = await waitExit(pw);
    if (pwCode !== 0) {
      throw new Error(`Playwright exited with code ${pwCode}`);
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
