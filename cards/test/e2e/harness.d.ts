// 测试页从 agentre 检出里取组件（路径由 scripts/ui-e2e/vite.config.ts 指过去），这里只声明用到的部分。

declare module '*?raw' {
  const text: string;
  export default text;
}

declare module '*?url' {
  const url: string;
  export default url;
}

declare module 'i18next' {
  export interface I18n {
    use(module: object): I18n;
    init(options: object): Promise<unknown>;
    changeLanguage(locale: string): Promise<unknown>;
  }
  export function createInstance(): I18n;
}

declare module 'react-i18next' {
  import type { ComponentType, ReactNode } from 'react';
  import type { I18n } from 'i18next';

  export const initReactI18next: object;
  export const I18nextProvider: ComponentType<{ i18n: I18n; children: ReactNode }>;
}

declare module '@agentre-hub/agentre-ui/i18n' {
  export const AGENTRE_UI_NAMESPACE: string;
  export const agentreUiResources: { en: object; 'zh-CN': object };
}

declare module '@agentre-surface-frame' {
  import type { ComponentType } from 'react';

  type Values = Record<string, unknown>;

  export const SurfaceFrame: ComponentType<{
    html: string;
    title: string;
    actions: readonly string[];
    assets?: readonly string[];
    loadAsset?: (path: string) => Promise<ArrayBuffer>;
    claim: { placement: string; name: string };
    content: string;
    complete: boolean;
    canSend: boolean;
    cannotSendReason?: string;
    draft?: Values | null;
    reply?: { values: Values } | null;
    labels: { collapse: string; sent: string; sendFailed: string };
    onReady?: () => void;
    onHeightChange?: (height: number) => void;
    onDraft?: (values: Values | null) => void;
    onSend?: (request: { text: string; values: Values }) => void | Promise<void>;
  }>;
}

interface Window {
  /** diagram-main.tsx 暴露给浏览器测试的控制口 */
  __diagramHarness: {
    presets: Record<string, string>;
    setContent(next: string, nextComplete?: boolean): void;
    setComplete(next: boolean): void;
    setTheme(next: string): void;
    setLocale(next: string): Promise<void>;
  };
  __failedSeen: boolean;
}
