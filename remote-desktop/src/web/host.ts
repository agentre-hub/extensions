// 与 Agentre 往来的消息（agentre-app 技能「放在对话右侧时与 Agentre 往来」）。
// 单独在浏览器里打开时没有宿主，什么都收不到。

export interface HostContext { theme: string; locale: string; css: string }

interface Handlers {
  onContext(context: HostContext): void;
  onVisible(visible: boolean): void;
}

type HostWindow = Pick<Window, 'parent' | 'addEventListener'>;

/** 立即开始听；subscribe 之前到的消息留着最新的一份，订阅时补上。 */
export function connectHost(win: HostWindow) {
  const embedded = win.parent !== win;
  let context: HostContext | undefined;
  let visible: boolean | undefined;
  let handlers: Handlers | undefined;
  win.addEventListener('message', ({ source, data }) => {
    if (!embedded || source !== win.parent || data?.jsonrpc !== '2.0') return;
    const { method, params } = data;
    if (method === 'ui/notifications/host-context-changed') {
      context = { theme: params.theme, locale: params.locale, css: params.agentreCss };
      handlers?.onContext(context);
    } else if (method === 'panel/visibility' && typeof params?.visible === 'boolean') {
      visible = params.visible as boolean;
      handlers?.onVisible(visible);
    }
  });
  return {
    embedded,
    subscribe(next: Handlers) {
      handlers = next;
      if (context) next.onContext(context);
      if (visible !== undefined) next.onVisible(visible);
    },
    /** 把键盘还给对话的输入框。 */
    releaseFocus() {
      if (embedded) win.parent.postMessage({ jsonrpc: '2.0', method: 'panel/release-focus' }, '*');
    },
  };
}
