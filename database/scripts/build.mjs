// 使用 esbuild 将数据库插件打包为单文件 ESM，并生成捆绑依赖的第三方许可证清单。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DB_DIR = path.resolve(__dirname, '..');
export const DEFAULT_OUT_FILE = path.join(DB_DIR, 'dist/server.mjs');
export const DEFAULT_LICENSE_FILE = path.join(DB_DIR, 'THIRD_PARTY_LICENSES.txt');

const ESM_CJS_BANNER =
  "import { createRequire as __agentreCreateRequire } from 'node:module';\n" +
  'const require = __agentreCreateRequire(import.meta.url);';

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
  return path.join(DB_DIR, prefix, pkgRel);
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
    'This bundle (dist/server.mjs) incorporates the following third-party packages:',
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

export async function buildBundle({
  outFile = DEFAULT_OUT_FILE,
  licenseFile = DEFAULT_LICENSE_FILE,
} = {}) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  const result = await esbuild.build({
    entryPoints: ['src/server.mjs'],
    absWorkingDir: DB_DIR,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    legalComments: 'eof',
    external: ['pg-native'],
    metafile: true,
    outfile: outFile,
    banner: { js: ESM_CJS_BANNER },
  });

  if (licenseFile) {
    fs.mkdirSync(path.dirname(licenseFile), { recursive: true });
    const licenseContent = generateThirdPartyLicenses(result.metafile);
    fs.writeFileSync(licenseFile, licenseContent, 'utf8');
  }

  return result;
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
  await buildBundle();
}
