// 手机操作里不需要浏览器的部分：认手势、本地缩放、按键条与软键盘。

import test from 'node:test';
import assert from 'node:assert/strict';

import { GestureRecognizer, type GestureActions } from '../src/web/gestures.ts';
import type { Key } from '../src/web/keys.ts';
import { SoftKeys } from '../src/web/soft-keys.ts';
import { createTextReader } from '../src/web/text-reader.ts';
import { clampView, zoomView } from '../src/web/view.ts';

// ---------- 手势 ----------

/** 用假时钟喂触点；返回认出来的动作。 */
function gestures() {
  const log: [name: string, ...args: number[]][] = [];
  let now = 0;
  let timer: { fn: () => void; at: number } | null = null;
  const recorder = new Proxy({} as GestureActions, {
    get: (_, name) => (...args: number[]) => log.push([String(name), ...args.map((a) => Math.round(a * 100) / 100)]),
  });
  const it = new GestureRecognizer(recorder, {
    setTimeout: (fn, ms) => { timer = { fn, at: now + ms }; return timer; },
    clearTimeout: (t) => { if (timer === t) timer = null; },
  });
  const fingers = new Map<number, [x: number, y: number]>();
  const list = () => [...fingers].map(([id, [x, y]]) => ({ id, x, y }));
  const step = (ms = 16) => {
    now += ms;
    const due = timer;
    if (due && now >= due.at) { timer = null; due.fn(); }
  };
  return {
    log,
    names: () => [...new Set(log.map((e) => e[0]))],
    down(id: number, x: number, y: number) { step(); fingers.set(id, [x, y]); it.touches('start', list(), now); },
    move(...points: [id: number, x: number, y: number][]) { step(); for (const [id, x, y] of points) fingers.set(id, [x, y]); it.touches('move', list(), now); },
    up(id: number) { step(); fingers.delete(id); it.touches('end', list(), now); },
    /** 手指抬起了，但事件没送到。 */
    lose(id: number) { fingers.delete(id); },
    wait: step,
    cancel() { fingers.clear(); it.touches('cancel', [], now); },
    reset: () => it.cancel(),
  };
}

test('手势：轻点、手抖一点仍是轻点、按久了不是', () => {
  let g = gestures();
  g.down(1, 100, 100);
  g.move([1, 103, 102]);
  g.up(1);
  assert.deepEqual(g.log, [['tap', 100, 100]]);
  g = gestures();
  g.down(1, 100, 100);
  g.wait(600);
  g.up(1);
  assert.deepEqual(g.names(), ['holdStart', 'holdEnd']);
});

test('手势：抬手没被看到（按着时画布被换掉），下一次落指照常算新手势', () => {
  const g = gestures();
  g.down(1, 100, 100);
  g.reset();
  g.lose(1);
  g.down(2, 50, 60);
  g.up(2);
  assert.deepEqual(g.log, [['tap', 50, 60]]);
});

test('手势：一根手指滑动，每步给出位移与耗时；越过门槛前不动', () => {
  const g = gestures();
  g.down(1, 100, 100);
  g.move([1, 104, 100]);
  assert.deepEqual(g.log, []);
  g.move([1, 120, 100]);
  g.move([1, 125, 110]);
  g.up(1);
  assert.deepEqual(g.log, [['slide', 20, 0, 32], ['slide', 5, 10, 16]]);
});

test('手势：长按后拖动，抬手才松开；拖动中多按一根手指不受影响', () => {
  const g = gestures();
  g.down(1, 50, 60);
  g.wait(500);
  g.move([1, 80, 60]);
  g.down(2, 200, 200);
  g.move([1, 90, 60], [2, 210, 200]);
  g.up(1);
  g.up(2);
  assert.deepEqual(g.log, [['holdStart', 50, 60], ['holdMove', 30, 0, 80, 60, 516], ['holdMove', 10, 0, 90, 60, 16], ['holdEnd']]);
});

test('手势：双指轻点、滚动、捏合互不混淆，抬起一根不会变成单指滑动', () => {
  let g = gestures();
  g.down(1, 100, 100);
  g.down(2, 160, 100);
  g.up(1);
  g.up(2);
  assert.deepEqual(g.log, [['twoFingerTap', 130, 100]]);

  g = gestures();
  g.down(1, 100, 100);
  g.down(2, 160, 100);
  g.move([1, 100, 80], [2, 160, 80]);
  g.move([1, 100, 70], [2, 160, 70]);
  g.up(1);
  g.move([2, 160, 20]);
  g.up(2);
  assert.deepEqual(g.log, [['scroll', 0, -20, 130, 80], ['scroll', 0, -10, 130, 70]]);

  g = gestures();
  g.down(1, 100, 100);
  g.down(2, 200, 100);
  g.move([1, 75, 100], [2, 225, 100]);
  g.move([1, 85, 120], [2, 235, 120]);
  g.up(2);
  g.move([1, 10, 10]);
  g.up(1);
  assert.deepEqual(g.log, [['pinch', 1.5, 150, 100, 0, 0], ['pinch', 1, 160, 120, 10, 20]]);
});

test('手势：先滑动再放第二根手指，从那一刻起按双指算；三指什么都不做', () => {
  const g = gestures();
  g.down(1, 100, 100);
  g.move([1, 130, 100]);
  g.down(2, 200, 100);
  g.move([1, 130, 120], [2, 200, 120]);
  g.up(1);
  g.up(2);
  assert.deepEqual(g.names(), ['slide', 'scroll']);
  const three = gestures();
  three.down(1, 0, 0);
  three.down(2, 50, 0);
  three.down(3, 90, 0);
  three.move([1, 0, 90], [2, 50, 90], [3, 90, 90]);
  three.up(1);
  three.up(2);
  three.up(3);
  assert.deepEqual(three.log, []);
});

test('手势：系统中断或主动取消时，拖着的要松开，之后重新开始', () => {
  for (const how of ['cancel', 'reset'] as const) {
    const g = gestures();
    g.down(1, 50, 60);
    g.wait(500);
    g[how]();
    assert.deepEqual(g.names(), ['holdStart', 'holdEnd'], how);
    if (how === 'reset') {
      g.move([1, 300, 300]);
      g.up(1);
    }
    g.log.length = 0;
    g.down(5, 10, 10);
    g.up(5);
    assert.deepEqual(g.log, [['tap', 10, 10]], how);
  }
});

// ---------- 本地缩放 ----------

const phone = { stage: { width: 400, height: 600 }, picture: { width: 1600, height: 800 } };
const round = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));

test('缩放：不放大时居中铺满，捏合时两指中间的内容不动', () => {
  const fitted = clampView(phone, { zoom: 1, left: -50, top: 99 });
  assert.deepEqual(round(fitted), { zoom: 1, left: 0, top: 200 });
  const zoomed = zoomView(phone, fitted, { factor: 4, x: 100, y: 300, dx: 0, dy: 0 });
  // 画面里 25% / 50% 处原来在 (100, 300)，放大后还在
  assert.equal(zoomed.zoom, 4);
  assert.equal(Math.round(zoomed.left + 0.25 * 1600), 100);
  assert.equal(Math.round(zoomed.top + 0.5 * 800), 300);
});

test('缩放：有上下限，平移不露出画面外的黑边', () => {
  const fitted = clampView(phone, { zoom: 1, left: 0, top: 0 });
  assert.equal(zoomView(phone, fitted, { factor: 0.2, x: 0, y: 0, dx: 0, dy: 0 }).zoom, 1);
  assert.equal(zoomView(phone, fitted, { factor: 999, x: 0, y: 0, dx: 0, dy: 0 }).zoom, 8, '一个远端像素最多放大到两个像素');
  const zoomed = zoomView(phone, fitted, { factor: 4, x: 200, y: 300, dx: 0, dy: 0 });
  assert.deepEqual(round(clampView(phone, { ...zoomed, left: 9999, top: 9999 })), { zoom: 4, left: 0, top: 0 });
  assert.deepEqual(round(clampView(phone, { ...zoomed, left: -9999, top: -9999 })), { zoom: 4, left: -1200, top: -200 });
  assert.deepEqual(round(clampView({ ...phone, picture: { width: 0, height: 0 } }, { zoom: 3, left: 5, top: 5 })), { zoom: 1, left: 0, top: 0 });
});

// ---------- 修饰键与按键 ----------

function softKeys() {
  const log: string[] = [];
  const io = { live: true };
  const names: Record<number, string> = { 0xffe3: 'Ctrl', 0xffe9: 'Alt', 0xffe1: 'Shift', 0xffeb: 'Win', 0xff09: 'Tab', 0xff0d: 'Enter' };
  const keys = new SoftKeys({
    sendKey(keysym, _code, down) {
      if (io.live) log.push(`${names[keysym] ?? String.fromCodePoint(keysym & 0xffffff)}${down ? '↓' : '↑'}`);
    },
    pause: async () => {},
    isActive: () => io.live,
    onChange() {},
  });
  return { keys, log, io, settle: () => new Promise((r) => { setTimeout(r); }) };
}
const TAB: Key = [0xff09, 'Tab'];

test('修饰键：按一下只作用于下一个键', async () => {
  const { keys, log, settle } = softKeys();
  keys.cycle('ctrl');
  assert.equal(keys.state('ctrl'), 'once');
  await settle();
  assert.deepEqual(log, [], '还没有下一个键，先不动远端');
  keys.type('cd');
  await settle();
  assert.deepEqual(log, ['Ctrl↓', 'c↓', 'c↑', 'Ctrl↑', 'd↓', 'd↑']);
  assert.equal(keys.state('ctrl'), 'off');
});

test('修饰键：再按一下锁定，一直按着，第三下松开', async () => {
  const { keys, log, settle } = softKeys();
  keys.cycle('alt');
  keys.cycle('alt');
  assert.equal(keys.state('alt'), 'locked');
  keys.press(...TAB);
  keys.press(...TAB);
  keys.cycle('alt');
  await settle();
  assert.equal(keys.state('alt'), 'off');
  assert.deepEqual(log, ['Alt↓', 'Tab↓', 'Tab↑', 'Tab↓', 'Tab↑', 'Alt↑']);
});

test('修饰键：两个一起用，反序松开', async () => {
  const { keys, log, settle } = softKeys();
  keys.cycle('ctrl');
  keys.cycle('shift');
  keys.press(...TAB);
  await settle();
  assert.deepEqual(log, ['Ctrl↓', 'Shift↓', 'Tab↓', 'Tab↑', 'Shift↑', 'Ctrl↑']);
});

test('实体键盘自带的修饰键只管那一下，不动按键条的状态', async () => {
  const { keys, log, settle } = softKeys();
  keys.press(0x63, 'KeyC', ['ctrl']);
  await settle();
  assert.deepEqual(log, ['Ctrl↓', 'c↓', 'c↑', 'Ctrl↑']);
  log.length = 0;
  keys.cycle('ctrl');
  keys.cycle('ctrl');
  keys.press(0x63, 'KeyC', ['ctrl']);
  await settle();
  assert.deepEqual(log, ['Ctrl↓', 'c↓', 'c↑'], '锁着的不重复按，也不提前松开');
});

test('全部松开：锁定的补一次松开，没发出去的不再发，不会留下按着的键', async () => {
  const { keys, log, settle } = softKeys();
  keys.cycle('ctrl');
  keys.cycle('ctrl');
  await settle();
  keys.type('abcdef');
  keys.releaseAll();
  keys.releaseAll();
  await settle();
  assert.equal(keys.state('ctrl'), 'off');
  assert.deepEqual(log, ['Ctrl↓', 'Ctrl↑']);
  // 刚按下锁定、按下还没发出就要全部松开
  log.length = 0;
  keys.cycle('alt');
  keys.cycle('alt');
  keys.releaseAll();
  await settle();
  assert.deepEqual(log, []);
});

test('断线时锁着的键：连回来先补松开，不会自己又按下', async () => {
  const { keys, log, io, settle } = softKeys();
  keys.cycle('ctrl');
  keys.cycle('ctrl');
  await settle();
  log.length = 0;
  io.live = false;
  keys.connectionLost();
  assert.equal(keys.state('ctrl'), 'off');
  keys.type('x');
  await settle();
  io.live = true;
  keys.connectionRestored();
  keys.connectionRestored();
  await settle();
  assert.deepEqual(log, ['Ctrl↑']);
});

// ---------- 软键盘 ----------

/** 假输入框：value 与光标由测试改，事件照浏览器的顺序喂进去。 */
function reader() {
  const log: string[] = [];
  const field = { value: '', setSelectionRange() {} };
  const it = createTextReader(field, { onText: (t) => log.push(t), onBackspace: () => log.push('⌫'), defer: (fn) => fn() });
  it.reset();
  return {
    log, field, it,
    type(text: string) { field.value += text; it.onInput({ isComposing: false }); },
    erase() { field.value = field.value.slice(0, -1); it.onInput({ isComposing: false }); },
  };
}

test('软键盘：普通输入逐个发，回车与退格都有，输入框里不留东西', () => {
  const r = reader();
  const empty = r.field.value;
  r.type('a');
  r.type('B');
  r.type('\n');
  r.erase();
  r.erase();
  assert.deepEqual(r.log, ['a', 'B', '\n', '⌫', '⌫']);
  assert.equal(r.field.value, empty);
});

test('软键盘：还没点开过键盘就用按键条，不会多出退格', () => {
  const log: string[] = [];
  const it = createTextReader({ value: '', setSelectionRange() {} }, { onText: (t) => log.push(t), onBackspace: () => log.push('⌫') });
  it.flush();
  assert.deepEqual(log, []);
});

test('软键盘：组字过程中的拼音不发，选定后整段发一次', () => {
  const r = reader();
  const base = r.field.value;
  r.it.onCompositionStart();
  for (const step of ['n', 'ni', 'ni h', 'ni hao']) {
    r.field.value = base + step;
    r.it.onInput({ isComposing: true });
  }
  assert.deepEqual(r.log, []);
  r.field.value = `${base}你好`;
  r.it.onInput({ isComposing: true });
  r.it.onCompositionEnd();
  // Safari 在组字结束后还会补一个 input
  r.it.onInput({ isComposing: false });
  assert.deepEqual(r.log, ['你好']);
});

test('软键盘：组字时退格只改拼音；放弃组字什么都不发', () => {
  const r = reader();
  const base = r.field.value;
  r.it.onCompositionStart();
  for (const step of ['ni', 'n', '']) {
    r.field.value = base + step;
    r.it.onInput({ isComposing: true });
  }
  r.it.onCompositionEnd();
  assert.deepEqual(r.log, []);
});

test('软键盘：长按退格一次删掉一大段，也只当一次退格', () => {
  const r = reader();
  r.field.value = '';
  r.it.onInput({ isComposing: false });
  assert.deepEqual(r.log, ['⌫']);
});

test('软键盘：组字没选定就按了按键条，先把已有的文字交出去', () => {
  const r = reader();
  r.it.onCompositionStart();
  r.field.value += 'ls';
  r.it.onInput({ isComposing: true });
  r.it.flush();
  assert.deepEqual(r.log, ['ls']);
  r.it.onCompositionEnd();
  assert.deepEqual(r.log, ['ls'], '不重复发');
});
