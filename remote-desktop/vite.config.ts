// 网页打包到 dist/public，服务端打成单个 dist/server.mjs。两份产物都提交：安装后直接用 node 运行，不构建。

import fs from 'node:fs';
import path from 'node:path';

import { defineConfig } from 'vite';

import { renderLicenses } from './scripts/licenses.ts';

const at = (rel: string) => path.join(import.meta.dirname, rel);

export default defineConfig({
  root: at('src/web'),
  base: './',
  publicDir: false,
  builder: {
    async buildApp({ environments, build }) {
      await build(environments.client);
      await build(environments.server);
      fs.writeFileSync(at('THIRD_PARTY_LICENSES.txt'), renderLicenses(at('node_modules/@novnc/novnc')));
    },
  },
  environments: {
    client: {
      build: {
        outDir: at('dist/public'),
        emptyOutDir: true,
        target: ['es2022', 'chrome110', 'safari16'],
        // 页面的 CSP 不许内联脚本。
        modulePreload: false,
        assetsInlineLimit: 0,
        rolldownOptions: {
          output: { entryFileNames: 'main.js', assetFileNames: '[name][extname]', codeSplitting: false },
        },
      },
    },
    server: {
      consumer: 'server',
      build: {
        outDir: at('dist'),
        emptyOutDir: false,
        target: 'node20',
        minify: false,
        rolldownOptions: { input: at('src/server/main.ts'), output: { entryFileNames: 'server.mjs' } },
      },
    },
  },
});
