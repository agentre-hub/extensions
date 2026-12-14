// 将公共 lib/*.mjs 同步到各自包含的插件目录中，保证单个插件目录可直接独立运行。

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_LIB_FILES = {
  telegram: ['mcp-stdio.mjs', 'agrctl.mjs', 'bridge.mjs', 'markdown.mjs'],
  feishu: ['mcp-stdio.mjs', 'agrctl.mjs', 'bridge.mjs', 'markdown.mjs'],
  ntfy: ['mcp-stdio.mjs'],
};

/**
 * 复制公共库到各插件目录的 lib/ 下。
 * @param {string} rootDir
 * @param {Record<string, string[]>} [targets]
 */
export async function syncAll(rootDir, targets = PLUGIN_LIB_FILES) {
  const libDir = path.join(rootDir, 'lib');
  for (const [plugin, files] of Object.entries(targets)) {
    const destDir = path.join(rootDir, plugin, 'lib');
    await fs.mkdir(destDir, { recursive: true });
    for (const file of files) {
      const src = path.join(libDir, file);
      const dst = path.join(destDir, file);
      const content = await fs.readFile(src);
      await fs.writeFile(dst, content);
    }
  }
}

/**
 * 检查各插件目录的 lib/ 副本是否与根 lib/ 完全一致。
 * @param {string} rootDir
 * @param {Record<string, string[]>} [targets]
 * @returns {Promise<string[]>} 不一致或缺失的相对路径列表
 */
export async function checkSync(rootDir, targets = PLUGIN_LIB_FILES) {
  const libDir = path.join(rootDir, 'lib');
  const diffs = [];
  for (const [plugin, files] of Object.entries(targets)) {
    for (const file of files) {
      const src = path.join(libDir, file);
      const dst = path.join(rootDir, plugin, 'lib', file);
      const rel = `${plugin}/lib/${file}`;
      try {
        const [a, b] = await Promise.all([fs.readFile(src), fs.readFile(dst)]);
        if (!a.equals(b)) diffs.push(rel);
      } catch {
        diffs.push(rel);
      }
    }
  }
  return diffs;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (process.argv.includes('--check')) {
    const diffs = await checkSync(rootDir);
    if (diffs.length > 0) {
      process.stderr.write(`以下插件 lib 副本与根 lib/ 不一致：\n${diffs.join('\n')}\n`);
      process.exit(1);
    }
  } else {
    await syncAll(rootDir);
  }
}
