import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePluginUI, MAX_UI_ENTRY_BYTES, MAX_UI_ASSET_BYTES } from '../../scripts/ui-spec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIAGRAM_DIR = path.resolve(__dirname, '..');

test('diagram plugin.json、icon.svg、ui/index.html、附带运行时与许可证符合契约', async () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(DIAGRAM_DIR, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'diagram');
  assert.equal(plugin.version, '0.1.0');
  const ext = plugin.extensions['com.agentrehub'];
  assert.equal(ext.displayName, '流程图');
  assert.equal(ext.icon, './icon.svg');
  assert.equal(ext.publisher, 'Agentre');
  assert.equal(fs.existsSync(path.join(DIAGRAM_DIR, 'mcp.json')), false, '流程图不应包含 MCP 服务');
  assert.equal(fs.existsSync(path.join(DIAGRAM_DIR, 'skills')), false, '流程图不应包含技能目录');

  const { ui, errors } = await parsePluginUI(DIAGRAM_DIR, ext.ui, { hasServer: false, skillNames: [] });
  assert.deepEqual(errors, []);
  assert.equal(ui.api, 1);
  assert.equal(ui.entry.path, 'ui/index.html');
  assert.ok(ui.entry.size > 0 && ui.entry.size <= MAX_UI_ENTRY_BYTES, `ui/index.html 体积 ${ui.entry.size} 须在 1..1 MiB 内`);
  assert.deepEqual(ui.claims, [
    { placement: 'fence', name: 'mermaid' },
    { placement: 'fence', name: 'mmd' },
  ]);
  assert.deepEqual(ui.actions, ['expand', 'text']);
  assert.equal(ui.domains, undefined, '流程图不声明外链域名');
  assert.ok(Array.isArray(ui.assets) && ui.assets.length === 1, '流程图必须声明一份附带运行时');
  assert.equal(ui.assets[0].path, 'ui/mermaid.js');
  assert.ok(ui.assets[0].size > 1024 * 1024, '附带运行时必须是完整的 Mermaid 运行时');
  assert.ok(ui.assets[0].size <= MAX_UI_ASSET_BYTES, '附带运行时不得超过单文件上限');

  const icon = fs.readFileSync(path.join(DIAGRAM_DIR, 'icon.svg'), 'utf8');
  assert.match(icon, /viewBox="0 0 24 24"/);
  assert.match(icon, /<rect width="24" height="24" fill="#[0-9A-Fa-f]{6}"/);

  const html = fs.readFileSync(path.join(DIAGRAM_DIR, 'ui/index.html'), 'utf8');
  assert.ok(Buffer.byteLength(html, 'utf8') <= MAX_UI_ENTRY_BYTES);
  assert.ok(html.includes('<style>') && html.includes('</style>'), 'CSS 必须内联到 ui/index.html');
  assert.ok(html.includes('<script>') && html.includes('</script>'), 'JS 必须内联到 ui/index.html');
  assert.ok(!/<script[^>]+src=/i.test(html), '禁止外链 script');
  assert.ok(!/<link[^>]+rel=["']?stylesheet/i.test(html), '禁止外链 stylesheet');
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, '必须包含内联脚本块');
  assert.equal(scriptMatch[1].toLowerCase().includes('</script'), false, '内联脚本中不能出现未转义的 </script');

  const runtime = fs.readFileSync(path.join(DIAGRAM_DIR, 'ui/mermaid.js'), 'utf8');
  assert.ok(runtime.length > 1024 * 1024, '附带运行时必须包含完整的 Mermaid 运行时');
  assert.ok(runtime.includes('mermaid'), '附带运行时必须为 Mermaid 运行时');

  const licenses = fs.readFileSync(path.join(DIAGRAM_DIR, 'THIRD_PARTY_LICENSES.txt'), 'utf8');
  assert.ok(licenses.includes('simple-intelligent-ui@0.6.0'), '许可证清单必须包含 simple-intelligent-ui@0.6.0');
  assert.ok(licenses.includes('mermaid@12.4.1'), '许可证清单必须包含附带运行时 mermaid@12.4.1');
  assert.ok(licenses.includes('react@'), '许可证清单必须包含 react');
  assert.ok(licenses.includes('react-dom@'), '许可证清单必须包含 react-dom');
});

test('diagram 构建期复用 cards 的 surface-client.mjs，不复制一份', () => {
  const localClient = path.join(DIAGRAM_DIR, 'src/surface-client.mjs');
  assert.equal(fs.existsSync(localClient), false, '不应复制 surface-client.mjs');
  const main = fs.readFileSync(path.join(DIAGRAM_DIR, 'src/main.tsx'), 'utf8');
  assert.match(main, /from ['"]\.\.\/\.\.\/cards\/src\/surface-client\.mjs['"]/);
});

test('diagram 目录下不包含任何个人绝对路径', () => {
  const personalPathRe = new RegExp(`/(?:${['Users', 'home'].join('|')})/`);
  const offenders = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const text = fs.readFileSync(full, 'utf8');
        if (personalPathRe.test(text)) {
          offenders.push(path.relative(DIAGRAM_DIR, full));
        }
      }
    }
  }

  walk(DIAGRAM_DIR);
  assert.deepEqual(offenders, [], `禁止在仓库中提交个人绝对路径：${offenders.join(', ')}`);
});

test('ui/index.html、ui/mermaid.js 与 THIRD_PARTY_LICENSES.txt 构建可逐字节复现', async (t) => {
  const esbuildPkg = path.join(DIAGRAM_DIR, 'node_modules/esbuild/package.json');
  if (!fs.existsSync(esbuildPkg)) {
    t.skip('diagram/node_modules 未安装，跳过本地复现构建检查');
    return;
  }
  const { buildDiagramUI } = await import('../scripts/build.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentre-diagram-build-'));
  try {
    const outFile = path.join(tmpDir, 'index.html');
    const assetFile = path.join(tmpDir, 'mermaid.js');
    const licenseFile = path.join(tmpDir, 'THIRD_PARTY_LICENSES.txt');
    await buildDiagramUI({ outFile, assetFile, licenseFile });

    const committedHtml = fs.readFileSync(path.join(DIAGRAM_DIR, 'ui/index.html'));
    const rebuiltHtml = fs.readFileSync(outFile);
    assert.equal(Buffer.compare(committedHtml, rebuiltHtml), 0, 'ui/index.html 与重新构建结果不逐字节一致，请运行 pnpm run build');

    const committedAsset = fs.readFileSync(path.join(DIAGRAM_DIR, 'ui/mermaid.js'));
    const rebuiltAsset = fs.readFileSync(assetFile);
    assert.equal(Buffer.compare(committedAsset, rebuiltAsset), 0, 'ui/mermaid.js 与重新构建结果不逐字节一致，请运行 pnpm run build');

    const committedLic = fs.readFileSync(path.join(DIAGRAM_DIR, 'THIRD_PARTY_LICENSES.txt'));
    const rebuiltLic = fs.readFileSync(licenseFile);
    assert.equal(Buffer.compare(committedLic, rebuiltLic), 0, 'THIRD_PARTY_LICENSES.txt 与重新构建结果不逐字节一致');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
