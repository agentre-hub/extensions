// 按键条与软键盘的发送：修饰键按一下管下一个键，再按一下锁定，第三下松开。
// 所有按键排队依次发出；断线、看不见、只看时清空队列并松开，远端不会留下按着的键。

import { ALT, CTRL, SHIFT, SUPER, typeText, type Key, type SendKey } from './keys.ts';

export type Modifier = 'ctrl' | 'alt' | 'shift' | 'super';
type ModifierState = 'off' | 'once' | 'locked';

const MODIFIERS: Record<Modifier, Key> = { ctrl: CTRL, alt: ALT, shift: SHIFT, super: SUPER };
const NEXT: Record<ModifierState, ModifierState> = { off: 'once', once: 'locked', locked: 'off' };

export interface SoftKeysIO {
  sendKey: SendKey;
  /** 逐字输入的间隔。 */
  pause: () => Promise<void>;
  /** 此刻能不能发。 */
  isActive: () => boolean;
  /** 修饰键状态变了。 */
  onChange: () => void;
}

export class SoftKeys {
  #io: SoftKeysIO;
  #states: Record<Modifier, ModifierState> = { ctrl: 'off', alt: 'off', shift: 'off', super: 'off' };
  /** 已经在远端按下、还没松开的修饰键。 */
  #held = new Set<Modifier>();
  /** 断线时仍按着的：有的服务器不会替我们松开，连回来要补。 */
  #stuck = new Set<Modifier>();
  #queue: Promise<unknown> = Promise.resolve();
  /** 清空队列就换一个，旧的任务不再执行。 */
  #batch = {};

  constructor(io: SoftKeysIO) {
    this.#io = io;
  }

  state(name: Modifier): ModifierState {
    return this.#states[name];
  }

  cycle(name: Modifier) {
    const next = NEXT[this.#states[name]];
    this.#set(name, next);
    if (next === 'locked') this.#enqueue(() => this.#hold(name));
    if (next === 'off') this.#enqueue(() => this.#release(name));
  }

  /** extra 是这一下另外要带的修饰键，例如实体键盘上正按着的。 */
  press(keysym: number, code: string, extra: Modifier[] = []) {
    this.#enqueue(() => this.#stroke(keysym, code, extra));
  }

  type(text: string) {
    this.#enqueue((isCurrent) => typeText(text, {
      sendKey: (keysym) => this.#stroke(keysym, ''),
      pause: this.#io.pause,
      isActive: isCurrent,
    }));
  }

  /** 看不见、只看：趁还连着全部松开。 */
  releaseAll() {
    this.#batch = {};
    for (const name of [...this.#held]) this.#release(name);
    for (const name of Object.keys(this.#states) as Modifier[]) this.#set(name, 'off');
  }

  connectionLost() {
    for (const name of this.#held) this.#stuck.add(name);
    this.#held.clear();
    this.releaseAll();
  }

  connectionRestored() {
    for (const name of this.#stuck) this.#io.sendKey(...MODIFIERS[name], false);
    this.#stuck.clear();
  }

  #set(name: Modifier, state: ModifierState) {
    if (this.#states[name] === state) return;
    this.#states[name] = state;
    this.#io.onChange();
  }

  #enqueue(task: (isCurrent: () => boolean) => unknown) {
    const batch = this.#batch;
    const isCurrent = () => batch === this.#batch && this.#io.isActive();
    this.#queue = this.#queue.then(() => (isCurrent() ? task(isCurrent) : undefined));
  }

  #hold(name: Modifier) {
    this.#io.sendKey(...MODIFIERS[name], true);
    this.#held.add(name);
  }

  #release(name: Modifier) {
    if (this.#held.delete(name)) this.#io.sendKey(...MODIFIERS[name], false);
  }

  #stroke(keysym: number, code: string, extra: Modifier[] = []) {
    const around = (Object.keys(this.#states) as Modifier[])
      .filter((name) => !this.#held.has(name) && (this.#states[name] === 'once' || extra.includes(name)));
    for (const name of around) this.#io.sendKey(...MODIFIERS[name], true);
    this.#io.sendKey(keysym, code, true);
    this.#io.sendKey(keysym, code, false);
    for (const name of around.reverse()) {
      this.#io.sendKey(...MODIFIERS[name], false);
      if (this.#states[name] === 'once') this.#set(name, 'off');
    }
  }
}
