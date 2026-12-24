// 使用 esbuild 将「流程图」界面插件打包为可逐字节复现的单文件 ui/index.html（≤ 1 MiB），
// 把 Mermaid 运行时另存为 ui/mermaid.js 附带文件，并生成捆绑依赖的 THIRD_PARTY_LICENSES.txt。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

import {
  buildSingleFilePage,
  isMainModule,
  readBundledMermaid,
  renderThirdPartyLicenses,
  writeOutput,
} from '../../scripts/ui-build.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DIAGRAM_DIR = path.resolve(__dirname, '..');
export const DEFAULT_OUT_FILE = path.join(DIAGRAM_DIR, 'ui/index.html');
export const DEFAULT_ASSET_FILE = path.join(DIAGRAM_DIR, 'ui/mermaid.js');
export const DEFAULT_LICENSE_FILE = path.join(DIAGRAM_DIR, 'THIRD_PARTY_LICENSES.txt');

export async function buildDiagramUI({
  outFile = DEFAULT_OUT_FILE,
  assetFile = DEFAULT_ASSET_FILE,
  licenseFile = DEFAULT_LICENSE_FILE,
} = {}) {
  const page = await buildSingleFilePage({ esbuild, pluginDir: DIAGRAM_DIR, title: '流程图' });
  const mermaid = await readBundledMermaid(DIAGRAM_DIR);

  writeOutput(outFile, page.html);
  writeOutput(assetFile, mermaid.code);
  writeOutput(
    licenseFile,
    renderThirdPartyLicenses({
      pluginDir: DIAGRAM_DIR,
      metafile: page.metafile,
      intro: [
        'This bundle (ui/index.html) incorporates the following third-party packages,',
        'and ui/mermaid.js contains the Mermaid runtime:',
      ],
      mermaid,
    }),
  );

  return {
    byteSize: page.byteSize,
    jsBytes: page.jsBytes,
    cssBytes: page.cssBytes,
    assetBytes: mermaid.bytes,
    metafile: page.metafile,
  };
}

if (isMainModule(import.meta.url)) {
  const info = await buildDiagramUI();
  process.stdout.write(
    `已构建 ui/index.html：${info.byteSize} 字节（JS ${info.jsBytes} B，CSS ${info.cssBytes} B），ui/mermaid.js：${info.assetBytes} 字节\n`,
  );
}
