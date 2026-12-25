// 一块远程画面：连接、断线重连、留住最后一帧。不管工具条与文案。

import { GatedChannel } from './channel.js';
import { pressCombo, typeText } from './keys.js';
import { Backoff, describeLoss } from './loss.js';

const CONNECT_TIMEOUT_MS = 15_000;
// 逐字输入太快时，VNC 服务器来不及为不在键盘上的字符换键位。
const TYPE_INTERVAL_MS = 12;

/**
 * @typedef {{
 *   live: boolean,        画面正在更新、可以操作
 *   hasPicture: boolean,  屏幕上有画面，可能是断线前的最后一帧
 *   loss: null | { error: string, methods: string[], retry: boolean },  最近一次断开的原因，连上后清空
 *   viewOnly: boolean,
 *   controlling: boolean, 键盘在画面里
 * }} DesktopState
 */

/**
 * @param {{
 *   RFB: any,
 *   stage: HTMLElement,
 *   socketUrl: string,
 *   onChange: (state: DesktopState) => void,
 *   onClipboard: (text: string) => void,
 *   onCanvas: (canvas: HTMLCanvasElement) => void,  每次重连都是新的画布
 * }} opts
 */
export function createDesktop({ RFB, stage, socketUrl, onChange, onClipboard, onCanvas }) {
  const backoff = new Backoff();
  /** 正在进行的连接：{ rfb, channel, canvas, layer, close }。 */
  let current = null;
  /** 断线前的最后一帧，仍是原来那块画布。 */
  let still = null;
  let retryTimer = null;
  let visible = true;
  /** 看不见时到了该连的时候，等看得见再连。 */
  let due = false;
  let fit = true;
  let live = false;
  let loss = null;
  let viewOnly = false;
  let refocus = false;

  const isControlling = () => live && !viewOnly && document.hasFocus() && document.activeElement === current.canvas;
  const notify = () => onChange({ live, hasPicture: live || still !== null, loss, viewOnly, controlling: isControlling() });

  /** noVNC 只在窗口失去焦点时松开按住的键，焦点移到工具条时要替它触发。 */
  const releaseKeys = () => window.dispatchEvent(new Event('blur'));

  function connect() {
    clearTimeout(retryTimer);
    retryTimer = null;
    due = !visible;
    if (due || current) return;

    const socket = new WebSocket(socketUrl);
    const channel = new GatedChannel(socket);
    const layer = document.createElement('div');
    layer.className = 'layer';
    layer.dataset.waiting = '';
    stage.append(layer);

    const timeout = setTimeout(() => socket.close(), CONNECT_TIMEOUT_MS);
    // 赶在 noVNC 清掉画布之前收尾，否则最后一帧会闪没。
    socket.addEventListener('close', (event) => end(describeLoss(event)));

    const rfb = new RFB(layer, channel, { shared: true });
    rfb.background = 'transparent';
    rfb.showDotCursor = true;
    rfb.scaleViewport = fit;
    rfb.viewOnly = viewOnly;
    const canvas = layer.querySelector('canvas');
    canvas.tabIndex = 0;
    canvas.addEventListener('focus', notify);
    canvas.addEventListener('blur', () => {
      releaseKeys();
      notify();
    });
    onCanvas(canvas);

    rfb.addEventListener('connect', () => {
      clearTimeout(timeout);
      backoff.connected();
      afterNextPaint(canvas, reveal);
    });
    rfb.addEventListener('clipboard', ({ detail }) => onClipboard(detail.text));
    // 画面数据解不开时 noVNC 自己断开，不经过 socket 的 close。
    rfb.addEventListener('disconnect', () => end(describeLoss({})));

    current = { rfb, channel, canvas, layer };

    function reveal() {
      delete layer.dataset.waiting;
      const { scroller } = still ?? {};
      if (scroller) canvas.parentElement.scrollTo(scroller);
      still?.layer.remove();
      still = null;
      live = true;
      loss = null;
      if (refocus && document.activeElement === document.body) canvas.focus({ preventScroll: true });
      refocus = false;
      notify();
    }

    function end(reason) {
      if (current?.canvas !== canvas) return;
      clearTimeout(timeout);
      if (live) {
        refocus = document.activeElement === canvas;
        still = keepPicture(canvas, layer);
      }
      layer.remove();
      current = null;
      live = false;
      loss = reason;
      if (reason.retry) retryTimer = setTimeout(connect, backoff.next());
      notify();
    }
  }

  function keepPicture(canvas, layer) {
    const { scrollLeft: left, scrollTop: top } = canvas.parentElement;
    const kept = document.createElement('div');
    kept.className = 'layer kept';
    canvas.removeAttribute('style');
    canvas.tabIndex = -1;
    kept.append(canvas);
    layer.before(kept);
    kept.scrollTo(left, top);
    return { layer: kept, scroller: { left, top } };
  }

  const sendKey = (keysym, code, down) => current?.rfb.sendKey(keysym, code, down);

  window.addEventListener('focus', notify);
  window.addEventListener('blur', () => queueMicrotask(notify));
  window.addEventListener('online', () => {
    if (retryTimer !== null) connect();
  });

  return {
    connect,

    /** 用户要求立即重连。 */
    retry() {
      backoff.reset();
      connect();
    },

    /** 看不见时停止要画面，也不重连；看得见立即要一整帧。 */
    setVisible(next) {
      visible = next;
      if (visible) current?.channel.resume();
      else current?.channel.pause();
      if (visible && due) connect();
    },

    /** true = 缩放到适应窗口；false = 原始大小，可滚动。 */
    setFit(next) {
      fit = next;
      stage.toggleAttribute('data-actual-size', !fit);
      if (current) current.rfb.scaleViewport = fit;
    },

    setViewOnly(next) {
      // 切换之后 noVNC 不再发按键，要先松开。
      if (next) releaseKeys();
      viewOnly = next;
      if (current) current.rfb.viewOnly = next;
      notify();
    },

    focus: () => current?.canvas.focus({ preventScroll: true }),
    blur: () => current?.canvas.blur(),
    sendCombo: (keys) => pressCombo(sendKey, keys),

    /** 返回是否全部发完。 */
    typeText: (text) => typeText(text, {
      sendKey: (keysym) => sendKey(keysym),
      pause: () => new Promise((resolve) => { setTimeout(resolve, TYPE_INTERVAL_MS); }),
      isActive: () => live && !viewOnly,
    }),

    /** 放进远端剪贴板；对方只支持拉丁字母而文字超出时不发，返回 false。 */
    sendClipboard(text) {
      if (!live) return false;
      return current.channel.sendsText(text, () => current.rfb.clipboardPasteFrom(text));
    },
  };
}

/** 画布下一次被画上内容后调用一次 done。 */
function afterNextPaint(canvas, done) {
  const ctx = canvas.getContext('2d');
  ctx.drawImage = (...args) => {
    delete ctx.drawImage;
    ctx.drawImage(...args);
    done();
  };
}
