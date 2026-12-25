// 与 Agentre 往来的消息（agentre-app 技能「放在对话右侧时与 Agentre 往来」）。
// 单独在浏览器里打开时没有宿主，什么都收不到。

/**
 * 立即开始听；subscribe 之前到的消息留着最新的一份，订阅时补上。
 * @param {Window} win
 */
export function connectHost(win) {
  const embedded = win.parent !== win;
  const latest = {};
  let handlers = {};
  const deliver = (name, value) => {
    latest[name] = value;
    handlers[name]?.(value);
  };
  win.addEventListener('message', ({ source, data }) => {
    if (!embedded || source !== win.parent || data?.jsonrpc !== '2.0') return;
    const { method, params } = data;
    if (method === 'ui/notifications/host-context-changed') {
      deliver('onContext', { theme: params.theme, locale: params.locale, css: params.agentreCss });
    } else if (method === 'panel/visibility' && typeof params?.visible === 'boolean') {
      deliver('onVisible', params.visible);
    }
  });
  return {
    embedded,
    /** @param {{ onContext: (context: { theme: string, locale: string, css: string }) => void, onVisible: (visible: boolean) => void }} next */
    subscribe(next) {
      handlers = next;
      for (const [name, value] of Object.entries(latest)) handlers[name](value);
    },
    /** 把键盘还给对话的输入框。 */
    releaseFocus() {
      if (embedded) win.parent.postMessage({ jsonrpc: '2.0', method: 'panel/release-focus' }, '*');
    },
  };
}
