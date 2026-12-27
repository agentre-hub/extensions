// 「卡片与流程图」的产物：单文件网页 ui/index.html（≤ 1 MiB）、按需加载的 Mermaid 运行时
// ui/mermaid.min.js（≤ 10 MiB）、技能文件 skills/cards/{SKILL,reference}.md 与第三方许可清单。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { getCardCheatsheet, getCardGuide } from 'simple-intelligent-ui/prompt';
import type { Plugin } from 'vite';

import { bundlePage, REPO_ROOT } from '../scripts/bundle.ts';
import { collectLicenses, renderLicenses } from '../scripts/licenses.ts';
import { MAX_UI_ASSET_BYTES } from '../scripts/ui-spec.ts';

const SKILL_SRC_DIR = path.join(import.meta.dirname, 'src/skill');
const SKILL_CALC_SECTION_HEADING = '本地计算与分步阅读';

/**
 * 按二级标题名从 Markdown 指南中精确提取一个章节（跳过代码围栏内的伪标题）。
 * 目标标题缺失时直接抛错，防止库升级改名后静默产出残缺技能。
 */
export function extractGuideSection(markdown: string, heading: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const target = `## ${heading}`;
  let activeFence: { char: string; len: number } | null = null;
  let start = -1;
  let end = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!activeFence) {
      const open = /^([ ]{0,3})(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && !(open[2][0] === '`' && open[3].includes('`'))) {
        activeFence = { char: open[2][0], len: open[2].length };
        continue;
      }
      if (start === -1) {
        if (line.trim() === target) {
          start = i;
        }
      } else if (/^#{1,2}\s+/.test(line)) {
        end = i;
        break;
      }
    } else {
      const close = /^([ ]{0,3})(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[2][0] === activeFence.char && close[2].length >= activeFence.len) {
        activeFence = null;
      }
    }
  }

  if (start === -1) {
    throw new Error(`完整指南中缺少章节「${heading}」`);
  }
  return lines.slice(start, end).join('\n').trim();
}

const normalize = (text: string) => text.replace(/\r\n?/g, '\n').trim();

/** 由手写段落与 simple-intelligent-ui 自带的指南拼出 SKILL.md 与 reference.md。 */
export function buildSkillFiles(): { skillMarkdown: string; referenceMarkdown: string } {
  const names = fs
    .readdirSync(SKILL_SRC_DIR)
    .filter((name) => name.endsWith('.md'))
    .sort((a, b) => a.localeCompare(b));
  if (names.length === 0) {
    throw new Error(`技能手写源目录为空：${SKILL_SRC_DIR}`);
  }
  const handwritten = names.map((name) => normalize(fs.readFileSync(path.join(SKILL_SRC_DIR, name), 'utf8')));

  const cheatsheet = normalize(getCardCheatsheet('zh', { mermaid: false }));
  const fullGuide = normalize(getCardGuide('zh', { mermaid: false }));
  const calcSection = extractGuideSection(fullGuide, SKILL_CALC_SECTION_HEADING);

  const cheatsheetBlock = [
    '## 语法速查',
    '',
    cheatsheet,
    '',
    '需要查某个组件的完整属性或更多写法时，可按需读取本技能目录下的 `reference.md`。',
  ].join('\n');

  return {
    skillMarkdown: [...handwritten, cheatsheetBlock, calcSection].join('\n\n') + '\n',
    referenceMarkdown: fullGuide + '\n',
  };
}

interface Mermaid {
  code: string;
  version: string;
  licenseText: string;
}

/** 取出 simple-intelligent-ui 内置的 Mermaid 运行时，版本与许可文本读自它的文件头注释。 */
async function readBundledMermaid(): Promise<Mermaid> {
  // 它不在这个包对外声明的入口里，只能按路径取。
  const file = path.join(REPO_ROOT, 'node_modules/simple-intelligent-ui/dist/react/mermaid/bundled.js');
  const header = /^\/\*([\s\S]*?)\*\//.exec(fs.readFileSync(file, 'utf8'));
  const lines = (header?.[1] ?? '').split('\n').map((line) => line.replace(/^\s*\*\s?/, ''));
  const versionRe = /Bundled Mermaid\s+([0-9]+\.[0-9]+\.[0-9]+\S*)/i;
  const versionLine = lines.findIndex((line) => versionRe.test(line));
  const version = versionRe.exec(lines[versionLine] ?? '')?.[1];
  if (!version) {
    throw new Error('simple-intelligent-ui 的 Mermaid 运行时文件头里没有版本号');
  }

  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  const code = typeof mod.default === 'string' ? mod.default : '';
  if (!code.trim()) {
    throw new Error('simple-intelligent-ui 未导出有效的 Mermaid 运行时');
  }
  const bytes = Buffer.byteLength(code);
  if (bytes > MAX_UI_ASSET_BYTES) {
    throw new Error(`Mermaid 运行时体积超出附带文件上限：${bytes} 字节`);
  }
  return { code, version, licenseText: lines.slice(versionLine + 1).join('\n').trim() };
}

const MERMAID_STUB = '\0stub:mermaid-bundled';

/** 不把 5.8 MB 的内置 Mermaid 运行时打进入口网页；页面经宿主按需请求附带文件。 */
const stubMermaid: Plugin = {
  name: 'stub-mermaid-bundled',
  enforce: 'pre',
  resolveId(source, importer) {
    const inMermaidDir = importer?.replace(/\\/g, '/').includes('/mermaid/') ?? false;
    const isBundled = /mermaid[/\\]bundled(?:\.js)?$/.test(source) || (inMermaidDir && /^\.\/bundled(?:\.js)?$/.test(source));
    return isBundled ? MERMAID_STUB : null;
  },
  load(id) {
    return id === MERMAID_STUB ? 'export default "";\n' : null;
  },
};

/** 产物相对 cards/ 的路径与内容。 */
export async function buildCards(): Promise<Record<string, string>> {
  const page = await bundlePage(path.join(import.meta.dirname, 'src/main.tsx'), '卡片与流程图', [stubMermaid]);
  const mermaid = await readBundledMermaid();
  const { skillMarkdown, referenceMarkdown } = buildSkillFiles();
  return {
    'ui/index.html': page.html,
    'ui/mermaid.min.js': mermaid.code,
    'skills/cards/SKILL.md': skillMarkdown,
    'skills/cards/reference.md': referenceMarkdown,
    'THIRD_PARTY_LICENSES.txt': renderLicenses(
      'This plugin bundle (ui/index.html and ui/mermaid.min.js) incorporates the following third-party packages:',
      [
        ...collectLicenses(page.moduleIds),
        {
          key: `mermaid@${mermaid.version}`,
          license: 'MIT',
          author: 'Knut Sveidqvist',
          text: mermaid.licenseText,
        },
      ],
    ),
  };
}
