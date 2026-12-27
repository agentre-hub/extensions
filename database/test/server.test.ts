import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import { startMcp } from '../../lib/test/support.ts';
import { buildServer } from '../../scripts/build.ts';

const DB_DIR = path.resolve(import.meta.dirname, '..');

interface ResourcesList {
  resources: { uri: string }[];
}

interface ResourceContents {
  contents: { uri: string; mimeType: string; text: string }[];
}

async function getUnusedPort() {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

test('清单文件与结果页面符合规范', () => {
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
  const rebuilt = await buildServer('database');

  const committedBundle = fs.readFileSync(path.join(DB_DIR, 'dist/server.mjs'), 'utf8');
  assert.equal(committedBundle, rebuilt['dist/server.mjs'], 'dist/server.mjs 已过时，请运行 pnpm build database');

  const committedLic = fs.readFileSync(path.join(DB_DIR, 'THIRD_PARTY_LICENSES.txt'), 'utf8');
  assert.equal(
    committedLic,
    rebuilt['THIRD_PARTY_LICENSES.txt'],
    'THIRD_PARTY_LICENSES.txt 已过时，请运行 pnpm build database',
  );
  assert.ok(committedLic.includes('pg@') && committedLic.includes('mysql2@'));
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

    const mcp = startMcp(path.join(tmpDir, 'dist/server.mjs'), { URL: dbUrl, MAX_ROWS: '50' });

    try {
      const initRes = await mcp.initialize();
      assert.equal(initRes.result.protocolVersion, '2025-11-25');
      mcp.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const pingRes = await mcp.request<object>('ping');
      assert.deepEqual(pingRes.result, {});

      const toolsRes = await mcp.listTools();
      const names = toolsRes.result.tools.map((t) => t.name);
      assert.deepEqual(names, ['list_tables', 'describe_table', 'query']);
      for (const t of toolsRes.result.tools) {
        assert.equal(t.annotations?.readOnlyHint, true);
      }
      const queryTool = toolsRes.result.tools.find((t) => t.name === 'query');
      assert.equal(queryTool?._meta?.ui?.resourceUri, 'ui://database/result.html');

      const listRes = await mcp.request<ResourcesList>('resources/list');
      assert.equal(listRes.result.resources[0].uri, 'ui://database/result.html');
      const readRes = await mcp.request<ResourceContents>('resources/read', { uri: 'ui://database/result.html' });
      assert.ok(readRes.result.contents[0].text.includes('ui/initialize'));

      const blocked = await mcp.callTool('query', { sql: 'DROP TABLE users' });
      assert.equal(blocked.result.isError, true);
      assert.match(blocked.result.content[0].text, /只读|不允许/);

      const connErr = await mcp.callTool('query', { sql: 'SELECT 1' });
      assert.equal(connErr.result.isError, true);
      const errText = connErr.result.content[0].text;
      assert.match(errText, /拒绝|连接|运行/);
      assert.ok(!errText.includes(secretPass), '工具返回泄露了密码');
      assert.ok(!errText.includes('postgres://'), '工具返回泄露了连接串');
      assert.ok(!mcp.stderr.includes(secretPass), 'stderr 泄露了密码');
    } finally {
      // 输入关闭后进程应当自行退出
      mcp.child.stdin.end();
      await once(mcp.child, 'close');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
