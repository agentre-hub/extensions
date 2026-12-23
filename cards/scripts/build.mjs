// 使用 esbuild 将「对话卡片」界面插件打包为可逐字节复现的单文件 ui/index.html（≤ 1 MiB），
// 并生成捆绑依赖的 THIRD_PARTY_LICENSES.txt。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CARDS_DIR = path.resolve(__dirname, '..');
export const DEFAULT_OUT_FILE = path.join(CARDS_DIR, 'ui/index.html');
export const DEFAULT_LICENSE_FILE = path.join(CARDS_DIR, 'THIRD_PARTY_LICENSES.txt');
export const MAX_HTML_BYTES = 1024 * 1024;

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

function generateThirdPartyLicenses(metafile) {
  const pkgRoots = new Set();
  for (const inputPath of Object.keys(metafile?.inputs || {})) {
    const root = resolvePackageRoot(inputPath);
    if (root) pkgRoots.add(root);
  }

  const records = [];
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
    'This bundle (ui/index.html) incorporates the following third-party packages:',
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

// 阻止 esbuild 将 5.8 MB 的内置 Mermaid 运行时内联进入口网页；卡片内流程图由后续任务按附带文件按需加载。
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

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, html, 'utf8');

  if (licenseFile) {
    fs.mkdirSync(path.dirname(licenseFile), { recursive: true });
    fs.writeFileSync(licenseFile, generateThirdPartyLicenses(result.metafile), 'utf8');
  }

  return {
    byteSize,
    jsBytes: Buffer.byteLength(js, 'utf8'),
    cssBytes: Buffer.byteLength(css, 'utf8'),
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
    `已构建 ui/index.html：${info.byteSize} 字节（JS ${info.jsBytes} B，CSS ${info.cssBytes} B）\n`,
  );
}
