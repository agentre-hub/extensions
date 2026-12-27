import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildCatalog, formatCatalog } from '../build-catalog.mjs';
import { checkRepo } from '../check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function makeTempRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentre-plugins-check-'));
  await fs.mkdir(path.join(dir, 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'lib', 'mcp-stdio.mjs'), 'export const v = 1;\n', 'utf8');
  await fs.mkdir(path.join(dir, 'demo-plugin', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'demo-plugin', 'lib', 'mcp-stdio.mjs'), 'export const v = 1;\n', 'utf8');
  await fs.writeFile(
    path.join(dir, 'demo-plugin', 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(dir, 'demo-plugin', 'plugin.json'),
    JSON.stringify({
      name: 'demo-plugin',
      version: '0.1.0',
      description: '示例插件',
      extensions: {
        'com.agentrehub': {
          displayName: '示例',
          icon: './icon.svg',
          publisher: 'Agentre',
          categories: ['dev', 'collab'],
          placement: 'session',
          permissions: ['network'],
          domains: ['api.example.com'],
          config: {
            API_TOKEN: { title: '令牌', type: 'string', secret: true, required: true },
            BASE_URL: { title: '地址', default: 'https://api.example.com' },
          },
          events: ['turn.ended'],
          eventBody: true,
          callbacks: ['reply'],
        },
      },
    }, null, 2),
    'utf8',
  );
  await fs.writeFile(
    path.join(dir, 'demo-plugin', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        main: {
          type: 'stdio',
          command: 'node',
          args: ['${PLUGIN_ROOT}/server.mjs'],
          env: { DATA_DIR: '${PLUGIN_DATA}', SECRET_KEY: 'should-not-leak' },
        },
      },
    }, null, 2),
    'utf8',
  );

  await fs.mkdir(path.join(dir, 'demo-app'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'demo-app', 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="20" height="20" x="2" y="2"/></svg>\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(dir, 'demo-app', 'app.json'),
    JSON.stringify({
      id: 'demo-app',
      name: '示例应用',
      description: '示例程序应用',
      icon: './icon.svg',
      version: '0.1.0',
      kind: 'program',
      run: ['node', 'server.mjs'],
      entry: '/',
      autostart: true,
      usesAgents: true,
      visitorAware: true,
      config: {
        INTERVAL: { title: '间隔', type: 'number', default: '60' },
      },
    }, null, 2),
    'utf8',
  );

  await fs.writeFile(
    path.join(dir, 'index.json'),
    JSON.stringify({
      plugins: [{ id: 'demo-plugin', path: 'demo-plugin' }],
      apps: [{ id: 'demo-app', path: 'demo-app' }],
    }, null, 2),
    'utf8',
  );

  const catalog = await buildCatalog(dir);
  await fs.writeFile(path.join(dir, 'catalog.json'), formatCatalog(catalog), 'utf8');
  return dir;
}

test('buildCatalog: 生成符合 Go CatalogEntry 扁平 snake_case 结构且不泄漏 env 值', async () => {
  const dir = await makeTempRepo();
  try {
    const cat = await buildCatalog(dir);
    assert.equal(cat.plugins.length, 1);
    assert.equal(cat.apps.length, 1);

    const p = cat.plugins[0];
    assert.equal(p.id, 'demo-plugin');
    assert.equal(p.kind, 'plugin');
    assert.equal(p.display_name, '示例');
    assert.match(p.icon, /^data:image\/svg\+xml;base64,/);
    assert.deepEqual(p.categories, ['collab', 'dev']);
    assert.equal(p.manifest.placement, 'device');
    assert.equal(p.manifest.event_body, true);
    assert.deepEqual(p.manifest.servers[0].env_keys, ['DATA_DIR', 'SECRET_KEY']);
    assert.doesNotMatch(JSON.stringify(p), /should-not-leak/);
    assert.equal(p.manifest.config[0].key, 'API_TOKEN');
    assert.equal(p.manifest.config[1].key, 'BASE_URL');
    assert.equal(p.manifest.config[1].type, 'string');

    const a = cat.apps[0];
    assert.equal(a.id, 'demo-app');
    assert.equal(a.kind, 'app');
    assert.equal(a.app_kind, 'program');
    assert.equal(a.uses_agents, true);
    assert.equal(a.visitor_aware, true);
    assert.equal(a.autostart, true);
    assert.match(a.icon, /^data:image\/svg\+xml;base64,/);
    assert.equal(a.config[0].key, 'INTERVAL');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('checkRepo: 捕获过期的 catalog.json、非法占位符、超大图标、符号链接与 lib 副本不一致', async () => {
  const dir = await makeTempRepo();
  try {
    // 1. 合法仓库通过
    let res = await checkRepo(dir, { libTargets: { 'demo-plugin': ['mcp-stdio.mjs'] } });
    assert.equal(res.ok, true, res.errors.join('\n'));

    // 2. catalog.json 过期应失败
    await fs.writeFile(path.join(dir, 'catalog.json'), '{"plugins":[],"apps":[]}\n', 'utf8');
    res = await checkRepo(dir, { libTargets: { 'demo-plugin': ['mcp-stdio.mjs'] } });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /catalog\.json/.test(e)));

    // 恢复 catalog.json
    await fs.writeFile(path.join(dir, 'catalog.json'), formatCatalog(await buildCatalog(dir)), 'utf8');

    // 3. mcp.json 含未允许的占位符 ${HOME} 应失败
    await fs.writeFile(
      path.join(dir, 'demo-plugin', 'mcp.json'),
      JSON.stringify({
        mcpServers: { main: { type: 'stdio', command: 'node', args: ['${HOME}/bad.mjs'] } },
      }),
      'utf8',
    );
    res = await checkRepo(dir, { libTargets: { 'demo-plugin': ['mcp-stdio.mjs'] } });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /HOME|占位符/.test(e)));

    // 4. 符号链接应失败
    await fs.symlink(path.join(dir, 'index.json'), path.join(dir, 'demo-app', 'bad-link'));
    res = await checkRepo(dir, { libTargets: { 'demo-plugin': ['mcp-stdio.mjs'] } });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /符号链接|symlink/i.test(e)));
    await fs.unlink(path.join(dir, 'demo-app', 'bad-link'));

    // 5. 图标超过 64 KiB 应失败
    await fs.writeFile(path.join(dir, 'demo-app', 'icon.svg'), 'a'.repeat(65 * 1024), 'utf8');
    res = await checkRepo(dir, { libTargets: { 'demo-plugin': ['mcp-stdio.mjs'] } });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /64 KiB|图标/.test(e)));

    // 6. bundled lib 副本不一致应失败
    await fs.writeFile(path.join(dir, 'demo-plugin', 'lib', 'mcp-stdio.mjs'), 'export const v = 2;\n', 'utf8');
    res = await checkRepo(dir, { libTargets: { 'demo-plugin': ['mcp-stdio.mjs'] } });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /lib/.test(e)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('check：应用的 panel 与 shareable 按清单契约校验', async () => {
  const dir = await makeTempRepo();
  const manifest = path.join(dir, 'demo-app', 'app.json');
  const base = JSON.parse(await fs.readFile(manifest, 'utf8'));
  const opts = { libTargets: { 'demo-plugin': ['mcp-stdio.mjs'] } };
  const errorsFor = async (extra) => {
    await fs.writeFile(manifest, JSON.stringify({ ...base, ...extra }), 'utf8');
    await fs.writeFile(path.join(dir, 'catalog.json'), formatCatalog(await buildCatalog(dir)), 'utf8');
    return (await checkRepo(dir, opts)).errors;
  };
  try {
    for (const ok of [
      {},
      { panel: null, shareable: null },
      { panel: {} },
      { panel: { defaultSlot: 'bottomLeft', follow: false, permissions: ['clipboard-read', 'clipboard-write', 'fullscreen'] }, shareable: false },
    ]) {
      assert.deepEqual(await errorsFor(ok), [], JSON.stringify(ok));
    }
    for (const [bad, field] of [
      [{ panel: 'rightTop' }, 'panel'],
      [{ panel: { defaultSlot: 'left' } }, 'panel.defaultSlot'],
      [{ panel: { follow: 'yes' } }, 'panel.follow'],
      [{ panel: { permissions: 'fullscreen' } }, 'panel.permissions'],
      [{ panel: { permissions: ['camera'] } }, 'panel.permissions'],
      [{ shareable: 'false' }, 'shareable'],
    ]) {
      const errors = await errorsFor(bad);
      assert.equal(errors.length, 1, JSON.stringify(bad));
      assert.ok(errors[0].startsWith(`apps/demo-app/app.json.${field}:`), errors[0]);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('真实仓库：index.json 与 catalog.json 均通过 checkRepo 校验', async () => {
  const res = await checkRepo(REPO_ROOT);
  assert.equal(res.ok, true, res.errors.join('\n'));
});
