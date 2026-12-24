// 界面插件共用的打包步骤：单文件网页、内置 Mermaid 运行时提取、第三方许可清单。
// 仓库根目录没有安装依赖，esbuild 由各插件的构建脚本传入。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { MAX_UI_ASSET_BYTES, MAX_UI_ENTRY_BYTES } from './ui-spec.mjs';

function resolvePackageRoot(pluginDir, relInputPath) {
  const normalized = relInputPath.replace(/\\/g, '/');
  const marker = 'node_modules/';
  const lastIdx = normalized.lastIndexOf(marker);
  if (lastIdx === -1) return null;

  const prefix = normalized.slice(0, lastIdx + marker.length);
  const parts = normalized.slice(lastIdx + marker.length).split('/');
  if (!parts[0]) return null;

  const pkgRel = parts[0].startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0];
  return path.join(pluginDir, prefix, pkgRel);
}

function readLicenseText(pkgDir) {
  return fs
    .readdirSync(pkgDir)
    .filter((f) => /^(licen[cs]e|copying|notice)(\..+)?$/i.test(f))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => path.join(pkgDir, name))
    .filter((full) => fs.statSync(full).isFile())
    .map((full) => fs.readFileSync(full, 'utf8').trim())
    .filter(Boolean)
    .join('\n\n');
}

function formatAuthor(author) {
  if (!author) return '';
  if (typeof author === 'string') return author;
  return [author.name, author.email ? `<${author.email}>` : ''].filter(Boolean).join(' ');
}

/**
 * 生成 THIRD_PARTY_LICENSES.txt 的内容。
 * @param {{ pluginDir: string, metafile: any, intro: string[], mermaid: { version: string, licenseText: string } }} opts
 */
export function renderThirdPartyLicenses({ pluginDir, metafile, intro, mermaid }) {
  const pkgRoots = new Set();
  for (const inputPath of Object.keys(metafile.inputs)) {
    const root = resolvePackageRoot(pluginDir, inputPath);
    if (root) pkgRoots.add(root);
  }

  const records = [
    {
      key: `mermaid@${mermaid.version}`,
      license: 'MIT',
      author: 'Knut Sveidqvist',
      text: mermaid.licenseText,
    },
  ];
  for (const pkgDir of pkgRoots) {
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    records.push({
      key: `${pkg.name}@${pkg.version}`,
      license: typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license || 'UNKNOWN'),
      author: formatAuthor(pkg.author),
      text: readLicenseText(pkgDir),
    });
  }
  records.sort((a, b) => a.key.localeCompare(b.key));

  const sections = ['THIRD-PARTY SOFTWARE NOTICES AND INFORMATION', '', ...intro, ''];
  for (const rec of records) {
    sections.push('========================================================================');
    sections.push(rec.key);
    sections.push(`License: ${rec.license}`);
    if (rec.author) sections.push(`Author: ${rec.author}`);
    sections.push('------------------------------------------------------------------------');
    sections.push(rec.text || '(No separate LICENSE file in package; see License field above.)');
    sections.push('');
  }
  return sections.join('\n').trimEnd() + '\n';
}

/**
 * 取出 simple-intelligent-ui 内置的 Mermaid 运行时，版本与许可文本读自它的文件头注释。
 * @param {string} pluginDir
 */
export async function readBundledMermaid(pluginDir) {
  const bundledPath = path.join(
    pluginDir,
    'node_modules/simple-intelligent-ui/dist/react/mermaid/bundled.js',
  );
  const header = /^\/\*([\s\S]*?)\*\//.exec(fs.readFileSync(bundledPath, 'utf8'));
  const lines = (header?.[1] ?? '').split('\n').map((line) => line.replace(/^\s*\*\s?/, ''));
  const versionRe = /Bundled Mermaid\s+([0-9]+\.[0-9]+\.[0-9]+\S*)/i;
  const versionLine = lines.findIndex((line) => versionRe.test(line));
  if (versionLine === -1) {
    throw new Error('simple-intelligent-ui 的 Mermaid 运行时文件头里没有版本号');
  }

  const mod = await import(pathToFileURL(bundledPath).href);
  const code = typeof mod.default === 'string' ? mod.default : '';
  const bytes = Buffer.byteLength(code, 'utf8');
  if (!code.trim()) {
    throw new Error('simple-intelligent-ui 未导出有效的 Mermaid 运行时');
  }
  if (bytes > MAX_UI_ASSET_BYTES) {
    throw new Error(`Mermaid 运行时体积超出附带文件上限：${bytes} 字节`);
  }
  return {
    code,
    bytes,
    version: versionRe.exec(lines[versionLine])[1],
    licenseText: lines.slice(versionLine + 1).join('\n').trim(),
  };
}

// 阻止 esbuild 将 5.8 MB 的内置 Mermaid 运行时内联进入口网页；页面经宿主按需请求附带文件。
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

/**
 * 把 src/main.tsx 打包成脚本与样式全部内联的单个网页。
 * @param {{ esbuild: any, pluginDir: string, title: string }} opts
 */
export async function buildSingleFilePage({ esbuild, pluginDir, title }) {
  const result = await esbuild.build({
    entryPoints: ['src/main.tsx'],
    absWorkingDir: pluginDir,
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
    `<title>${title}</title>`,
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
  if (byteSize > MAX_UI_ENTRY_BYTES) {
    throw new Error(`ui/index.html 体积超出 1 MiB 上限：${byteSize} 字节`);
  }
  return {
    html,
    byteSize,
    jsBytes: Buffer.byteLength(js, 'utf8'),
    cssBytes: Buffer.byteLength(css, 'utf8'),
    metafile: result.metafile,
  };
}

/** 写出构建产物，按需创建上级目录。 */
export function writeOutput(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

/** 判断某个模块是否正被 node 直接运行。 */
export function isMainModule(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
