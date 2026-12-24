// 使用 esbuild 将「卡片与流程图」界面插件打包为可逐字节复现的单文件 ui/index.html（≤ 1 MiB）、
// 附带 Mermaid 运行时 ui/mermaid.min.js（≤ 10 MiB）、技能文件 skills/cards/SKILL.md，
// 并生成捆绑依赖的 THIRD_PARTY_LICENSES.txt。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

import {
  buildSingleFilePage,
  isMainModule,
  readBundledMermaid,
  renderThirdPartyLicenses,
  writeOutput,
} from '../../scripts/ui-build.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CARDS_DIR = path.resolve(__dirname, '..');
export const DEFAULT_OUT_FILE = path.join(CARDS_DIR, 'ui/index.html');
export const DEFAULT_MERMAID_ASSET_FILE = path.join(CARDS_DIR, 'ui/mermaid.min.js');
export const DEFAULT_SKILL_FILE = path.join(CARDS_DIR, 'skills/cards/SKILL.md');
export const DEFAULT_SKILL_REFERENCE_FILE = path.join(CARDS_DIR, 'skills/cards/reference.md');
export const DEFAULT_SKILL_SRC_DIR = path.join(CARDS_DIR, 'src/skill');
export const DEFAULT_LICENSE_FILE = path.join(CARDS_DIR, 'THIRD_PARTY_LICENSES.txt');
export const SKILL_CALC_SECTION_HEADING = '本地计算与分步阅读';

/**
 * 按二级标题名从 Markdown 指南中精确提取一个章节（跳过代码围栏内的伪标题）。
 * 目标标题缺失时直接抛错，防止库升级改名后静默产出残缺技能。
 */
export function extractGuideSection(markdown, heading) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const target = `## ${heading}`;
  let activeFence = null;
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

export async function buildSkillFiles(skillSrcDir = DEFAULT_SKILL_SRC_DIR) {
  const entries = fs
    .readdirSync(skillSrcDir)
    .filter((name) => name.endsWith('.md'))
    .sort((a, b) => a.localeCompare(b));
  if (entries.length === 0) {
    throw new Error(`技能手写源目录为空：${skillSrcDir}`);
  }

  const handwritten = entries.map((name) =>
    fs.readFileSync(path.join(skillSrcDir, name), 'utf8').replace(/\r\n?/g, '\n').trim(),
  );

  const promptPath = path.join(
    CARDS_DIR,
    'node_modules/simple-intelligent-ui/dist/prompt/index.js',
  );
  const { getCardCheatsheet, getCardGuide } = await import(pathToFileURL(promptPath).href);
  const cheatsheet = getCardCheatsheet('zh', { mermaid: false }).replace(/\r\n?/g, '\n').trim();
  const fullGuide = getCardGuide('zh', { mermaid: false }).replace(/\r\n?/g, '\n').trim();
  const calcSection = extractGuideSection(fullGuide, SKILL_CALC_SECTION_HEADING);

  const cheatsheetBlock = [
    '## 语法速查',
    '',
    cheatsheet,
    '',
    '需要查某个组件的完整属性或更多写法时，可按需读取本技能目录下的 `reference.md`。',
  ].join('\n');

  const skillMarkdown = [...handwritten, cheatsheetBlock, calcSection].join('\n\n') + '\n';
  const referenceMarkdown = fullGuide + '\n';

  return { skillMarkdown, referenceMarkdown };
}

export async function buildSkillMarkdown(skillSrcDir = DEFAULT_SKILL_SRC_DIR) {
  const { skillMarkdown } = await buildSkillFiles(skillSrcDir);
  return skillMarkdown;
}

export async function buildCardsUI({
  outFile = DEFAULT_OUT_FILE,
  mermaidAssetFile = DEFAULT_MERMAID_ASSET_FILE,
  skillFile = DEFAULT_SKILL_FILE,
  skillReferenceFile = DEFAULT_SKILL_REFERENCE_FILE,
  licenseFile = DEFAULT_LICENSE_FILE,
} = {}) {
  const page = await buildSingleFilePage({ esbuild, pluginDir: CARDS_DIR, title: '卡片与流程图' });
  const mermaid = await readBundledMermaid(CARDS_DIR);
  const { skillMarkdown, referenceMarkdown } = await buildSkillFiles();

  writeOutput(outFile, page.html);
  writeOutput(mermaidAssetFile, mermaid.code);
  writeOutput(skillFile, skillMarkdown);
  writeOutput(skillReferenceFile, referenceMarkdown);
  writeOutput(
    licenseFile,
    renderThirdPartyLicenses({
      pluginDir: CARDS_DIR,
      metafile: page.metafile,
      intro: [
        'This plugin bundle (ui/index.html and ui/mermaid.min.js) incorporates the following third-party packages:',
      ],
      mermaid,
    }),
  );

  return {
    byteSize: page.byteSize,
    jsBytes: page.jsBytes,
    cssBytes: page.cssBytes,
    mermaidBytes: mermaid.bytes,
    skillBytes: Buffer.byteLength(skillMarkdown, 'utf8'),
    skillReferenceBytes: Buffer.byteLength(referenceMarkdown, 'utf8'),
    metafile: page.metafile,
  };
}

if (isMainModule(import.meta.url)) {
  const info = await buildCardsUI();
  process.stdout.write(
    `已构建 ui/index.html：${info.byteSize} 字节（JS ${info.jsBytes} B，CSS ${info.cssBytes} B），` +
      `ui/mermaid.min.js：${info.mermaidBytes} 字节，` +
      `skills/cards/SKILL.md：${info.skillBytes} 字节，skills/cards/reference.md：${info.skillReferenceBytes} 字节\n`,
  );
}
