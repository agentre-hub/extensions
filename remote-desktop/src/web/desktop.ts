// 一块远程画面：连接、断线重连、留住最后一帧。不管工具条与文案。

import type RFB from '@novnc/novnc';

import { GatedChannel } from './channel.ts';
import { pressCombo, typeText, type Key, type SendKey } from './keys.ts';
import { Backoff, describeLoss, type Loss } from './loss.ts';

const CONNECT_TIMEOUT_MS = 15_000;
// 逐字输入太快时，VNC 服务器来不及为不在键盘上的字符换键位。
const TYPE_INTERVAL_MS = 12;

export interface DesktopState {
  /** 画面正在更新、可以操作。 */
  live: boolean;
  /** 屏幕上有画面，可能是断线前的最后一帧。 */
  hasPicture: boolean;
  /** 最近一次断开的原因，连上后清空。 */
  loss: Loss | null;
  viewOnly: boolean;
  /** 键盘在画面里。 */
  controlling: boolean;
}

interface DesktopOptions {
  RFB: typeof RFB;
  stage: HTMLElement;
  socketUrl: string;
  onChange: (state: DesktopState) => void;
  onClipboard: (text: string) => void;
  /** 每次重连都是新的画布。 */
  onCanvas: (canvas: HTMLCanvasElement) => void;
}

interface Connection { rfb: RFB; channel: GatedChannel; canvas: HTMLCanvasElement }
interface Still { canvas: HTMLCanvasElement; layer: HTMLElement; scroller: { left: number; top: number } }

export type Desktop = ReturnType<typeof createDesktop>;

export function createDesktop({ RFB, stage, socketUrl, onChange, onClipboard, onCanvas }: DesktopOptions) {
  const backoff = new Backoff();
  /** 正在进行的连接。 */
  let current: Connection | null = null;
  /** 断线前的最后一帧，仍是原来那块画布。 */
  let still: Still | null = null;
  let retryTimer: number | undefined;
  let visible = true;
  /** 看不见时到了该连的时候，等看得见再连。 */
  let due = false;
  let fit = true;
  let live = false;
  let loss: Loss | null = null;
  let viewOnly = false;
  let refocus = false;
  let touch = false;

  const isControlling = () => live && !viewOnly && document.hasFocus() && document.activeElement === current?.canvas;
  const notify = () => onChange({ live, hasPicture: live || still !== null, loss, viewOnly, controlling: isControlling() });

  /** noVNC 只在窗口失去焦点时松开按住的键，焦点移到工具条时要替它触发。 */
  const releaseKeys = () => window.dispatchEvent(new Event('blur'));

  function connect() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    due = !visible;
    if (due || current) return;

    const socket = new WebSocket(socketUrl);
    const channel = new GatedChannel(socket);
    const layer = document.createElement('div');
    layer.className = 'layer';
    layer.dataset.waiting = '';
    stage.append(layer);

    const timeout = window.setTimeout(() => socket.close(), CONNECT_TIMEOUT_MS);
    // 赶在 noVNC 清掉画布之前收尾，否则最后一帧会闪没。
    socket.addEventListener('close', (event) => end(describeLoss(event)));

    // noVNC 只用到 GatedChannel 实现了的那些成员。
    const rfb = new RFB(layer, channel as unknown as WebSocket, { shared: true });
    rfb.background = 'transparent';
    rfb.showDotCursor = true;
    rfb.scaleViewport = fit;
    rfb.viewOnly = viewOnly;
    rfb.focusOnClick = !touch;
    const canvas = layer.querySelector('canvas')!;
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

    current = { rfb, channel, canvas };

    function reveal() {
      delete layer.dataset.waiting;
      const { scroller } = still ?? {};
      if (scroller) canvas.parentElement!.scrollTo(scroller);
      still?.layer.remove();
      still = null;
      live = true;
      loss = null;
      if (refocus && document.activeElement === document.body) canvas.focus({ preventScroll: true });
      refocus = false;
      notify();
    }

    function end(reason: Loss) {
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
      if (reason.retry) retryTimer = window.setTimeout(connect, backoff.next());
      notify();
    }
  }

  function keepPicture(canvas: HTMLCanvasElement, layer: HTMLElement): Still {
    const { scrollLeft: left, scrollTop: top } = canvas.parentElement!;
    const kept = document.createElement('div');
    kept.className = 'layer kept';
    canvas.removeAttribute('style');
    canvas.tabIndex = -1;
    kept.append(canvas);
    layer.before(kept);
    kept.scrollTo(left, top);
    return { canvas, layer: kept, scroller: { left, top } };
  }

  const typingPause = () => new Promise<void>((resolve) => { setTimeout(resolve, TYPE_INTERVAL_MS); });
  const sendKey: SendKey = (keysym, code, down) => current?.rfb.sendKey(keysym, code, down);
  /** 按下并松开；这个字没有对应的实体键。 */
  const strike = (keysym: number) => current?.rfb.sendKey(keysym, null);

  window.addEventListener('focus', notify);
  window.addEventListener('blur', () => queueMicrotask(notify));
  window.addEventListener('online', () => {
    if (retryTimer !== undefined) connect();
  });

  return {
    connect,

    /** 用户要求立即重连。 */
    retry() {
      backoff.reset();
      connect();
    },

    /** 看不见时停止要画面，也不重连；看得见立即要一整帧。 */
    setVisible(next: boolean) {
      visible = next;
      if (visible) current?.channel.resume();
      else current?.channel.pause();
      if (visible && due) connect();
    },

    /** true = 缩放到适应窗口；false = 原始大小，可滚动。 */
    setFit(next: boolean) {
      fit = next;
      stage.toggleAttribute('data-actual-size', !fit);
      if (current) current.rfb.scaleViewport = fit;
    },

    setViewOnly(next: boolean) {
      // 切换之后 noVNC 不再发按键，要先松开。
      if (next) releaseKeys();
      viewOnly = next;
      if (current) current.rfb.viewOnly = next;
      notify();
    },

    /** 触屏操作：点画面不再把焦点移过来，免得收起软键盘。 */
    setTouch(next: boolean) {
      touch = next;
      if (current) current.rfb.focusOnClick = !touch;
    },

    /** 画面所在的层改了大小：立即重算，不等 noVNC 下一帧自己发现。 */
    rescale() {
      if (current) current.rfb.scaleViewport = fit;
    },

    /** 正在更新的画布；没连上时是 undefined。 */
    get canvas() { return current?.canvas; },

    /** 屏幕上看得见的那块画布，可能是断线前的最后一帧。 */
    get shownCanvas() { return still?.canvas ?? current?.canvas; },

    sendKey,

    /** 逐字输入的间隔。 */
    typingPause,

    focus: () => current?.canvas.focus({ preventScroll: true }),
    blur: () => current?.canvas.blur(),
    sendCombo: (keys: Key[]) => pressCombo(sendKey, keys),

    /** 返回是否全部发完。 */
    typeText: (text: string) => typeText(text, {
      sendKey: strike,
      pause: typingPause,
      isActive: () => live && !viewOnly,
    }),

    /** 放进远端剪贴板；对方只支持拉丁字母而文字超出时不发，返回 false。 */
    sendClipboard(text: string): boolean {
      if (!live || !current) return false;
      const { channel, rfb } = current;
      return channel.sendsText(text, () => rfb.clipboardPasteFrom(text));
    },
  };
}

/** 画布下一次被画上内容后调用一次 done。 */
function afterNextPaint(canvas: HTMLCanvasElement, done: () => void) {
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage = (...args: unknown[]) => {
    // 去掉盖在实例上的这一个，露出原来的。
    Reflect.deleteProperty(ctx, 'drawImage');
    Reflect.apply(ctx.drawImage, ctx, args);
    done();
  };
}
