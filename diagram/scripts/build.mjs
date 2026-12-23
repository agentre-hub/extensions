// 使用 esbuild 将「流程图」界面插件打包为可逐字节复现的单文件 ui/index.html（≤ 1 MiB），
// 把 Mermaid 运行时另存为 ui/mermaid.js 附带文件，并生成捆绑依赖的 THIRD_PARTY_LICENSES.txt。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DIAGRAM_DIR = path.resolve(__dirname, '..');
export const DEFAULT_OUT_FILE = path.join(DIAGRAM_DIR, 'ui/index.html');
export const DEFAULT_ASSET_FILE = path.join(DIAGRAM_DIR, 'ui/mermaid.js');
export const DEFAULT_LICENSE_FILE = path.join(DIAGRAM_DIR, 'THIRD_PARTY_LICENSES.txt');
export const MAX_HTML_BYTES = 1024 * 1024;
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;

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
  return path.join(DIAGRAM_DIR, prefix, pkgRel);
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

function generateThirdPartyLicenses(metafile, mermaidLicense) {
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

  records.push({
    key: 'mermaid@12.4.1',
    name: 'mermaid',
    version: '12.4.1',
    license: 'MIT',
    author: 'Knut Sveidqvist',
    text: mermaidLicense,
  });

  records.sort((a, b) => a.key.localeCompare(b.key));

  const sections = [
    'THIRD-PARTY SOFTWARE NOTICES AND INFORMATION',
    '',
    'This bundle (ui/index.html) incorporates the following third-party packages,',
    'and ui/mermaid.js contains the Mermaid runtime:',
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

// 阻止 esbuild 将 5.8 MB 的内置 Mermaid 运行时内联进入口网页；入口通过宿主附带文件请求运行时。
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

async function readMermaidRuntime() {
  const bundledPath = path.join(
    DIAGRAM_DIR,
    'node_modules/simple-intelligent-ui/dist/react/mermaid/bundled.js',
  );
  if (!fs.existsSync(bundledPath)) {
    throw new Error('未找到 simple-intelligent-ui 的 Mermaid 运行时，请先在 diagram 目录安装依赖');
  }
  const fileText = fs.readFileSync(bundledPath, 'utf8');
  const mod = await import(pathToFileURL(bundledPath).href);
  const code = typeof mod.default === 'string' ? mod.default : '';
  if (!code.trim()) {
    throw new Error('simple-intelligent-ui 的 Mermaid 运行时为空');
  }
  const headerMatch = /^\/\*([\s\S]*?)\*\//.exec(fileText);
  const license = headerMatch
    ? headerMatch[1]
        .split('\n')
        .map((line) => line.replace(/^\s*\*\s?/, ''))
        .join('\n')
        .trim()
    : '';
  return { code, license };
}

export async function buildDiagramUI({
  outFile = DEFAULT_OUT_FILE,
  assetFile = DEFAULT_ASSET_FILE,
  licenseFile = DEFAULT_LICENSE_FILE,
} = {}) {
  const runtime = await readMermaidRuntime();
  const runtimeBytes = Buffer.byteLength(runtime.code, 'utf8');
  if (runtimeBytes > MAX_ASSET_BYTES) {
    throw new Error(`ui/mermaid.js 体积超出单文件上限：${runtimeBytes} 字节`);
  }

  const result = await esbuild.build({
    entryPoints: ['src/main.tsx'],
    absWorkingDir: DIAGRAM_DIR,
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
    '<title>流程图</title>',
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

  fs.mkdirSync(path.dirname(assetFile), { recursive: true });
  fs.writeFileSync(assetFile, runtime.code, 'utf8');

  if (licenseFile) {
    fs.mkdirSync(path.dirname(licenseFile), { recursive: true });
    fs.writeFileSync(
      licenseFile,
      generateThirdPartyLicenses(result.metafile, runtime.license),
      'utf8',
    );
  }

  return {
    byteSize,
    jsBytes: Buffer.byteLength(js, 'utf8'),
    cssBytes: Buffer.byteLength(css, 'utf8'),
    assetBytes: runtimeBytes,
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
  const info = await buildDiagramUI();
  process.stdout.write(
    `已构建 ui/index.html：${info.byteSize} 字节（JS ${info.jsBytes} B，CSS ${info.cssBytes} B），ui/mermaid.js：${info.assetBytes} 字节\n`,
  );
}
