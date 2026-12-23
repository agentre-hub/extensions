// 使用 esbuild 将「对话卡片」界面插件打包为可逐字节复现的单文件 ui/index.html（≤ 1 MiB）、
// 附带 Mermaid 运行时 ui/mermaid.min.js（≤ 10 MiB）、技能文件 skills/cards/SKILL.md，
// 并生成捆绑依赖的 THIRD_PARTY_LICENSES.txt。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CARDS_DIR = path.resolve(__dirname, '..');
export const DEFAULT_OUT_FILE = path.join(CARDS_DIR, 'ui/index.html');
export const DEFAULT_MERMAID_ASSET_FILE = path.join(CARDS_DIR, 'ui/mermaid.min.js');
export const DEFAULT_SKILL_FILE = path.join(CARDS_DIR, 'skills/cards/SKILL.md');
export const DEFAULT_SKILL_REFERENCE_FILE = path.join(CARDS_DIR, 'skills/cards/reference.md');
export const DEFAULT_SKILL_SRC_DIR = path.join(CARDS_DIR, 'src/skill');
export const DEFAULT_LICENSE_FILE = path.join(CARDS_DIR, 'THIRD_PARTY_LICENSES.txt');
export const MAX_HTML_BYTES = 1024 * 1024;
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const SKILL_CALC_SECTION_HEADING = '本地计算与分步阅读';

function resolvePackageRoot(relInputPath) {
  const normalized = relInputPath.replace(/\\/g, '/');
  const marker = 'node_modules/';
  const lastIdx = normalized.lastIndexOf(marker);
  if (lastIdx === -1) return null;

  const prefix = normalized.slice(0, lastIdx + marker.length);
  const rest = normalized.slice(lastIdx + marker.length);
  const parts = rest.split('/');
  if (parts.length === 0 || !parts[0]) return null;

  const pkgRel = parts[0].startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0];
  return path.join(CARDS_DIR, prefix, pkgRel);
}

function readLicenseText(pkgDir) {
  let entries;
  try {
    entries = fs.readdirSync(pkgDir);
  } catch {
    return '';
  }
  const licenseFiles = entries
    .filter((f) => /^(licen[cs]e|copying|notice)(\..+)?$/i.test(f))
    .sort((a, b) => a.localeCompare(b));

  const texts = [];
  for (const name of licenseFiles) {
    const full = path.join(pkgDir, name);
    try {
      if (fs.statSync(full).isFile()) {
        texts.push(fs.readFileSync(full, 'utf8').trim());
      }
    } catch {
      // 忽略无法读取的文件
    }
  }
  return texts.filter(Boolean).join('\n\n');
}

function formatAuthor(author) {
  if (!author) return '';
  if (typeof author === 'string') return author;
  if (typeof author === 'object') {
    return [author.name, author.email ? `<${author.email}>` : ''].filter(Boolean).join(' ');
  }
  return '';
}

async function extractBundledMermaid() {
  const bundledPath = path.join(
    CARDS_DIR,
    'node_modules/simple-intelligent-ui/dist/react/mermaid/bundled.js',
  );
  const rawModuleText = fs.readFileSync(bundledPath, 'utf8');
  const headerMatch = rawModuleText.match(/^\/\*([\s\S]*?)\*\//);
  let version = 'unknown';
  let licenseText = '';
  if (headerMatch) {
    const lines = headerMatch[1]
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, ''));
    const verIdx = lines.findIndex((line) => /Bundled Mermaid\s+([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/i.test(line));
    if (verIdx >= 0) {
      const verMatch = lines[verIdx].match(/Bundled Mermaid\s+([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/i);
      if (verMatch) version = verMatch[1];
      licenseText = lines.slice(verIdx + 1).join('\n').trim();
    } else {
      licenseText = lines.join('\n').trim();
    }
  }
  const mod = await import(pathToFileURL(bundledPath).href);
  const code = typeof mod.default === 'string' ? mod.default : '';
  if (!code.trim()) {
    throw new Error('simple-intelligent-ui 未导出有效的 Mermaid 运行时');
  }
  return {
    code,
    version,
    licenseText,
  };
}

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

function generateThirdPartyLicenses(metafile, extraRecords = []) {
  const pkgRoots = new Set();
  for (const inputPath of Object.keys(metafile?.inputs || {})) {
    const root = resolvePackageRoot(inputPath);
    if (root) pkgRoots.add(root);
  }

  const records = [...extraRecords];
  for (const pkgDir of pkgRoots) {
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    records.push({
      key: `${pkg.name}@${pkg.version}`,
      name: pkg.name,
      version: pkg.version,
      license: typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license || 'UNKNOWN'),
      author: formatAuthor(pkg.author),
      text: readLicenseText(pkgDir),
    });
  }

  records.sort((a, b) => a.key.localeCompare(b.key));

  const sections = [
    'THIRD-PARTY SOFTWARE NOTICES AND INFORMATION',
    '',
    'This plugin bundle (ui/index.html and ui/mermaid.min.js) incorporates the following third-party packages:',
    '',
  ];

  for (const rec of records) {
    sections.push('========================================================================');
    sections.push(`${rec.name}@${rec.version}`);
    sections.push(`License: ${rec.license}`);
    if (rec.author) sections.push(`Author: ${rec.author}`);
    sections.push('------------------------------------------------------------------------');
    sections.push(rec.text || '(No separate LICENSE file in package; see License field above.)');
    sections.push('');
  }

  return sections.join('\n').trimEnd() + '\n';
}

// 阻止 esbuild 将 5.8 MB 的内置 Mermaid 运行时内联进入口网页；运行时单独打包为附带文件 ui/mermaid.min.js 按需加载。
const stubMermaidBundlePlugin = {
  name: 'stub-mermaid-bundled',
  setup(build) {
    build.onResolve({ filter: /mermaid[/\\]bundled(?:\.js)?$/ }, () => ({
      path: 'stub:mermaid-bundled',
      namespace: 'agentre-stub',
    }));
    build.onResolve({ filter: /^\.\/bundled(?:\.js)?$/ }, (args) => {
      if (args.importer.replace(/\\/g, '/').includes('/mermaid/')) {
        return { path: 'stub:mermaid-bundled', namespace: 'agentre-stub' };
      }
      return null;
    });
    build.onLoad({ filter: /.*/, namespace: 'agentre-stub' }, () => ({
      contents: 'export default "";\n',
      loader: 'js',
    }));
  },
};

function escapeInlineTag(source, tagName) {
  return source.replace(new RegExp(`</${tagName}`, 'gi'), `<\\/${tagName}`);
}

export async function buildCardsUI({
  outFile = DEFAULT_OUT_FILE,
  mermaidAssetFile = DEFAULT_MERMAID_ASSET_FILE,
  skillFile = DEFAULT_SKILL_FILE,
  skillReferenceFile = DEFAULT_SKILL_REFERENCE_FILE,
  licenseFile = DEFAULT_LICENSE_FILE,
} = {}) {
  const result = await esbuild.build({
    entryPoints: ['src/main.tsx'],
    absWorkingDir: CARDS_DIR,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2022', 'chrome110', 'safari16'],
    jsx: 'automatic',
    minify: true,
    legalComments: 'none',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    metafile: true,
    write: false,
    outdir: 'out',
    entryNames: 'app',
    plugins: [stubMermaidBundlePlugin],
  });

  const jsFile = result.outputFiles.find((f) => f.path.endsWith('.js'));
  const cssFile = result.outputFiles.find((f) => f.path.endsWith('.css'));
  if (!jsFile) {
    throw new Error('esbuild 未产出 JS 文件');
  }

  const css = escapeInlineTag((cssFile?.text ?? '').trim(), 'style');
  const js = escapeInlineTag(jsFile.text.trim(), 'script');

  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>对话卡片</title>',
    `<style>${css}</style>`,
    '</head>',
    '<body>',
    '<div id="root"></div>',
    `<script>${js}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');

  const byteSize = Buffer.byteLength(html, 'utf8');
  if (byteSize > MAX_HTML_BYTES) {
    throw new Error(`ui/index.html 体积超出 1 MiB 上限：${byteSize} 字节`);
  }

  const mermaidBundle = await extractBundledMermaid();
  const mermaidBytes = Buffer.byteLength(mermaidBundle.code, 'utf8');
  if (mermaidBytes <= 0 || mermaidBytes > MAX_ASSET_BYTES) {
    throw new Error(`ui/mermaid.min.js 体积非法：${mermaidBytes} 字节`);
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, html, 'utf8');

  if (mermaidAssetFile) {
    fs.mkdirSync(path.dirname(mermaidAssetFile), { recursive: true });
    fs.writeFileSync(mermaidAssetFile, mermaidBundle.code, 'utf8');
  }

  let skillBytes = 0;
  let skillReferenceBytes = 0;
  if (skillFile || skillReferenceFile) {
    const { skillMarkdown, referenceMarkdown } = await buildSkillFiles();
    if (skillFile) {
      skillBytes = Buffer.byteLength(skillMarkdown, 'utf8');
      fs.mkdirSync(path.dirname(skillFile), { recursive: true });
      fs.writeFileSync(skillFile, skillMarkdown, 'utf8');
    }
    if (skillReferenceFile) {
      skillReferenceBytes = Buffer.byteLength(referenceMarkdown, 'utf8');
      fs.mkdirSync(path.dirname(skillReferenceFile), { recursive: true });
      fs.writeFileSync(skillReferenceFile, referenceMarkdown, 'utf8');
    }
  }

  if (licenseFile) {
    const extraRecords = [
      {
        key: `mermaid@${mermaidBundle.version}`,
        name: 'mermaid',
        version: mermaidBundle.version,
        license: 'MIT',
        author: 'Knut Sveidqvist',
        text: mermaidBundle.licenseText,
      },
    ];
    fs.mkdirSync(path.dirname(licenseFile), { recursive: true });
    fs.writeFileSync(licenseFile, generateThirdPartyLicenses(result.metafile, extraRecords), 'utf8');
  }

  return {
    byteSize,
    jsBytes: Buffer.byteLength(js, 'utf8'),
    cssBytes: Buffer.byteLength(css, 'utf8'),
    mermaidBytes,
    skillBytes,
    skillReferenceBytes,
    metafile: result.metafile,
  };
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return process.argv[1] === fileURLToPath(import.meta.url);
  }
}

if (isMain()) {
  const info = await buildCardsUI();
  process.stdout.write(
    `已构建 ui/index.html：${info.byteSize} 字节（JS ${info.jsBytes} B，CSS ${info.cssBytes} B），` +
      `ui/mermaid.min.js：${info.mermaidBytes} 字节，` +
      `skills/cards/SKILL.md：${info.skillBytes} 字节，skills/cards/reference.md：${info.skillReferenceBytes} 字节\n`,
  );
}
