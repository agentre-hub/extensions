// 打进 dist/public/main.js 的第三方代码的许可清单。

import fs from 'node:fs';
import path from 'node:path';

const RULE = '='.repeat(72);

export function renderLicenses(novncDir: string): string {
  const read = (rel: string) => fs.readFileSync(path.join(novncDir, rel), 'utf8').trim();
  const { name, version, license, author } = JSON.parse(read('package.json'));
  // DES 的版权声明只在源码里，打包时注释会被去掉。
  const des = /^\/\*[\s\S]*?\*\//.exec(read('core/crypto/des.js'))?.[0];
  if (!des) throw new Error('noVNC 的 des.js 开头没有版权声明了');
  const sections = [
    [`${name}@${version}`, `License: ${license}\nAuthor: ${author}\n\n`
      + `Bundled unmodified and minified. Source code form:\nhttps://registry.npmjs.org/${name}/-/novnc-${version}.tgz\nhttps://github.com/novnc/noVNC/tree/v${version}\n\n${read('LICENSE.txt')}`],
    ['Mozilla Public License 2.0', read('docs/LICENSE.MPL-2.0')],
    ['DES (core/crypto/des.js in noVNC)', des],
    ['pako (vendor/pako in noVNC)', read('vendor/pako/LICENSE')],
  ];
  return [
    'THIRD-PARTY SOFTWARE NOTICES AND INFORMATION',
    'This bundle (dist/public/main.js) incorporates the following third-party software:',
    ...sections.map(([title, body]) => `${RULE}\n${title}\n${'-'.repeat(72)}\n${body}`),
  ].join('\n\n') + '\n';
}
