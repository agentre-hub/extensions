// 界面插件页面共用的宿主环境适配：主题与语言、减少动效、按需加载的 Mermaid 运行时。
// 流程图插件也直接引用本文件，因此这里不能引入 react 等依赖，否则会按本目录解析出第二份。

import type { SurfaceClient, SurfaceState } from './surface-client.mjs';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function reducedMotionQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  return window.matchMedia(REDUCED_MOTION_QUERY);
}

/** 与 `subscribeReducedMotion` 一起交给 `useSyncExternalStore`。 */
export function prefersReducedMotion(): boolean {
  return reducedMotionQuery()?.matches ?? false;
}

export function subscribeReducedMotion(onChange: () => void): () => void {
  const query = reducedMotionQuery();
  query?.addEventListener?.('change', onChange);
  return () => query?.removeEventListener?.('change', onChange);
}

/** 把宿主下发的明暗、主题令牌与语言写到文档根元素。 */
export function applyHostTheme(theme: SurfaceState['theme'], locale: string): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const scheme = theme.colorScheme === 'dark' ? 'dark' : 'light';
  root.classList.toggle('dark', scheme === 'dark');
  root.dataset.theme = scheme;
  root.style.colorScheme = scheme;
  if (locale) root.lang = locale;
  if (theme.tokens && typeof theme.tokens === 'object') {
    for (const [key, val] of Object.entries(theme.tokens)) {
      if (typeof val !== 'string' || !val.trim()) continue;
      const prop = key.startsWith('--') ? key : `--${key}`;
      root.style.setProperty(prop, val);
    }
  }
}

export function isChineseLocale(locale: string | undefined): boolean {
  return Boolean(locale && locale.toLowerCase().startsWith('zh'));
}

/**
 * 经宿主协议按需请求 Mermaid 运行时附带文件，内容里真有流程图时才触发。
 * 成功结果在当前页面生命周期内复用，失败后清掉缓存以便重试。
 */
export function createMermaidAssetLoader(
  client: Pick<SurfaceClient, 'loadAsset'>,
  assetPath: string,
): () => Promise<string> {
  let cached: Promise<string> | null = null;
  return () => {
    if (!cached) {
      const pending = client.loadAsset(assetPath).then(({ data }) => {
        const code = new TextDecoder('utf-8').decode(data);
        if (!code.trim()) {
          throw new Error('Mermaid asset is empty');
        }
        return code;
      });
      cached = pending;
      void pending.catch(() => {
        if (cached === pending) cached = null;
      });
    }
    return cached;
  };
}
