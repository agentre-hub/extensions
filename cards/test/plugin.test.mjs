import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePluginUI, scanSkillNames, MAX_UI_ENTRY_BYTES, MAX_UI_ASSET_BYTES } from '../../scripts/ui-spec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CARDS_DIR = path.resolve(__dirname, '..');

test('cards plugin.json、icon.svg、ui/index.html、ui/mermaid.min.js、技能与 THIRD_PARTY_LICENSES.txt 符合契约', async () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(CARDS_DIR, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'cards');
  assert.equal(plugin.version, '0.1.0');
  const ext = plugin.extensions['com.agentrehub'];
  assert.equal(ext.displayName, '卡片与流程图');
  assert.equal(ext.icon, './icon.svg');
  assert.equal(ext.publisher, 'Agentre');
  assert.equal(fs.existsSync(path.join(CARDS_DIR, 'mcp.json')), false, '卡片与流程图不应包含 MCP 服务');

  const skillNames = await scanSkillNames(CARDS_DIR);
  assert.deepEqual(skillNames, ['cards']);
  assert.deepEqual(ext.ui.claims.find((c) => c.name === 'card').requiredBySkills, ['cards']);

  const { ui, errors } = await parsePluginUI(CARDS_DIR, ext.ui, { hasServer: false, skillNames });
  assert.deepEqual(errors, []);
  assert.equal(ui.api, 1);
  assert.equal(ui.entry.path, 'ui/index.html');
  assert.ok(ui.entry.size > 0 && ui.entry.size <= MAX_UI_ENTRY_BYTES, `ui/index.html 体积 ${ui.entry.size} 须在 1..1 MiB 内`);
  assert.equal(ui.assets?.length, 1);
  assert.equal(ui.assets[0].path, 'ui/mermaid.min.js');
  assert.ok(
    ui.assets[0].size > 1024 * 1024 && ui.assets[0].size <= MAX_UI_ASSET_BYTES,
    `ui/mermaid.min.js 体积 ${ui.assets[0].size} 须在 1 MiB..10 MiB 内`,
  );
  assert.deepEqual(ui.claims, [
    { placement: 'fence', name: 'mermaid' },
    { placement: 'fence', name: 'mmd' },
    { placement: 'tag', name: 'card' },
  ]);
  assert.deepEqual(ui.actions, ['draft', 'expand', 'message', 'open-link', 'remote-images']);
  assert.equal(ui.domains, undefined, '卡片与流程图不声明外链域名');

  const icon = fs.readFileSync(path.join(CARDS_DIR, 'icon.svg'), 'utf8');
  assert.match(icon, /viewBox="0 0 24 24"/);
  assert.match(icon, /<rect width="24" height="24" fill="#[0-9A-Fa-f]{6}"/);

  const html = fs.readFileSync(path.join(CARDS_DIR, 'ui/index.html'), 'utf8');
  assert.ok(html.includes('<style>') && html.includes('</style>'), 'CSS 必须内联到 ui/index.html');
  assert.ok(html.includes('<script>') && html.includes('</script>'), 'JS 必须内联到 ui/index.html');
  assert.ok(!/<script[^>]+src=/i.test(html), '禁止外链 script');
  assert.ok(!/<link[^>]+rel=["']?stylesheet/i.test(html), '禁止外链 stylesheet');
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, '必须包含内联脚本块');
  assert.equal(scriptMatch[1].toLowerCase().includes('</script'), false, '内联脚本中不能出现未转义的 </script');
  assert.equal(html.includes('bundledMermaidSource'), false, 'ui/index.html 不得内联 Mermaid 运行时');
  assert.equal(html.includes('mermaidAPI'), false, 'ui/index.html 不得包含 Mermaid 引擎代码');

  const licenses = fs.readFileSync(path.join(CARDS_DIR, 'THIRD_PARTY_LICENSES.txt'), 'utf8');
  assert.ok(licenses.includes('simple-intelligent-ui@0.6.1'), '许可证清单必须包含 simple-intelligent-ui@0.6.1');
  assert.ok(licenses.includes('mermaid@12.4.1'), '许可证清单必须包含 mermaid@12.4.1');
  assert.ok(licenses.includes('react@'), '许可证清单必须包含 react');
  assert.ok(licenses.includes('react-dom@'), '许可证清单必须包含 react-dom');
});

test('cards 目录下不包含任何个人绝对路径', () => {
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
          offenders.push(path.relative(CARDS_DIR, full));
        }
      }
    }
  }

  walk(CARDS_DIR);
  assert.deepEqual(offenders, [], `禁止在仓库中提交个人绝对路径：${offenders.join(', ')}`);
});

test('ui/index.html、ui/mermaid.min.js、skills/cards/{SKILL,reference}.md 与 THIRD_PARTY_LICENSES.txt 构建可逐字节复现', async (t) => {
  const esbuildPkg = path.join(CARDS_DIR, 'node_modules/esbuild/package.json');
  if (!fs.existsSync(esbuildPkg)) {
    t.skip('cards/node_modules 未安装，跳过本地复现构建检查');
    return;
  }
  const { buildCardsUI } = await import('../scripts/build.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentre-cards-build-'));
  try {
    const outFile = path.join(tmpDir, 'index.html');
    const mermaidAssetFile = path.join(tmpDir, 'mermaid.min.js');
    const skillFile = path.join(tmpDir, 'SKILL.md');
    const skillReferenceFile = path.join(tmpDir, 'reference.md');
    const licenseFile = path.join(tmpDir, 'THIRD_PARTY_LICENSES.txt');
    await buildCardsUI({ outFile, mermaidAssetFile, skillFile, skillReferenceFile, licenseFile });

    const committedHtml = fs.readFileSync(path.join(CARDS_DIR, 'ui/index.html'));
    const rebuiltHtml = fs.readFileSync(outFile);
    assert.equal(Buffer.compare(committedHtml, rebuiltHtml), 0, 'ui/index.html 与重新构建结果不逐字节一致，请运行 pnpm run build');

    const committedMermaid = fs.readFileSync(path.join(CARDS_DIR, 'ui/mermaid.min.js'));
    const rebuiltMermaid = fs.readFileSync(mermaidAssetFile);
    assert.equal(Buffer.compare(committedMermaid, rebuiltMermaid), 0, 'ui/mermaid.min.js 与重新构建结果不逐字节一致');

    const committedSkill = fs.readFileSync(path.join(CARDS_DIR, 'skills/cards/SKILL.md'));
    const rebuiltSkill = fs.readFileSync(skillFile);
    assert.equal(Buffer.compare(committedSkill, rebuiltSkill), 0, 'skills/cards/SKILL.md 与重新构建结果不逐字节一致');

    const committedRef = fs.readFileSync(path.join(CARDS_DIR, 'skills/cards/reference.md'));
    const rebuiltRef = fs.readFileSync(skillReferenceFile);
    assert.equal(Buffer.compare(committedRef, rebuiltRef), 0, 'skills/cards/reference.md 与重新构建结果不逐字节一致');

    const committedLic = fs.readFileSync(path.join(CARDS_DIR, 'THIRD_PARTY_LICENSES.txt'));
    const rebuiltLic = fs.readFileSync(licenseFile);
    assert.equal(Buffer.compare(committedLic, rebuiltLic), 0, 'THIRD_PARTY_LICENSES.txt 与重新构建结果不逐字节一致');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
