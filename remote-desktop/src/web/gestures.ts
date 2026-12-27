// 把触点变成手势。只认手势，不管它们用来做什么；坐标是页面坐标。

const MOVE_PX = 8;
const HOLD_MS = 450;
const TWO_FINGER_TAP_MS = 400;
// 两指间距先变这么多就是捏合，中点先动这么多就是滚动。
const PINCH_PX = 16;
const SCROLL_PX = 10;

interface Point { x: number; y: number }
export interface Touch extends Point { id: number }
export type TouchType = 'start' | 'move' | 'end' | 'cancel';

interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}
const REAL_TIMERS: Timers = {
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (timer) => window.clearTimeout(timer as number),
};

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

export interface GestureActions {
  tap(x: number, y: number): void;
  twoFingerTap(x: number, y: number): void;
  /** 一根手指滑动。 */
  slide(dx: number, dy: number, ms: number): void;
  /** 长按，之后移动是拖动。 */
  holdStart(x: number, y: number): void;
  holdMove(dx: number, dy: number, x: number, y: number, ms: number): void;
  holdEnd(): void;
  /** 两指同向。 */
  scroll(dx: number, dy: number, x: number, y: number): void;
  pinch(factor: number, x: number, y: number, dx: number, dy: number): void;
}

export class GestureRecognizer {
  #actions: GestureActions;
  #timers: Timers;
  /** ignore 是等手指全部抬起。 */
  #state: 'idle' | 'one' | 'slide' | 'hold' | 'two' | 'scroll' | 'pinch' | 'ignore' = 'idle';
  /** 手势起点或上一步的触点，按手指编号对应。 */
  #from: Touch[] = [];
  #startedAt = 0;
  #lastAt = 0;
  #holdTimer: unknown = null;

  constructor(actions: GestureActions, timers: Timers = REAL_TIMERS) {
    this.#actions = actions;
    this.#timers = timers;
  }

  /** touches 是事件之后仍在屏幕上的触点，now 是毫秒。 */
  touches(type: TouchType, touches: Touch[], now: number) {
    if (type === 'start') this.#start(touches, now);
    else if (type === 'move') this.#move(touches, now);
    else if (type === 'end') this.#end(touches, now);
    else this.cancel();
    if (touches.length === 0) this.#state = 'idle';
  }

  /** 结束正在进行的手势；屏幕上还有手指时，等它们抬起。 */
  cancel() {
    this.#stopHoldTimer();
    if (this.#state === 'hold') this.#actions.holdEnd();
    if (this.#state !== 'idle') this.#state = 'ignore';
  }

  #start(touches: Touch[], now: number) {
    this.#stopHoldTimer();
    if (touches.length === 1) {
      // 屏幕上只有刚落下的这根：之前的都抬起了，哪怕没看到（按着时画布被换掉，事件送不到）。
      this.cancel();
      this.#state = 'one';
      this.#from = touches;
      this.#startedAt = now;
      this.#holdTimer = this.#timers.setTimeout(() => {
        this.#state = 'hold';
        this.#actions.holdStart(this.#from[0].x, this.#from[0].y);
      }, HOLD_MS);
    } else if ((this.#state === 'one' || this.#state === 'slide' || this.#state === 'idle') && touches.length === 2) {
      // 滑动途中放下第二根手指不算轻点。
      if (this.#state === 'slide') this.#startedAt = -Infinity;
      this.#state = 'two';
      this.#from = touches;
    } else if (this.#state !== 'hold') {
      this.#state = 'ignore';
    }
    this.#lastAt = now;
  }

  #move(touches: Touch[], now: number) {
    const [a, b] = this.#from.map((f) => touches.find((t) => t.id === f.id) ?? f);
    const [fromA, fromB] = this.#from;
    const ms = now - this.#lastAt;
    switch (this.#state) {
      case 'one':
        if (distance(a, fromA) < MOVE_PX) return;
        this.#stopHoldTimer();
        this.#state = 'slide';
        // 接着按滑动处理
      case 'slide':
        this.#actions.slide(a.x - fromA.x, a.y - fromA.y, ms);
        break;
      case 'hold':
        this.#actions.holdMove(a.x - fromA.x, a.y - fromA.y, a.x, a.y, ms);
        break;
      case 'two':
        if (Math.abs(distance(a, b) - distance(fromA, fromB)) >= PINCH_PX) this.#state = 'pinch';
        else if (distance(middle(a, b), middle(fromA, fromB)) >= SCROLL_PX) this.#state = 'scroll';
        else return;
        // 接着按新状态处理
      case 'pinch':
      case 'scroll': {
        const from = middle(fromA, fromB);
        const to = middle(a, b);
        if (this.#state === 'scroll') this.#actions.scroll(to.x - from.x, to.y - from.y, to.x, to.y);
        else this.#actions.pinch(distance(a, b) / Math.max(1, distance(fromA, fromB)), to.x, to.y, to.x - from.x, to.y - from.y);
        break;
      }
      default:
        return;
    }
    this.#from = b ? [a, b] : [a];
    this.#lastAt = now;
  }

  #end(touches: Touch[], now: number) {
    this.#stopHoldTimer();
    const [a, b] = this.#from;
    if (this.#state === 'one') this.#actions.tap(a.x, a.y);
    if (this.#state === 'two' && now - this.#startedAt <= TWO_FINGER_TAP_MS) {
      const { x, y } = middle(a, b);
      this.#actions.twoFingerTap(x, y);
    }
    if (this.#state === 'hold') {
      if (touches.some((t) => t.id === a.id)) return;
      this.#actions.holdEnd();
    }
    this.#state = 'ignore';
  }

  #stopHoldTimer() {
    this.#timers.clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
  }
}
