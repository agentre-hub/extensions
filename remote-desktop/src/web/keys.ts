// 发给远端的按键：X11 keysym 与 KeyboardEvent.code。

/** X11 keysym 与 KeyboardEvent.code。 */
export type Key = readonly [keysym: number, code: string];
export type SendKey = (keysym: number, code: string, down: boolean) => void;

export const CTRL: Key = [0xffe3, 'ControlLeft'];
export const ALT: Key = [0xffe9, 'AltLeft'];
export const SHIFT: Key = [0xffe1, 'ShiftLeft'];
export const SUPER: Key = [0xffeb, 'MetaLeft'];
const TAB = 0xff09;
const RETURN = 0xff0d;

/** KeyboardEvent.key 到 [keysym, code]：手机上用得到的那些。 */
export const NAMED_KEYS = {
  Escape: [0xff1b, 'Escape'],
  Tab: [TAB, 'Tab'],
  Enter: [RETURN, 'Enter'],
  Backspace: [0xff08, 'Backspace'],
  Delete: [0xffff, 'Delete'],
  Home: [0xff50, 'Home'],
  End: [0xff57, 'End'],
  PageUp: [0xff55, 'PageUp'],
  PageDown: [0xff56, 'PageDown'],
  ArrowLeft: [0xff51, 'ArrowLeft'],
  ArrowUp: [0xff52, 'ArrowUp'],
  ArrowRight: [0xff53, 'ArrowRight'],
  ArrowDown: [0xff54, 'ArrowDown'],
} satisfies Record<string, Key>;
export type NamedKey = keyof typeof NAMED_KEYS;

/** 浏览器或系统会先拿走、从键盘发不到远端的组合键。 */
export const COMBOS: { label: string; keys: Key[] }[] = [
  { label: 'Ctrl+Alt+Del', keys: [CTRL, ALT, [0xffff, 'Delete']] },
  { label: 'Alt+Tab', keys: [ALT, [TAB, 'Tab']] },
  { label: 'Alt+F4', keys: [ALT, [0xffc1, 'F4']] },
  { label: 'Win', keys: [SUPER] },
  { label: 'Ctrl+W', keys: [CTRL, [0x77, 'KeyW']] },
  { label: 'Ctrl+T', keys: [CTRL, [0x74, 'KeyT']] },
  { label: 'Ctrl+N', keys: [CTRL, [0x6e, 'KeyN']] },
  // 键盘上的这一组用来交还焦点。
  { label: 'Shift+Esc', keys: [SHIFT, [0xff1b, 'Escape']] },
];

export function pressCombo(sendKey: SendKey, keys: Key[]): void {
  for (const [keysym, code] of keys) sendKey(keysym, code, true);
  for (const [keysym, code] of [...keys].reverse()) sendKey(keysym, code, false);
}

function keysymOf(char: string) {
  if (char === '\n') return RETURN;
  if (char === '\t') return TAB;
  const codePoint = char.codePointAt(0)!;
  // Latin-1 与 keysym 同值，其余字符加上 Unicode 标记。
  return codePoint <= 0xff ? codePoint : 0x01000000 + codePoint;
}

interface TypeTextIO { sendKey(keysym: number): void; pause(): Promise<void>; isActive(): boolean }

/** 把文字逐个当作按键发出；返回是否全部发完。 */
export async function typeText(text: string, { sendKey, pause, isActive }: TypeTextIO): Promise<boolean> {
  for (const char of text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')) {
    if (!isActive()) return false;
    sendKey(keysymOf(char));
    await pause();
  }
  return true;
}
