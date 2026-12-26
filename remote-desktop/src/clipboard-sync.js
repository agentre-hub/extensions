// 剪贴板：还原远端送来的文字，以及自动同步。

/** 旧的剪贴板消息按规定是 Latin-1，但 x11vnc 等会直接放 UTF-8 字节；能按 UTF-8 解开就用它。 */
export function decodeRemoteText(text) {
  if (!/[\u0080-\u00ff]/.test(text) || /[^\u0000-\u00ff]/.test(text)) return text;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(text, (c) => c.charCodeAt(0)));
  } catch {
    return text;
  }
}

/**
 * 自动同步，默认关闭：开启前不读也不写本机剪贴板。
 * @param {{ clipboard?: Clipboard, send: (text: string) => boolean, onBlocked: () => void }} opts
 *   send 把文字交给远端剪贴板，此刻发不出去（断线、只看）时返回 false；onBlocked 在浏览器中途不让读写、同步已自动关闭时调用。
 */
export function createClipboardSync({ clipboard, send, onBlocked }) {
  let enabled = false;
  /** 两边已经一致的内容，免得来回倒。 */
  let shared = null;
  /** 最近一次还算数的开启；关掉就作废。 */
  let enabling = null;

  const adopt = (text) => {
    if (text === '' || text === shared) return;
    // 没发出去的不算一致，下次回到画面时再发。
    if (send(text)) shared = text;
  };
  const guarded = async (work) => {
    try {
      await work();
    } catch {
      if (!enabled) return;
      enabled = false;
      onBlocked();
    }
  };

  return {
    get enabled() { return enabled; },

    /**
     * 要在用户点击里调用，浏览器才会询问权限。浏览器不让时返回 false；等授权的时候又被关掉的
     * 不算不让。
     */
    async enable() {
      if (!clipboard?.readText || !clipboard.writeText) return false;
      const mine = {};
      enabling = mine;
      let text;
      try {
        text = await clipboard.readText();
      } catch {
        return enabling !== mine;
      }
      if (enabling !== mine) return true;
      enabled = true;
      adopt(text);
      return true;
    },

    disable() {
      enabled = false;
      enabling = null;
      shared = null;
    },

    /** 键盘进入画面：本机剪贴板可能在别处变过。 */
    async pictureFocused() {
      if (!enabled) return;
      await guarded(async () => {
        const text = await clipboard.readText();
        if (enabled) adopt(text);
      });
    },

    async remoteCopied(text) {
      if (!enabled) return;
      shared = text;
      await guarded(() => clipboard.writeText(text));
    },
  };
}
