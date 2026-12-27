// 生成 THIRD_PARTY_LICENSES.txt：列出打进产物的每个第三方包与它的许可文本。

import fs from 'node:fs';
import path from 'node:path';

export interface LicenseRecord {
  /** 包名@版本 */
  key: string;
  license: string;
  author: string;
  text: string;
}

interface PackageJson {
  name: string;
  version: string;
  license?: unknown;
  author?: string | { name?: string; email?: string };
}

/** 从模块路径找出它所在的包目录；不在 node_modules 里的返回 null。 */
function packageRoot(moduleId: string): string | null {
  const normalized = moduleId.replace(/\\/g, '/');
  const marker = '/node_modules/';
  const at = normalized.lastIndexOf(marker);
  if (at === -1) return null;
  const [scope, name] = normalized.slice(at + marker.length).split('/');
  return normalized.slice(0, at + marker.length) + (scope.startsWith('@') ? `${scope}/${name}` : scope);
}

function readLicenseText(pkgDir: string): string {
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

function formatAuthor(author: PackageJson['author']): string {
  if (!author) return '';
  if (typeof author === 'string') return author;
  return [author.name, author.email ? `<${author.email}>` : ''].filter(Boolean).join(' ');
}

/** 找出这些模块来自哪些第三方包。 */
export function collectLicenses(moduleIds: string[]): LicenseRecord[] {
  const roots = new Set(moduleIds.map(packageRoot).filter((root) => root !== null));
  return [...roots].map((root) => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as PackageJson;
    return {
      key: `${pkg.name}@${pkg.version}`,
      license: typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license || 'UNKNOWN'),
      author: formatAuthor(pkg.author),
      text: readLicenseText(root),
    };
  });
}

export function renderLicenses(intro: string, records: LicenseRecord[]): string {
  const sections = ['THIRD-PARTY SOFTWARE NOTICES AND INFORMATION', '', intro, ''];
  for (const rec of [...records].sort((a, b) => a.key.localeCompare(b.key))) {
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
