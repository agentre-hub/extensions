// 用 Vite 把一个扩展的服务端打成单个可直接用 node 运行的文件，把界面打成单个网页。

import path from 'node:path';

import { build } from 'vite';
import type { InlineConfig, Plugin } from 'vite';

import { MAX_UI_ENTRY_BYTES } from './ui-spec.ts';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..');

export interface Bundle {
  code: string;
  css: string;
  /** 参与打包的全部模块，含最终被摇掉的。 */
  moduleIds: string[];
}

/** 打包成单个脚本与单份样式，只返回内容，不写文件。 */
async function bundle(entry: string, config: InlineConfig): Promise<Bundle> {
  // Vite 会按它决定是否产出调试用的代码，环境里的取值不能影响产物。
  process.env.NODE_ENV = 'production';
  const moduleIds: string[] = [];
  const collectModules: Plugin = {
    name: 'collect-modules',
    generateBundle() {
      moduleIds.push(...this.getModuleIds());
    },
  };
  const result = await build({
    ...config,
    configFile: false,
    envDir: false,
    // 产物里的模块路径注释相对于它，固定成仓库根目录才能在任何目录下构建出同样的字节。
    root: REPO_ROOT,
    publicDir: false,
    logLevel: 'warn',
    plugins: [...(config.plugins ?? []), collectModules],
    build: {
      ...config.build,
      write: false,
      rolldownOptions: { ...config.build?.rolldownOptions, input: entry },
    },
  });
  const files = [result].flat().flatMap((one) => ('output' in one ? one.output : []));
  const chunks = files.filter((file) => file.type === 'chunk');
  const assets = files.filter((file) => file.type === 'asset');
  if (chunks.length !== 1 || assets.some((file) => !file.fileName.endsWith('.css'))) {
    throw new Error(`${entry}: 应当只产出一个脚本和样式，实际为 ${files.map((f) => f.fileName).join('、')}`);
  }
  return {
    code: chunks[0].code,
    css: assets.map((file) => String(file.source)).join('\n'),
    moduleIds,
  };
}

/** 打包服务端入口。依赖全部打进去，安装后不需要 node_modules。 */
export function bundleServer(entry: string): Promise<Bundle> {
  return bundle(entry, {
    ssr: { noExternal: true, external: ['pg-native'] },
    build: {
      ssr: true,
      target: 'node20',
      minify: false,
      rolldownOptions: { output: { format: 'es', codeSplitting: false } },
    },
  });
}

function escapeInlineTag(source: string, tagName: string): string {
  return source.replace(new RegExp(`</${tagName}`, 'gi'), `<\\/${tagName}`);
}

export interface Page {
  html: string;
  moduleIds: string[];
}

/** 把入口打包成脚本与样式全部内联的单个网页。 */
export async function bundlePage(entry: string, title: string, plugins: Plugin[]): Promise<Page> {
  const result = await bundle(entry, {
    plugins,
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      target: ['es2022', 'chrome110', 'safari16'],
      // 库模式不注入动态导入的预加载代码：只有一个脚本，用不上。
      lib: { entry, formats: ['iife'], name: 'page' },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });
  const css = escapeInlineTag(result.css.trim(), 'style');
  const js = escapeInlineTag(result.code.trim(), 'script');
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
    throw new Error(`${title}: 网页体积超出 1 MiB 上限：${byteSize} 字节`);
  }
  return { html, moduleIds: result.moduleIds };
}
