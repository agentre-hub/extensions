// 用 esbuild 把页面脚本与 noVNC 打成 public/main.js，并生成第三方许可清单。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOVNC_DIR = path.join(APP_DIR, 'node_modules/@novnc/novnc');
const RULE = '='.repeat(72);

function renderLicenses() {
  const read = (rel) => fs.readFileSync(path.join(NOVNC_DIR, rel), 'utf8').trim();
  const { name, version, license, author } = JSON.parse(read('package.json'));
  // DES 的版权声明只在源码里，打包时注释会被去掉。
  const des = /^\/\*[\s\S]*?\*\//.exec(read('core/crypto/des.js'))[0];
  const sections = [
    [`${name}@${version}`, `License: ${license}\nAuthor: ${author}\n\n`
      + `Bundled unmodified and minified. Source code form:\nhttps://registry.npmjs.org/${name}/-/novnc-${version}.tgz\nhttps://github.com/novnc/noVNC/tree/v${version}\n\n${read('LICENSE.txt')}`],
    ['Mozilla Public License 2.0', read('docs/LICENSE.MPL-2.0')],
    ['DES (core/crypto/des.js in noVNC)', des],
    ['pako (vendor/pako in noVNC)', read('vendor/pako/LICENSE')],
  ];
  return [
    'THIRD-PARTY SOFTWARE NOTICES AND INFORMATION',
    'This bundle (public/main.js) incorporates the following third-party software:',
    ...sections.map(([title, body]) => `${RULE}\n${title}\n${'-'.repeat(72)}\n${body}`),
  ].join('\n\n') + '\n';
}

await esbuild.build({
  entryPoints: ['src/main.js'],
  absWorkingDir: APP_DIR,
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2022', 'chrome110', 'safari16'],
  legalComments: 'none',
  outfile: 'public/main.js',
});
fs.writeFileSync(path.join(APP_DIR, 'THIRD_PARTY_LICENSES.txt'), renderLicenses());
