// 「远程桌面」的产物：网页 dist/public/、服务端 dist/server.mjs 与第三方许可清单。

import fs from 'node:fs';
import path from 'node:path';

import { build } from 'vite';

import { bundleServer, REPO_ROOT } from '../scripts/bundle.ts';
import { renderLicenses, type LicenseRecord } from '../scripts/licenses.ts';

/** noVNC 里分属几种许可的代码。 */
function novncLicenses(): LicenseRecord[] {
  const dir = path.join(REPO_ROOT, 'node_modules/@novnc/novnc');
  const read = (rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8').trim();
  const { name, version, license, author } = JSON.parse(read('package.json')) as Record<string, string>;
  // DES 的版权声明只在源码里，打包时注释会被去掉。
  const des = /^\/\*[\s\S]*?\*\//.exec(read('core/crypto/des.js'))?.[0];
  if (!des) throw new Error('noVNC 的 des.js 开头没有版权声明了');
  const key = `${name}@${version}`;
  const source = `Bundled unmodified and minified. Source code form:\nhttps://registry.npmjs.org/${name}/-/novnc-${version}.tgz\nhttps://github.com/novnc/noVNC/tree/v${version}`;
  return [
    { key, license, author, text: `${source}\n\n${read('LICENSE.txt')}\n\n${read('docs/LICENSE.MPL-2.0')}` },
    { key: `${key} core/crypto/des.js`, license: 'See below', author: '', text: des },
    { key: `${key} vendor/pako`, license: 'MIT', author: '', text: read('vendor/pako/LICENSE') },
  ];
}

/** 网页的各个文件：index.html、main.js 与 index.css。 */
async function buildWeb(): Promise<Record<string, string>> {
  // 见 scripts/bundle.ts：环境里的取值不能影响产物。
  process.env.NODE_ENV = 'production';
  const result = await build({
    configFile: false,
    envDir: false,
    root: path.join(import.meta.dirname, 'src/web'),
    base: './',
    publicDir: false,
    logLevel: 'warn',
    build: {
      write: false,
      target: ['es2022', 'chrome110', 'safari16'],
      // 页面的 CSP 不许内联脚本。
      modulePreload: false,
      assetsInlineLimit: 0,
      rolldownOptions: {
        output: { entryFileNames: 'main.js', assetFileNames: '[name][extname]', codeSplitting: false },
      },
    },
  });
  const files = [result].flat().flatMap((one) => ('output' in one ? one.output : []));
  return Object.fromEntries(files.map((file) => [file.fileName, file.type === 'chunk' ? file.code : String(file.source)]));
}

/** 产物相对 remote-desktop/ 的路径与内容。 */
export async function buildRemoteDesktop(): Promise<Record<string, string>> {
  const web = await buildWeb();
  const { code } = await bundleServer(path.join(import.meta.dirname, 'src/server/main.ts'));
  return {
    ...Object.fromEntries(Object.entries(web).map(([name, content]) => [`dist/public/${name}`, content])),
    'dist/server.mjs': code,
    'THIRD_PARTY_LICENSES.txt': renderLicenses(
      'This app bundle (dist/public/main.js) incorporates the following third-party software:',
      novncLicenses(),
    ),
  };
}
