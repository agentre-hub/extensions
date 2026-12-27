// 画面下面的触屏工具：两种操作方式的切换、软键盘与按键条。

import type { Desktop } from './desktop.ts';
import { NAMED_KEYS, type NamedKey } from './keys.ts';
import type { MessageKey } from './messages.ts';
import { SoftKeys, type Modifier } from './soft-keys.ts';
import { createTextReader } from './text-reader.ts';

type BarItem = { text: string; label?: MessageKey } & ({ key: NamedKey; modifier?: undefined } | { modifier: Modifier });

/** 顺序就是显示顺序，屏幕窄时后面的要横着滑出来。modifier 的写法见 SoftKeys。 */
const BAR: BarItem[] = [
  { text: 'Esc', key: 'Escape' },
  { text: 'Tab', key: 'Tab' },
  { text: 'Ctrl', modifier: 'ctrl' },
  { text: 'Alt', modifier: 'alt' },
  { text: '↑', key: 'ArrowUp', label: 'key.up' },
  { text: '↓', key: 'ArrowDown', label: 'key.down' },
  { text: '←', key: 'ArrowLeft', label: 'key.left' },
  { text: '→', key: 'ArrowRight', label: 'key.right' },
  { text: 'Shift', modifier: 'shift' },
  { text: 'Win', modifier: 'super' },
  { text: 'Del', key: 'Delete' },
  { text: 'Home', key: 'Home' },
  { text: 'End', key: 'End' },
  { text: 'PgUp', key: 'PageUp' },
  { text: 'PgDn', key: 'PageDown' },
];

/** 点按钮时焦点留在原处，软键盘才不会收起来。 */
export function keepFocus(button: HTMLElement): void {
  button.addEventListener('mousedown', (event) => event.preventDefault());
}

interface TouchBarOptions {
  bar: HTMLElement;
  input: HTMLTextAreaElement;
  desktop: Desktop;
  canOperate: () => boolean;
}

const isNamedKey = (key: string): key is NamedKey => key in NAMED_KEYS;

export function createTouchBar({ bar, input, desktop, canOperate }: TouchBarOptions) {
  const keys = new SoftKeys({
    sendKey: desktop.sendKey,
    pause: desktop.typingPause,
    isActive: canOperate,
    onChange: () => render(),
  });
  const press = (name: NamedKey, extra?: Modifier[]) => {
    reader.flush();
    keys.press(...NAMED_KEYS[name], extra);
  };
  const reader = createTextReader(input, {
    onText: (text) => keys.type(text),
    onBackspace: () => keys.press(...NAMED_KEYS.Backspace),
  });

  const buttons = BAR.map((item) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = item.text;
    if (item.label) button.dataset.label = item.label;
    keepFocus(button);
    button.addEventListener('click', () => {
      if (item.modifier) keys.cycle(item.modifier);
      else press(item.key);
    });
    bar.append(button);
    return button;
  });
  let words = { locked: '' };

  function render() {
    BAR.forEach(({ text, modifier }, i) => {
      if (!modifier) return;
      const state = keys.state(modifier);
      buttons[i].setAttribute('aria-pressed', String(state !== 'off'));
      buttons[i].toggleAttribute('data-locked', state === 'locked');
      buttons[i].setAttribute('aria-label', state === 'locked' ? `${text} ${words.locked}` : text);
    });
  }

  input.addEventListener('input', (event) => reader.onInput(event as InputEvent));
  input.addEventListener('compositionstart', () => reader.onCompositionStart());
  input.addEventListener('compositionend', () => reader.onCompositionEnd());
  input.addEventListener('focus', () => reader.reset());
  // 外接键盘，以及会给出按键名的软键盘。组字时的按键归输入法（keyCode 229）。
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    const extra = ([event.ctrlKey && 'ctrl', event.altKey && 'alt', event.shiftKey && 'shift', event.metaKey && 'super'] as const).filter((m) => m !== false);
    const isShortcut = event.key.length === 1 && (event.ctrlKey || event.altKey || event.metaKey);
    if (isNamedKey(event.key)) press(event.key, extra);
    else if (isShortcut) keys.press(event.key.toLowerCase().codePointAt(0)!, event.code, extra);
    else return;
    event.preventDefault();
  });

  return {
    /** locked 是「已锁定」的说法。 */
    update({ enabled, locked }: { enabled: boolean; locked: string }) {
      words = { locked };
      for (const button of buttons) button.disabled = !enabled;
      render();
    },
    releaseAll: () => keys.releaseAll(),
    connectionLost: () => keys.connectionLost(),
    connectionRestored: () => keys.connectionRestored(),
  };
}
