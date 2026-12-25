// 界面插件页面与宿主之间的 JSON-RPC 2.0 协议客户端（版本 1）。
// 零外部依赖。

export const SURFACE_PROTOCOL_VERSION = 1;

export class SurfaceProtocolError extends Error {
  /**
   * @param {string} reason
   * @param {string} [message]
   */
  constructor(reason, message = reason) {
    super(message);
    this.name = 'SurfaceProtocolError';
    this.reason = reason;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 创建与宿主隔离框往来的客户端。
 * @param {{ targetWindow?: Pick<Window, 'postMessage'> | null, listenWindow?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null }} [options]
 */
export function createSurfaceClient(options = {}) {
  const targetWindow =
    options.targetWindow !== undefined
      ? options.targetWindow
      : typeof window !== 'undefined'
        ? window.parent
        : null;
  const listenWindow =
    options.listenWindow !== undefined
      ? options.listenWindow
      : typeof window !== 'undefined'
        ? window
        : null;

  let nextId = 1;
  let disposed = false;
  let currentState = null;
  let lastHeight = 0;
  let lastWidth = 0;
  /** @type {Map<string, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  const pending = new Map();
  /** @type {Set<(state: any, patch: any) => void>} */
  const stateListeners = new Set();

  function post(message) {
    if (disposed || !targetWindow) return;
    targetWindow.postMessage(message, '*');
  }

  function request(method, params = {}) {
    if (disposed) {
      return Promise.reject(new SurfaceProtocolError('disposed', 'Surface client disposed'));
    }
    const id = `surface-${nextId++}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      post({ jsonrpc: '2.0', id, method, params });
    });
  }

  let handshake = null;

  function notify(method, params = {}) {
    post({ jsonrpc: '2.0', method, params });
  }

  function handleMessage(event) {
    if (targetWindow && event.source !== targetWindow) return;
    const data = event.data;
    if (!isRecord(data) || data.jsonrpc !== '2.0') return;

    if (typeof data.method === 'string') {
      if (data.method === 'surface/state' && isRecord(data.params)) {
        const patch = data.params;
        currentState = currentState ? { ...currentState, ...patch } : { ...patch };
        for (const listener of [...stateListeners]) {
          listener(currentState, patch);
        }
      }
      return;
    }

    if (typeof data.id === 'string' || typeof data.id === 'number') {
      const entry = pending.get(String(data.id));
      if (!entry) return;
      pending.delete(String(data.id));
      if (isRecord(data.error)) {
        const reason =
          isRecord(data.error.data) && typeof data.error.data.reason === 'string'
            ? data.error.data.reason
            : 'request_failed';
        const message = typeof data.error.message === 'string' ? data.error.message : reason;
        entry.reject(new SurfaceProtocolError(reason, message));
      } else {
        entry.resolve(data.result);
      }
    }
  }

  listenWindow?.addEventListener('message', handleMessage);

  return {
    // 只握手一次；之后再调用得到同一份结果，其中的状态是此刻最新的。
    async ready() {
      handshake ??= request('surface/ready', {
        protocolVersion: SURFACE_PROTOCOL_VERSION,
      }).then((result) => {
        if (isRecord(result) && isRecord(result.state)) {
          currentState = result.state;
        }
        return result;
      });
      const result = await handshake;
      return isRecord(result) ? { ...result, state: currentState } : result;
    },

    getState() {
      return currentState;
    },

    onState(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },

    async send(payload) {
      await request('surface/send', {
        text: payload.text,
        values: payload.values,
      });
    },

    async saveDraft(values) {
      await request('surface/draft', { values });
    },

    async openLink(url) {
      await request('ui/open-link', { url });
    },

    async requestDisplayMode(mode) {
      return await request('ui/request-display-mode', { mode });
    },

    async loadAsset(assetPath) {
      return await request('surface/asset', { path: assetPath });
    },

    reportUnrecognized() {
      notify('surface/unrecognized', {});
    },

    reportSize(height, width) {
      if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return;
      const nextHeight = Math.ceil(height);
      const nextWidth =
        typeof width === 'number' && Number.isFinite(width) && width > 0 ? Math.ceil(width) : 0;
      if (nextHeight === lastHeight && nextWidth === lastWidth) return;
      lastHeight = nextHeight;
      lastWidth = nextWidth;
      notify(
        'ui/notifications/size-changed',
        nextWidth > 0 ? { height: nextHeight, width: nextWidth } : { height: nextHeight },
      );
    },

    reportError(message, phase = 'runtime') {
      notify('agentre/error', { message: String(message || 'Script error'), phase });
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      listenWindow?.removeEventListener('message', handleMessage);
      stateListeners.clear();
      const err = new SurfaceProtocolError('disposed', 'Surface client disposed');
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
    },
  };
}

/**
 * 监听内容容器高度变化并去重上报，避免与宿主 iframe 高度互相触发循环。
 * @param {HTMLElement} element
 * @param {{ reportSize: (height: number, width?: number) => void }} client
 * @param {{
 *   ResizeObserverImpl?: typeof ResizeObserver,
 *   schedule?: (fn: () => void) => number | void,
 *   cancelSchedule?: (id: any) => void,
 *   isPaused?: () => boolean,
 * }} [options]
 */
export function observeContentHeight(element, client, options = {}) {
  const ResizeObserverImpl =
    options.ResizeObserverImpl !== undefined
      ? options.ResizeObserverImpl
      : typeof ResizeObserver !== 'undefined'
        ? ResizeObserver
        : null;
  const schedule =
    options.schedule ||
    (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0));
  const cancelSchedule =
    options.cancelSchedule ||
    (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout);
  const isPaused = options.isPaused || (() => false);

  let lastReported = 0;
  let scheduled = false;
  let scheduledId = null;
  let disconnected = false;

  function measureNow() {
    scheduled = false;
    scheduledId = null;
    if (disconnected || isPaused()) return;
    const rectHeight =
      typeof element.getBoundingClientRect === 'function'
        ? element.getBoundingClientRect().height
        : 0;
    const height = Math.ceil(Math.max(element.scrollHeight || 0, element.offsetHeight || 0, rectHeight || 0));
    if (height <= 0 || height === lastReported) return;
    lastReported = height;
    client.reportSize(height);
  }

  function requestMeasure() {
    if (disconnected || isPaused() || scheduled) return;
    scheduled = true;
    const handle = schedule(measureNow);
    if (scheduled) scheduledId = handle ?? null;
  }

  let observer = null;
  if (ResizeObserverImpl) {
    observer = new ResizeObserverImpl(() => {
      requestMeasure();
    });
    observer.observe(element);
  }

  measureNow();

  return {
    measure: requestMeasure,
    reset() {
      lastReported = 0;
      measureNow();
    },
    disconnect() {
      disconnected = true;
      scheduled = false;
      if (scheduledId !== null) {
        cancelSchedule(scheduledId);
        scheduledId = null;
      }
      observer?.disconnect();
      observer = null;
    },
  };
}
