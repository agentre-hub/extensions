import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildBundle } from '../scripts/build.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DB_DIR, '..');

function startRpcClient(cmd, args, opts) {
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], ...opts });
  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
  });
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  let nextId = 1;
  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC 超时: ${method}`));
        }, 10000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    getStderr: () => stderrBuf,
    async close() {
      child.stdin.end();
      await new Promise((resolve) => child.once('close', resolve));
    },
  };
}

async function getUnusedPort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

test('清单文件、lib 副本与结果页面符合规范', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(DB_DIR, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'database');
  assert.equal(plugin.version, '0.1.0');
  const ext = plugin.extensions['com.agentrehub'];
  assert.equal(ext.config.URL.secret, true);
  assert.equal(ext.config.URL.required, true);
  assert.equal(ext.config.MAX_ROWS.type, 'number');
  assert.equal(ext.config.MAX_ROWS.default, '200');

  const mcp = JSON.parse(fs.readFileSync(path.join(DB_DIR, 'mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.database.args, ['${PLUGIN_ROOT}/dist/server.mjs']);

  const rootLib = fs.readFileSync(path.join(REPO_ROOT, 'lib/mcp-stdio.mjs'));
  const localLib = fs.readFileSync(path.join(DB_DIR, 'lib/mcp-stdio.mjs'));
  assert.equal(Buffer.compare(rootLib, localLib), 0, 'database/lib/mcp-stdio.mjs 必须与根 lib 逐字节一致');

  const html = fs.readFileSync(path.join(DB_DIR, 'ui/result.html'), 'utf8');
  assert.ok(html.includes('ui/initialize'));
  assert.ok(html.includes('ui/notifications/initialized'));
  assert.ok(html.includes('ui/notifications/tool-result'));
  assert.ok(html.includes('ui/message'));
  assert.ok(html.includes('让 agent 继续分析'));
  assert.ok(html.includes('textContent'));
  assert.ok(!html.includes('innerHTML'), '禁止使用 innerHTML');
});

test('dist/server.mjs 与 THIRD_PARTY_LICENSES.txt 为最新构建产物', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentre-db-build-'));
  try {
    const outFile = path.join(tmpDir, 'server.mjs');
    const licenseFile = path.join(tmpDir, 'THIRD_PARTY_LICENSES.txt');
    await buildBundle({ outFile, licenseFile });

    const committedBundle = fs.readFileSync(path.join(DB_DIR, 'dist/server.mjs'), 'utf8');
    const rebuiltBundle = fs.readFileSync(outFile, 'utf8');
    assert.equal(committedBundle, rebuiltBundle, 'dist/server.mjs 已过时，请运行 pnpm run build');

    const committedLic = fs.readFileSync(path.join(DB_DIR, 'THIRD_PARTY_LICENSES.txt'), 'utf8');
    const rebuiltLic = fs.readFileSync(licenseFile, 'utf8');
    assert.equal(committedLic, rebuiltLic, 'THIRD_PARTY_LICENSES.txt 已过时，请运行 pnpm run build');
    assert.ok(committedLic.includes('pg@') && committedLic.includes('mysql2@'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('无 node_modules 拷贝目录中可直接运行 dist/server.mjs 并完成 MCP 端到端流程', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentre-db-standalone-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'ui'), { recursive: true });
    fs.copyFileSync(path.join(DB_DIR, 'dist/server.mjs'), path.join(tmpDir, 'dist/server.mjs'));
    fs.copyFileSync(path.join(DB_DIR, 'ui/result.html'), path.join(tmpDir, 'ui/result.html'));

    const closedPort = await getUnusedPort();
    const secretPass = 'NeverLeakThis991!';
    const dbUrl = `postgres://tester:${secretPass}@127.0.0.1:${closedPort}/demo?sslmode=disable`;

    const rpc = startRpcClient(process.execPath, [path.join(tmpDir, 'dist/server.mjs')], {
      cwd: tmpDir,
      env: { PATH: process.env.PATH, URL: dbUrl, MAX_ROWS: '50' },
    });

    try {
      const initRes = await rpc.request('initialize', { protocolVersion: '2025-11-25' });
      assert.equal(initRes.result.protocolVersion, '2025-11-25');
      rpc.notify('notifications/initialized');

      const pingRes = await rpc.request('ping');
      assert.deepEqual(pingRes.result, {});

      const toolsRes = await rpc.request('tools/list');
      const names = toolsRes.result.tools.map((t) => t.name);
      assert.deepEqual(names, ['list_tables', 'describe_table', 'query']);
      for (const t of toolsRes.result.tools) {
        assert.equal(t.annotations?.readOnlyHint, true);
      }
      const queryTool = toolsRes.result.tools.find((t) => t.name === 'query');
      assert.equal(queryTool._meta?.ui?.resourceUri, 'ui://database/result.html');

      const listRes = await rpc.request('resources/list');
      assert.equal(listRes.result.resources[0].uri, 'ui://database/result.html');
      const readRes = await rpc.request('resources/read', { uri: 'ui://database/result.html' });
      assert.ok(readRes.result.contents[0].text.includes('ui/initialize'));

      const blocked = await rpc.request('tools/call', {
        name: 'query',
        arguments: { sql: 'DROP TABLE users' },
      });
      assert.equal(blocked.result.isError, true);
      assert.match(blocked.result.content[0].text, /只读|不允许/);

      const connErr = await rpc.request('tools/call', {
        name: 'query',
        arguments: { sql: 'SELECT 1' },
      });
      assert.equal(connErr.result.isError, true);
      const errText = connErr.result.content[0].text;
      assert.match(errText, /拒绝|连接|运行/);
      assert.ok(!errText.includes(secretPass), '工具返回泄露了密码');
      assert.ok(!errText.includes('postgres://'), '工具返回泄露了连接串');
      assert.ok(!rpc.getStderr().includes(secretPass), 'stderr 泄露了密码');
    } finally {
      await rpc.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
