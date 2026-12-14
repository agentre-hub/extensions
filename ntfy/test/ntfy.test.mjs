import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createNtfyPublisher } from '../ntfy-client.mjs';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function waitFor(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('等待条件超时');
}

async function startFakeNtfyServer(handler) {
  const received = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const entry = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: body ? JSON.parse(body) : null,
    };
    received.push(entry);
    if (handler) {
      handler(req, res, entry, received.length);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: `msg-${received.length}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('ntfy 通过 JSON 发布 API 发送 UTF-8 中文标题、优先级、点击链接与令牌，并支持去重', async () => {
  const srv = await startFakeNtfyServer();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ntfy-data-'));
  let stderrBuf = '';
  try {
    const pub = createNtfyPublisher({
      serverUrl: srv.baseUrl,
      topic: 'agentre-alerts',
      token: 'tk_super_secret_ntfy_123',
      dataDir,
      stderr: { write: (s) => { stderrBuf += s; } },
    });

    const ev1 = {
      id: 'evt-ntfy-1',
      kind: 'session.waiting',
      at: 1700000000000,
      conversationId: 'conv-1',
      title: '数据库迁移检查',
      agent: { syncId: 'a1', name: 'Claude' },
      device: { fingerprint: 'd1', name: '工作室 Mac' },
      url: 'https://app.agentrehub.com/c/conv-1',
      pending: { requestId: 'r1', type: 'approval', tool: 'bash', summary: '运行迁移脚本' },
    };
    const ev2 = {
      id: 'evt-ntfy-2',
      kind: 'turn.ended',
      at: 1700000001000,
      conversationId: 'conv-1',
      title: '数据库迁移检查',
      agent: { syncId: 'a1', name: 'Claude' },
      body: '迁移已完成',
    };

    const res1 = await pub.handleEvents([ev1, ev1, ev2]);
    assert.deepEqual(res1.accepted, ['evt-ntfy-1', 'evt-ntfy-2']);
    assert.deepEqual(res1.skipped, ['evt-ntfy-1']);
    await waitFor(() => srv.received.length === 2);

    const first = srv.received[0];
    assert.equal(first.method, 'POST');
    assert.equal(first.headers.authorization, 'Bearer tk_super_secret_ntfy_123');
    assert.equal(first.body.topic, 'agentre-alerts');
    assert.match(first.body.title, /等待审批/);
    assert.match(first.body.title, /数据库迁移检查/);
    assert.equal(first.body.priority, 4);
    assert.equal(first.body.click, 'https://app.agentrehub.com/c/conv-1');
    assert.match(first.body.message, /运行迁移脚本/);

    const second = srv.received[1];
    assert.equal(second.body.priority, 3);
    assert.match(second.body.message, /迁移已完成/);

    // 重启后同一事件 ID 仍去重
    const pub2 = createNtfyPublisher({
      serverUrl: srv.baseUrl,
      topic: 'agentre-alerts',
      token: 'tk_super_secret_ntfy_123',
      dataDir,
      stderr: { write: (s) => { stderrBuf += s; } },
    });
    const res2 = await pub2.handleEvents([ev1]);
    assert.deepEqual(res2.skipped, ['evt-ntfy-1']);
    assert.equal(srv.received.length, 2);
    assert.equal(stderrBuf.includes('tk_super_secret_ntfy_123'), false);
    pub.stop();
    pub2.stop();
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('ntfy 遇到 429 遵守 Retry-After 重试且错误日志不泄漏令牌', async () => {
  const token = 'tk_secret_retry_999';
  let attempts = 0;
  const srv = await startFakeNtfyServer((req, res) => {
    attempts++;
    if (attempts === 1) {
      res.writeHead(429, { 'Retry-After': '0' });
      res.end(`rate limited for ${token}`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"id":"ok"}');
  });
  let stderrBuf = '';
  try {
    const pub = createNtfyPublisher({
      serverUrl: srv.baseUrl,
      topic: 't1',
      token,
      stderr: { write: (s) => { stderrBuf += s; } },
    });
    await pub.handleEvents([{ id: 'e-429', kind: 'session.failed', title: '失败会话', error: '超时' }]);
    await waitFor(() => attempts === 2);
    assert.equal(stderrBuf.includes(token), false);
    pub.stop();
  } finally {
    await srv.close();
  }
});

test('ntfy MCP stdio 端到端：隐藏工具声明与事件推送不泄漏密钥', async () => {
  const token = 'tk_mcp_e2e_secret_777';
  const srv = await startFakeNtfyServer();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ntfy-e2e-'));
  const child = spawn(process.execPath, [path.join(PLUGIN_DIR, 'server.mjs')], {
    env: {
      ...process.env,
      NTFY_SERVER_URL: srv.baseUrl,
      NTFY_TOPIC: 'demo-topic',
      NTFY_TOKEN: token,
      PLUGIN_DATA: dataDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderrBuf += c; });

  const responses = [];
  let outBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    outBuf += c;
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  async function rpc(msg) {
    const before = responses.length;
    child.stdin.write(JSON.stringify(msg) + '\n');
    const deadline = Date.now() + 8000;
    while (responses.length <= before) {
      if (Date.now() > deadline) throw new Error('MCP 响应超时');
      await new Promise((r) => setTimeout(r, 10));
    }
    return responses[before];
  }

  try {
    const init = await rpc({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {} },
    });
    assert.equal(init.result.protocolVersion, '2025-11-25');

    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(list.result.tools.length, 1);
    assert.equal(list.result.tools[0].name, 'agentre_events');
    assert.deepEqual(list.result.tools[0]._meta, { ui: { visibility: [] } });

    const call = await rpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: {
        name: 'agentre_events',
        arguments: {
          events: [{ id: 'e-mcp-1', kind: 'app.stopped', app: { id: 'status', name: '状态面板' } }],
          context: { people: [], agents: [], defaultAgent: null, can: { reply: false, approve: false, create: false } },
        },
      },
    });
    assert.equal(call.result.isError, undefined);
    assert.ok(list.result.tools[0].inputSchema.properties.context);
    await waitFor(() => srv.received.length === 1);
    assert.match(srv.received[0].body.title, /应用已停止/);
    assert.equal(stderrBuf.includes(token), false);
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('ntfy 缺陷2：502 重试与重启恢复、4xx 丢弃只记一条日志', async () => {
  let attempts = 0;
  let mode = '502';
  const srv = await startFakeNtfyServer((req, res) => {
    attempts += 1;
    if (mode === '502' && attempts <= 2) {
      res.writeHead(502);
      res.end('bad gateway');
      return;
    }
    if (mode === '403') {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"id":"ok"}');
  });
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ntfy-retry-'));
  let stderrBuf = '';
  try {
    const pub1 = createNtfyPublisher({
      serverUrl: srv.baseUrl,
      topic: 't-retry',
      dataDir,
      deliveryBackoffBaseMs: 20,
      deliveryBackoffMaxMs: 60,
      stderr: { write: (s) => { stderrBuf += s; } },
    });
    const res = await pub1.handleEvents([{ id: 'ntfy-502', kind: 'turn.ended', title: '重试测试', body: 'ok' }]);
    assert.deepEqual(res.accepted, ['ntfy-502']);
    const deadline1 = Date.now() + 2000;
    while (attempts < 1 && Date.now() < deadline1) await new Promise((r) => setTimeout(r, 10));
    pub1.stop?.();

    const pub2 = createNtfyPublisher({
      serverUrl: srv.baseUrl,
      topic: 't-retry',
      dataDir,
      deliveryBackoffBaseMs: 20,
      deliveryBackoffMaxMs: 60,
      stderr: { write: (s) => { stderrBuf += s; } },
    });
    const deadline2 = Date.now() + 3000;
    while (attempts < 3 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 15));
    assert.equal(attempts, 3);

    // 403 永久错误只记一条日志并丢弃
    mode = '403';
    const beforeAttempts = attempts;
    await pub2.handleEvents([{ id: 'ntfy-403', kind: 'turn.ended', title: '无权限' }]);
    const deadline3 = Date.now() + 2000;
    while (attempts <= beforeAttempts && Date.now() < deadline3) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(attempts, beforeAttempts + 1);
    assert.equal(stderrBuf.split('\n').filter((l) => l.includes('ntfy-403')).length, 1);
    pub2.stop?.();
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
