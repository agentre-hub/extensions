// 按 app.json 的启动命令运行打包后的产物，用真实 HTTP 走一遍。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { listenLocal, RUNTIME_NODE, stopChild, waitFor } from '../../lib/test/support.ts';
import type { PublicState, Target } from '../src/store.ts';

const APP_DIR = path.resolve(import.meta.dirname, '..');

/** 应用不会报告实际端口，只能先选好空闲端口再通过 PORT 传进去。 */
async function freePort(): Promise<string> {
  const server = http.createServer();
  const { port } = new URL(await listenLocal(server));
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startApp(appDir: string, env: NodeJS.ProcessEnv) {
  const app = JSON.parse(await fs.readFile(path.join(APP_DIR, 'app.json'), 'utf8')) as { run: string[] };
  assert.deepEqual(app.run, ['node', 'dist/server.mjs']);
  const port = await freePort();
  const child = spawn(RUNTIME_NODE, app.run.slice(1), {
    cwd: appDir,
    env: { ...process.env, AGENTRE_APP_DATA: undefined, PORT: port, ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitFor(() => fetch(`${baseUrl}/healthz`).then((res) => res.ok, () => false), 10_000);
  } catch (err) {
    await stopChild(child);
    throw err;
  }
  return { child, baseUrl };
}

test('产物：按 app.json 启动后可探测、出页面、落盘，SIGTERM 正常退出且重启后数据仍在', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'status-panel-dist-'));
  const site = http.createServer((_req, res) => res.writeHead(503).end());
  const siteUrl = await listenLocal(site);
  let app = await startApp(APP_DIR, { AGENTRE_APP_DATA: dataDir, CHECK_INTERVAL_SECONDS: '120' });
  try {
    const addRes = await fetch(`${app.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ name: '本机站点', url: `${siteUrl}/health` }),
    });
    assert.equal(addRes.status, 201);
    const { target } = await addRes.json() as { target: Target };
    assert.equal(target.lastState, 'down');
    assert.equal(target.lastCheck?.error, 'HTTP 503');

    const badRes = await fetch(`${app.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: '[]',
    });
    assert.equal(badRes.status, 400);
    assert.deepEqual(await badRes.json(), { error: '请求体必须为 JSON 对象' });

    // 页面脚本按名字调用内嵌的函数，打包不能改掉这些名字
    const html = await (await fetch(`${app.baseUrl}/`)).text();
    assert.match(html, /本机站点/);
    assert.match(html, /每 2 分钟检查一次/);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
    assert.doesNotThrow(() => new Function(script));
    for (const name of [
      'escapeHtml', 'formatTimeHM', 'computeUptimeSlots', 'computeAvailabilityText', 'renderUptimeSvg',
      'stateBadgeText', 'stateBadgeClass', 'renderTargetCardHtml', 'cardSignature', 'diffCardList', 'shouldPoll',
      'invStatusLabel', 'renderOwnerExtras',
    ]) {
      assert.ok(script.includes(`function ${name}(`), `页面脚本缺少 ${name}`);
    }

    const exited = once(app.child, 'exit');
    app.child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);

    app = await startApp(APP_DIR, { AGENTRE_APP_DATA: dataDir });
    const state = await (await fetch(`${app.baseUrl}/api/state`)).json() as PublicState;
    assert.deepEqual(state.targets.map((t) => t.id), [target.id]);
  } finally {
    await stopChild(app.child);
    await new Promise((resolve) => site.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('产物：没有 AGENTRE_APP_DATA 时数据写到应用根目录的 .data，而不是 dist 里', async () => {
  const appDir = await fs.mkdtemp(path.join(os.tmpdir(), 'status-panel-app-'));
  await fs.mkdir(path.join(appDir, 'dist'));
  await fs.copyFile(path.join(APP_DIR, 'dist/server.mjs'), path.join(appDir, 'dist/server.mjs'));
  const app = await startApp(appDir, {});
  try {
    const res = await fetch(`${app.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ agentName: 'ops' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await fs.readdir(path.join(appDir, '.data')), ['state.json']);
    assert.deepEqual(await fs.readdir(path.join(appDir, 'dist')), ['server.mjs']);
  } finally {
    await stopChild(app.child);
    await fs.rm(appDir, { recursive: true, force: true });
  }
});
