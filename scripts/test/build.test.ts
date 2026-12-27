import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import { buildExtension, buildServer, SERVERS } from '../build.ts';
import { REPO_ROOT } from '../bundle.ts';
import type { AppDoc, IndexDoc, McpDoc } from '../manifest.ts';

function readJson<T>(...segments: string[]): T | null {
  const file = path.join(REPO_ROOT, ...segments);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : null;
}

for (const name of SERVERS) {
  test(`${name}：提交的产物与源码重新构建的结果逐字节一致，且只依赖 Node 内置模块`, async () => {
    for (const [rel, content] of Object.entries(await buildServer(name))) {
      const committed = fs.readFileSync(path.join(REPO_ROOT, name, rel), 'utf8');
      assert.ok(committed === content, `${name}/${rel} 已过期，请运行 pnpm build ${name}`);
    }
    const code = fs.readFileSync(path.join(REPO_ROOT, name, 'dist/server.mjs'), 'utf8');
    const imported = [...code.matchAll(/^import\s(?:[^'"]*from\s*)?["']([^"']+)["']/gm)].map((m) => m[1]);
    assert.deepEqual(imported.filter((id) => !isBuiltin(id)), []);
  });
}

test('清单里每个用 dist/server.mjs 启动的扩展都由构建脚本产出', () => {
  const index = readJson<IndexDoc>('index.json');
  const names = [...(index?.plugins ?? []), ...(index?.apps ?? [])]
    .map((item) => item.path ?? '')
    // 自带 package.json 的扩展独立安装与构建
    .filter((name) => !fs.existsSync(path.join(REPO_ROOT, name, 'package.json')))
    .filter((name) => {
      const servers = Object.values(readJson<McpDoc>(name, 'mcp.json')?.mcpServers ?? {});
      const args = [...servers.flatMap((server) => server?.args ?? []), ...(readJson<AppDoc>(name, 'app.json')?.run ?? [])];
      return args.some((arg) => arg.endsWith('dist/server.mjs'));
    });
  assert.deepEqual(names.sort(), [...SERVERS].sort());
});

test('构建不存在的扩展时报错', async () => {
  await assert.rejects(() => buildExtension('linear'), /linear/);
});
