import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createStateStore, BUCKET_MS, HISTORY_MAX_BUCKETS, HISTORY_MAX_AGE_MS } from '../src/store.ts';
import type { Investigation, PanelState, PublicState, Target } from '../src/store.ts';
import type { AgrctlRunner } from '../src/agent.ts';
import { createAppServer } from '../src/server.ts';
import type { AppServerOptions } from '../src/server.ts';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'status-panel-test-'));
}

async function startTestServer(opts: AppServerOptions = {}) {
  const dataDir = opts.dataDir || await makeTempDir();
  const app = await createAppServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    checkIntervalMs: opts.checkIntervalMs ?? 60_000,
    timeoutMs: opts.timeoutMs ?? 2_000,
    autoStartTimer: false,
    fetchImpl: opts.fetchImpl,
    agrctlRunner: opts.agrctlRunner,
    now: opts.now,
  });
  const baseUrl = `http://127.0.0.1:${app.port}`;
  return {
    app,
    dataDir,
    baseUrl,
    async close() {
      await app.close();
      if (!opts.dataDir) {
        await fs.rm(dataDir, { recursive: true, force: true });
      }
    },
  };
}

test('store: 原子落盘并按 24 小时 5 分钟分桶裁剪历史记录', async () => {
  const dir = await makeTempDir();
  try {
    let nowMs = Math.floor(1_700_000_000_000 / BUCKET_MS) * BUCKET_MS;
    const store = await createStateStore({ dataDir: dir, now: () => nowMs });
    const target = await store.addTarget({ name: 'API', url: 'https://example.com/health' });

    // 写入一条超过 24 小时的旧记录，随后跨 293 个 5 分钟桶写入新记录
    await store.recordCheck(target.id, {
      at: nowMs - HISTORY_MAX_AGE_MS - BUCKET_MS,
      ok: true,
      status: 200,
      latencyMs: 50,
    });
    for (let i = 0; i < HISTORY_MAX_BUCKETS + 5; i++) {
      nowMs += BUCKET_MS;
      await store.recordCheck(target.id, {
        at: nowMs,
        ok: i % 2 === 0,
        status: i % 2 === 0 ? 200 : 503,
        latencyMs: 20 + (i % 10),
      });
    }

    // 重新从磁盘加载，验证原子写入与裁剪生效
    const reloaded = await createStateStore({ dataDir: dir, now: () => nowMs });
    const loadedTarget = reloaded.getState().targets[0];
    assert.equal(loadedTarget.history.length, HISTORY_MAX_BUCKETS);
    assert.ok(loadedTarget.history.every((item) => nowMs - item.at <= HISTORY_MAX_AGE_MS));

    // 目录中不应残留临时文件
    const entries = await fs.readdir(dir);
    assert.deepEqual(entries, ['state.json']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CSRF 校验与禁止 CORS：缺少 X-Requested-With 或跨源 Origin 一律 403', async () => {
  const srv = await startTestServer({
    fetchImpl: async () => ({ status: 200 }),
  });
  try {
    // 缺少 X-Requested-With
    const res1 = await fetch(`${srv.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '首页', url: 'https://example.com' }),
    });
    assert.equal(res1.status, 403);
    assert.equal(res1.headers.get('access-control-allow-origin'), null);

    // 跨源 Origin
    const res2 = await fetch(`${srv.baseUrl}/api/targets`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-requested-with': 'fetch',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ name: '首页', url: 'https://example.com' }),
    });
    assert.equal(res2.status, 403);

    // 同源 + X-Requested-With 成功
    const res3 = await fetch(`${srv.baseUrl}/api/targets`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-requested-with': 'fetch',
        origin: srv.baseUrl,
      },
      body: JSON.stringify({ name: '首页', url: 'https://example.com' }),
    });
    assert.equal(res3.status, 201);
    assert.equal(res3.headers.get('access-control-allow-origin'), null);
  } finally {
    await srv.close();
  }
});

test('目标增删、定时探测、状态变更与静态页面无外链资源', async () => {
  let nextStatus = 200;
  const srv = await startTestServer({
    fetchImpl: async () => {
      if (nextStatus === 0) throw new Error('connect ECONNREFUSED');
      return { status: nextStatus };
    },
  });
  try {
    // 新增目标
    const addRes = await fetch(`${srv.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ name: '主站', url: 'https://status.example.com' }),
    });
    assert.equal(addRes.status, 201);
    const { target } = await addRes.json() as { target: Target };
    assert.equal(target.lastState, 'up');

    // 模拟故障，触发单次探测，应记录状态变更
    nextStatus = 502;
    const chkRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}/check`, {
      method: 'POST',
      headers: { 'x-requested-with': 'fetch' },
    });
    assert.equal(chkRes.status, 200);
    const chkData = await chkRes.json() as { target: Target };
    assert.equal(chkData.target.lastState, 'down');
    assert.equal(chkData.target.history.length, 1);
    assert.equal(chkData.target.history[0].up, 1);
    assert.equal(chkData.target.history[0].down, 1);

    // 静态页面无外部 script/stylesheet，且包含内联 SVG 柱状图
    const htmlRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.doesNotMatch(html, /<script[^>]+src=/i);
    assert.doesNotMatch(html, /<link[^>]+rel=["']stylesheet["']/i);
    assert.match(html, /prefers-color-scheme:\s*dark/i);
    assert.match(html, /<svg\b/i);
    assert.match(html, /让 agent 排查/);

    // 删除目标
    const delRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}`, {
      method: 'DELETE',
      headers: { 'x-requested-with': 'fetch' },
    });
    assert.equal(delRes.status, 200);

    const stateRes = await fetch(`${srv.baseUrl}/api/state`);
    const state = await stateRes.json() as PublicState;
    assert.equal(state.targets.length, 0);
  } finally {
    await srv.close();
  }
});

test('让 agent 排查：非阻塞执行、持久化会话 ID、追问、停止与结果展示', async () => {
  const calls: string[][] = [];
  let releaseWait = () => {};
  const waitGate = new Promise<void>((resolve) => {
    releaseWait = resolve;
  });

  const fakeRunner: AgrctlRunner = async (args) => {
    calls.push(args);
    // 应用不得传递 --as
    assert.ok(!args.includes('--as'), `agrctl 不应带 --as: ${args.join(' ')}`);

    if (args[0] === 'send' && args.includes('--agent')) {
      return {
        stdout: JSON.stringify({ session: '11111111-1111-4111-8111-111111111111', status: 'running' }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'send' && args.includes('--session')) {
      return {
        stdout: JSON.stringify({ session: '11111111-1111-4111-8111-111111111111', status: 'running' }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'wait') {
      await waitGate;
      return {
        stdout: JSON.stringify({
          session: '11111111-1111-4111-8111-111111111111',
          status: 'idle',
          text: '已定位：上游 Nginx 返回 502，建议重启 api 容器。',
        }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'messages') {
      return {
        stdout: JSON.stringify({
          messages: [
            { role: 'user', text: '请排查服务异常' },
            { role: 'assistant', text: '已定位：上游 Nginx 返回 502，建议重启 api 容器。' },
          ],
        }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'stop') {
      return { stdout: JSON.stringify({ ok: true }), stderr: '', exitCode: 0 };
    }
    throw new Error(`unexpected agrctl args: ${args.join(' ')}`);
  };

  const srv = await startTestServer({
    fetchImpl: async () => ({ status: 502 }),
    agrctlRunner: fakeRunner,
  });

  try {
    // 配置 agent 名称
    const setRes = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ agentName: 'ops-bot' }),
    });
    assert.equal(setRes.status, 200);

    // 新增异常目标
    const addRes = await fetch(`${srv.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ name: '订单接口', url: 'https://api.example.com/orders' }),
    });
    const { target } = await addRes.json() as { target: Target };

    // 发起排查：在 waitGate 未释放前就应立即返回 202（不阻塞页面）
    const invRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}/investigate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({}),
    });
    assert.equal(invRes.status, 202);
    const invData = await invRes.json() as { investigation: Investigation };
    assert.equal(invData.investigation.conversationId, '11111111-1111-4111-8111-111111111111');
    assert.equal(invData.investigation.status, 'running');

    // 运行中再次发起排查应返回 409
    const dupRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}/investigate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({}),
    });
    assert.equal(dupRes.status, 409);

    // 验证会话 ID 已持久化到磁盘
    const disk = JSON.parse(await fs.readFile(path.join(srv.dataDir, 'state.json'), 'utf8')) as PanelState;
    assert.equal(disk.targets[0].investigation?.conversationId, '11111111-1111-4111-8111-111111111111');

    // 释放 waitGate，等待后台轮询落盘结果
    releaseWait();
    let finalState: PublicState | undefined;
    for (let i = 0; i < 30; i++) {
      const sRes = await fetch(`${srv.baseUrl}/api/state`);
      finalState = await sRes.json() as PublicState;
      if (finalState.targets[0].investigation?.status === 'idle') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(finalState?.targets[0].investigation?.status, 'idle');
    assert.match(finalState?.targets[0].investigation?.lastResult ?? '', /502/);

    // 追问：调用 agrctl send --session
    const fuRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}/followup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ text: '帮我再查一下最近日志' }),
    });
    assert.equal(fuRes.status, 202);
    assert.ok(calls.some((a) => a[0] === 'send' && a.includes('--session') && a.includes('11111111-1111-4111-8111-111111111111')));

    // 停止：调用 agrctl stop
    const stopRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}/stop`, {
      method: 'POST',
      headers: { 'x-requested-with': 'fetch' },
    });
    assert.equal(stopRes.status, 200);
    assert.ok(calls.some((a) => a[0] === 'stop' && a.includes('11111111-1111-4111-8111-111111111111')));
  } finally {
    await srv.close();
  }
});

test('让 agent 排查错误提示：未授权、正忙、找不到 agent 均返回中文下一步指引', async () => {
  const cases = [
    { stderr: 'not_allowed: app is not granted agent access', expectRe: /允许使用 agent|权限/ },
    { stderr: 'busy: too many concurrent sessions (max 3)', expectRe: /过多|最多同时 3 个|正忙/ },
    { stderr: 'agent not found: ghost-bot', expectRe: /找不到|核对/ },
  ];

  for (const tc of cases) {
    const srv = await startTestServer({
      fetchImpl: async () => ({ status: 500 }),
      agrctlRunner: async () => ({ stdout: '', stderr: tc.stderr, exitCode: 1 }),
    });
    try {
      await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
        body: JSON.stringify({ agentName: 'ghost-bot' }),
      });
      const addRes = await fetch(`${srv.baseUrl}/api/targets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
        body: JSON.stringify({ name: '测试服务', url: 'https://err.example.com' }),
      });
      const { target } = await addRes.json() as { target: Target };

      const invRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}/investigate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
        body: JSON.stringify({}),
      });
      assert.equal(invRes.status, 400);
      const body = await invRes.json() as { error: string };
      assert.match(body.error, tc.expectRe);
    } finally {
      await srv.close();
    }
  }
});

test('访客模式（X-Agentre-Visitor）：只读、隐藏 agent 控件与结果、所有写操作 403', async () => {
  const srv = await startTestServer({
    fetchImpl: async () => ({ status: 500 }),
    agrctlRunner: async (args) => {
      if (args[0] === 'send') {
        return { stdout: JSON.stringify({ session: '22222222-2222-4222-8222-222222222222' }), stderr: '', exitCode: 0 };
      }
      if (args[0] === 'wait') {
        return { stdout: JSON.stringify({ session: '22222222-2222-4222-8222-222222222222', status: 'idle', text: '内部敏感排查结论' }), stderr: '', exitCode: 0 };
      }
      if (args[0] === 'messages') {
        return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text: '内部敏感排查结论' }] }), stderr: '', exitCode: 0 };
      }
      return { stdout: '{}', stderr: '', exitCode: 0 };
    },
  });

  try {
    // 宿主先添加目标、配置 agent 并跑完一次排查
    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ agentName: 'secret-agent' }),
    });
    const addRes = await fetch(`${srv.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ name: '对外官网', url: 'https://user:pass@www.example.com/status?token=secret123' }),
    });
    const { target } = await addRes.json() as { target: Target };
    await fetch(`${srv.baseUrl}/api/targets/${target.id}/investigate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({}),
    });
    await new Promise((r) => setTimeout(r, 50));

    // 访客读取 API：任意 X-Agentre-Visitor 值（含 0/false）均视为访客；仅返回 origin+pathname，不含 error/settings/investigation
    for (const hdrVal of ['1', '0', 'false', '']) {
      const vStateRes = await fetch(`${srv.baseUrl}/api/state`, {
        headers: { 'x-agentre-visitor': hdrVal },
      });
      assert.equal(vStateRes.status, 200);
      const vState = await vStateRes.json() as PublicState;
      assert.equal(vState.visitor, true, `X-Agentre-Visitor=${hdrVal} 应判定为访客`);
      assert.equal(vState.settings, undefined);
      assert.equal(vState.targets[0].url, 'https://www.example.com/status');
      assert.ok(vState.targets[0].lastCheck);
      assert.equal(vState.targets[0].lastCheck.error, undefined);
      assert.equal(vState.targets[0].investigation, undefined);
      assert.doesNotMatch(JSON.stringify(vState), /secret-agent|内部敏感排查结论|pass|secret123|HTTP 500/);
    }

    // 访客读取页面：无控制表单、无「只读访客视图」横幅、隐藏 agent 控件与结果
    const vHtmlRes = await fetch(`${srv.baseUrl}/`, {
      headers: { 'x-agentre-visitor': '1' },
    });
    assert.equal(vHtmlRes.status, 200);
    const vHtml = await vHtmlRes.text();
    assert.doesNotMatch(vHtml, /只读访客视图/);
    assert.doesNotMatch(vHtml, /add-target-form/);
    assert.doesNotMatch(vHtml, /让 agent 排查/);
    assert.doesNotMatch(vHtml, /secret-agent|内部敏感排查结论|secret123/);

    // 访客所有写接口一律 403
    const writeAttempts: [string, string, object | null][] = [
      ['POST', '/api/targets', { name: '恶意', url: 'https://evil.example' }],
      ['DELETE', `/api/targets/${target.id}`, null],
      ['POST', `/api/targets/${target.id}/check`, null],
      ['POST', '/api/check', null],
      ['PUT', '/api/settings', { agentName: 'x' }],
      ['POST', `/api/targets/${target.id}/investigate`, {}],
      ['POST', `/api/targets/${target.id}/followup`, { text: 'hi' }],
      ['POST', `/api/targets/${target.id}/stop`, null],
    ];
    for (const [method, urlPath, body] of writeAttempts) {
      const res = await fetch(`${srv.baseUrl}${urlPath}`, {
        method,
        headers: {
          'x-agentre-visitor': '1',
          'x-requested-with': 'fetch',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(res.status, 403, `${method} ${urlPath} 应返回 403`);
    }
  } finally {
    await srv.close();
  }
});

test('删除目标会中止其后台排查跟随循环', async () => {
  let aborted = false;
  const srv = await startTestServer({
    fetchImpl: async () => ({ status: 500 }),
    agrctlRunner: async (args, { signal } = {}) => {
      if (args[0] === 'send') {
        return { stdout: JSON.stringify({ session: 'sess-del' }), stderr: '', exitCode: 0 };
      }
      if (args[0] === 'wait') {
        return new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            resolve({ stdout: '', stderr: 'aborted', exitCode: 1 });
          }, { once: true });
        });
      }
      return { stdout: '{}', stderr: '', exitCode: 0 };
    },
  });

  try {
    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ agentName: 'ops' }),
    });
    const addRes = await fetch(`${srv.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ name: '待删服务', url: 'https://del.example.com' }),
    });
    const { target } = await addRes.json() as { target: Target };

    const invRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}/investigate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({}),
    });
    assert.equal(invRes.status, 202);
    await new Promise((r) => setTimeout(r, 20));

    const delRes = await fetch(`${srv.baseUrl}/api/targets/${target.id}`, {
      method: 'DELETE',
      headers: { 'x-requested-with': 'fetch' },
    });
    assert.equal(delRes.status, 200);
    assert.equal(aborted, true, '删除目标后应立即中止其 wait 信号');
  } finally {
    await srv.close();
  }
});
