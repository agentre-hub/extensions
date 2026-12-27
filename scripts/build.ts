// 构建全部扩展的产物。产物要提交：安装后直接用 node 运行，不会再构建。
//
//   pnpm build              构建全部
//   pnpm build ntfy cards   只构建这几个

import fs from 'node:fs';
import path from 'node:path';

import { buildCards } from '../cards/build.ts';
import { buildRemoteDesktop } from '../remote-desktop/build.ts';
import { bundleServer, REPO_ROOT } from './bundle.ts';
import { collectLicenses, renderLicenses } from './licenses.ts';

/** 带本地程序的扩展：<目录>/src/server.ts 打包成 <目录>/dist/server.mjs。 */
export const SERVERS = ['browser', 'database', 'feishu', 'github', 'ntfy', 'status-panel', 'telegram'];

/** 产物相对扩展目录的路径与内容；打进了第三方包时附带许可清单。 */
export async function buildServer(name: string): Promise<Record<string, string>> {
  const { code, moduleIds } = await bundleServer(path.join(REPO_ROOT, name, 'src/server.ts'));
  const files: Record<string, string> = { 'dist/server.mjs': code };
  const licenses = collectLicenses(moduleIds);
  if (licenses.length > 0) {
    files['THIRD_PARTY_LICENSES.txt'] = renderLicenses(
      'This bundle (dist/server.mjs) incorporates the following third-party packages:',
      licenses,
    );
  }
  return files;
}

/** 按名称构建一个扩展。 */
export async function buildExtension(name: string): Promise<Record<string, string>> {
  if (name === 'cards') return buildCards();
  if (name === 'remote-desktop') return buildRemoteDesktop();
  if (SERVERS.includes(name)) return buildServer(name);
  throw new Error(`没有需要构建的扩展：${name}`);
}

if (import.meta.main) {
  const names = process.argv.length > 2 ? process.argv.slice(2) : [...SERVERS, 'cards', 'remote-desktop'];
  for (const name of names) {
    for (const [rel, content] of Object.entries(await buildExtension(name))) {
      const file = path.join(REPO_ROOT, name, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      process.stdout.write(`${name}/${rel}  ${Buffer.byteLength(content)} 字节\n`);
    }
  }
}
