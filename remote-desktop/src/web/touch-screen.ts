// 手指在画面上的操作：触控板与直接点按两种方式，加上本地的放大与平移。
// 发给远端的一律是鼠标事件，交给 noVNC 换算坐标并画出远端的指针。

import type { Desktop } from './desktop.ts';
import { GestureRecognizer, type TouchType } from './gestures.ts';
import { createView } from './view.ts';

const LEFT = 1;
const RIGHT = 2;
// 触控板的加速：慢时精细，快时一划就到。
const SLOW_GAIN = 0.7;
const GAIN_PER_SPEED = 1.2;
const FAST_GAIN = 2.5;
// 直接点按时手指两次落点总有偏差，挨得近就算点在同一处，才能双击。
const DOUBLE_TAP_MS = 500;
const DOUBLE_TAP_PX = 24;

interface TouchScreenOptions {
  screen: HTMLElement;
  desktop: Desktop;
  /** 连着且不是只看。 */
  canOperate: () => boolean;
  onZoom: (zoom: number) => void;
  /** 手指离开画面。 */
  onTouched: () => void;
}

interface Point { x: number; y: number }

const TYPES: Record<string, TouchType> = { touchstart: 'start', touchmove: 'move', touchend: 'end', touchcancel: 'cancel' };

export function createTouchScreen({ screen, desktop, canOperate, onZoom, onTouched }: TouchScreenOptions) {
  let enabled = false;
  let direct = false;
  /** 指针在远端桌面上的位置；还没操作过时为 null。 */
  let pointer: Point | null = null;
  let pressed = false;
  let lastTap = { at: -Infinity, x: 0, y: 0 };

  const view = createView({
    screen,
    getCanvas: () => desktop.shownCanvas,
    rescale: desktop.rescale,
    onChange(zoom) {
      onZoom(zoom);
      // 画面挪了，指针的图案也要跟过去。
      if (canOperate()) fire('mousemove', pressed ? LEFT : 0);
    },
  });

  // ---------- 远端的鼠标 ----------

  const scale = (canvas: HTMLCanvasElement) => canvas.getBoundingClientRect().width / canvas.width;

  function onPage(canvas: HTMLCanvasElement, { x, y }: Point) {
    const { left, top } = canvas.getBoundingClientRect();
    const size = scale(canvas);
    return { clientX: left + (x + 0.5) * size, clientY: top + (y + 0.5) * size };
  }

  function movePointer({ width, height }: HTMLCanvasElement, x: number, y: number) {
    pointer = { x: Math.min(Math.max(x, 0), width - 1), y: Math.min(Math.max(y, 0), height - 1) };
  }

  /** 按着时 noVNC 改从 window 收鼠标事件，松开也要从那里给，它才会解除占用。 */
  function fire(type: string, buttons: number) {
    const { canvas } = desktop;
    if (!canvas || !pointer) return;
    const event = new MouseEvent(type, { ...onPage(canvas, pointer), buttons, bubbles: true, cancelable: true });
    (pressed ? window : canvas).dispatchEvent(event);
  }

  function press(buttons: number) {
    fire('mousemove', 0);
    fire('mousedown', buttons);
    pressed = true;
  }

  function release() {
    if (!pressed) return;
    if (desktop.canvas) fire('mouseup', 0);
    // 已经断线：远端收不到了，但 noVNC 对鼠标的占用还要解除。
    else window.dispatchEvent(new MouseEvent('mouseup'));
    pressed = false;
  }

  function click(buttons: number) {
    press(buttons);
    release();
  }

  /** 页面坐标对应的远端位置；不在画面上返回 null。 */
  function under(canvas: HTMLCanvasElement, x: number, y: number): Point | null {
    const box = canvas.getBoundingClientRect();
    if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) return null;
    const size = scale(canvas);
    return { x: Math.floor((x - box.left) / size), y: Math.floor((y - box.top) / size) };
  }

  /** 触控板：指针留在原处（第一次在正中）；直接点按：移到手指下。返回能不能操作。 */
  function aim(x: number, y: number) {
    const { canvas } = desktop;
    if (!canvas || !canOperate()) return false;
    if (!direct) {
      if (!pointer) movePointer(canvas, canvas.width / 2, canvas.height / 2);
      return true;
    }
    const at = under(canvas, x, y);
    if (at) movePointer(canvas, at.x, at.y);
    return at !== null;
  }

  function nudge(dx: number, dy: number, ms: number) {
    const { canvas } = desktop;
    if (!canvas || !pointer) return;
    const gain = Math.min(FAST_GAIN, SLOW_GAIN + GAIN_PER_SPEED * Math.hypot(dx, dy) / Math.max(1, ms));
    const step = gain / scale(canvas);
    movePointer(canvas, pointer.x + dx * step, pointer.y + dy * step);
    revealPointer();
    fire('mousemove', pressed ? LEFT : 0);
  }

  function revealPointer() {
    const { canvas } = desktop;
    if (!canvas || !pointer) return;
    const { clientX, clientY } = onPage(canvas, pointer);
    view.reveal(clientX, clientY);
  }

  // ---------- 手势 ----------

  const gestures = new GestureRecognizer({
    tap(x, y) {
      const now = performance.now();
      const again = now - lastTap.at < DOUBLE_TAP_MS && Math.hypot(x - lastTap.x, y - lastTap.y) < DOUBLE_TAP_PX;
      if (!again) lastTap = { at: now, x, y };
      if (aim(lastTap.x, lastTap.y)) click(LEFT);
    },
    twoFingerTap(x, y) {
      if (aim(x, y)) click(RIGHT);
    },
    slide(dx, dy, ms) {
      if (direct || !aim(0, 0)) view.pan(dx, dy);
      else nudge(dx, dy, ms);
    },
    holdStart(x, y) {
      if (aim(x, y)) press(LEFT);
    },
    holdMove(dx, dy, x, y, ms) {
      if (!pressed) view.pan(dx, dy);
      else if (!direct) nudge(dx, dy, ms);
      else if (aim(x, y)) fire('mousemove', LEFT);
    },
    holdEnd: release,
    scroll(dx, dy, x, y) {
      if (!canOperate()) {
        view.pan(dx, dy);
        return;
      }
      const { canvas } = desktop;
      if (!aim(x, y) || !canvas || !pointer) return;
      canvas.dispatchEvent(new WheelEvent('wheel', { ...onPage(canvas, pointer), deltaX: -dx, deltaY: -dy, bubbles: true, cancelable: true }));
    },
    pinch: (factor, x, y, dx, dy) => view.pinch(factor, x, y, dx, dy),
  });

  for (const [name, type] of Object.entries(TYPES)) {
    // 在捕获阶段拦下：noVNC 自己的手势会把捏合变成远端的 Ctrl+滚轮。
    screen.addEventListener(name, (raw) => {
      const event = raw as TouchEvent;
      if (!enabled) return;
      event.preventDefault();
      event.stopPropagation();
      const touches = [...event.touches].map((t) => ({ id: t.identifier, x: t.clientX, y: t.clientY }));
      gestures.touches(type, touches, event.timeStamp);
      if (type === 'end' && touches.length === 0) onTouched();
    }, { capture: true, passive: false });
  }

  // 软键盘弹出、转屏、远端换分辨率都会改变大小。
  new ResizeObserver(() => refresh()).observe(screen);
  const pictureSize = new MutationObserver(() => refresh());

  function refresh() {
    if (!enabled) return;
    view.refresh();
    if (!direct && canOperate()) revealPointer();
  }

  return {
    setEnabled(on: boolean) {
      enabled = on;
      desktop.setTouch(on);
      if (on) view.refresh();
      else view.reset();
    },
    /** false = 触控板；true = 直接点按。 */
    setDirect(on: boolean) {
      gestures.cancel();
      direct = on;
    },
    /** 每次重连都是新画布。 */
    watch(canvas: HTMLCanvasElement) {
      pictureSize.disconnect();
      pictureSize.observe(canvas, { attributeFilter: ['width', 'height'] });
    },
    refresh,
    fit: view.reset,
    actualSize: view.actualSize,
    /** 松开拖着的东西，丢掉进行到一半的手势。 */
    cancel: () => gestures.cancel(),
  };
}
