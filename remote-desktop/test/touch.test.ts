// 真浏览器里的触屏操作。Chromium 走调试协议发真的触摸；WebKit 没有多点触摸的入口，在页面里合成事件。

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { sleep, until } from './support.ts';
import { boxOf, HEIGHT, keyEvents, live, open, run, WEBKIT, WIDTH, type OpenOptions } from './browser-support.ts';

const PORTRAIT = { width: 390, height: 700 };
const LANDSCAPE = { width: 780, height: 320 };

type Spot = [x: number, y: number];
type Finger = [id: number, x: number, y: number];

async function openPhone(t: TestContext, opts: OpenOptions = {}) {
  const ctx = await open(t, { size: PORTRAIT, ...opts, context: { hasTouch: true, isMobile: true, ...opts.context } });
  const cdp = WEBKIT ? null : await ctx.page.context().newCDPSession(ctx.page);
  const fingers = new Map<number, Spot>();
  const emit = async (type: 'touchStart' | 'touchMove' | 'touchEnd') => {
    const points = [...fingers].map(([id, [x, y]]) => ({ id, x, y }));
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
      return;
    }
    await ctx.frame.evaluate(({ name, list }) => {
      const target = document.querySelector('#screen canvas')!;
      const event = new Event(name.toLowerCase(), { bubbles: true, cancelable: true });
      const touches = list.map(({ id, x, y }) => ({ identifier: id, clientX: x, clientY: y }));
      Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: touches } });
      target.dispatchEvent(event);
    }, { name: type, list: points });
  };
  const touch = {
    down: async (id: number, x: number, y: number) => { fingers.set(id, [x, y]); await emit('touchStart'); },
    move: async (...points: Finger[]) => { for (const [id, x, y] of points) fingers.set(id, [x, y]); await emit('touchMove'); },
    up: async (id: number) => { fingers.delete(id); await emit('touchEnd'); },
    async tap(x: number, y: number) { await touch.down(1, x, y); await touch.up(1); },
    /** 几根手指一起从一处移到另一处，分几步走。 */
    async drag(from: Spot[], to: Spot[], steps = 6) {
      for (const [i, [x, y]] of from.entries()) await touch.down(i + 1, x, y);
      for (let s = 1; s <= steps; s++) {
        await touch.move(...from.map(([x, y], i): Finger => [i + 1, x + (to[i][0] - x) * s / steps, y + (to[i][1] - y) * s / steps]));
        await sleep(16);
      }
      for (let i = from.length; i > 0; i--) await touch.up(i);
    },
    /** 以 (x, y) 为中心张开两指。 */
    pinch: (x: number, y: number, from: number, to: number) => touch.drag([[x - from, y], [x + from, y]], [[x - to, y], [x + to, y]]),
  };
  const { pointers } = ctx.desktop.state;
  /** 发生过的按下：每次的按钮与位置。 */
  const clicks = () => pointers.filter((p, i) => p.mask !== 0 && !(p.mask & 24) && (pointers[i - 1]?.mask ?? 0) === 0);
  const button = (name: string) => ctx.ui.getByRole('button', { name, exact: true });
  return { ...ctx, touch, pointers, clicks, button, box: () => boxOf(ctx.screen) };
}
const close = (a: number, b: number, by = 4) => Math.abs(a - b) <= by;

run('桌面浏览器上没有触屏工具', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  for (const id of ['touch-tools', 'touch-keys']) assert.equal(await ctx.ui.locator(`#${id}`).isVisible(), false);
  assert.equal(await ctx.ui.locator('#keyboard').isVisible(), true);
});

run('触控板：指针相对移动，轻点左键、双指轻点右键都落在指针处', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  assert.equal(await ctx.button('触控板').getAttribute('aria-pressed'), 'true');
  const picture = await ctx.box();
  await ctx.touch.tap(60, picture.y + 40);
  await until(() => ctx.clicks().length === 1, '第一下');
  await sleep(500);
  assert.equal(ctx.clicks().length, 1, '浏览器为轻点补发的鼠标事件不能再算一下');
  assert.deepEqual([ctx.clicks()[0].x, ctx.clicks()[0].y].map(Math.round), [WIDTH / 2, HEIGHT / 2], '点哪里都算，指针从正中开始');
  assert.equal(ctx.clicks()[0].mask, 1);
  await ctx.touch.drag([[100, 300]], [[160, 330]]);
  await until(() => ctx.pointers.at(-1)!.x > WIDTH / 2 + 30, '向右移动');
  const at = ctx.pointers.at(-1)!;
  assert.ok(at.y > HEIGHT / 2 + 10, JSON.stringify(at));
  assert.ok(ctx.pointers.slice(-3).every((p) => p.mask === 0), '移动时不按键');
  await ctx.touch.down(1, 100, 300);
  await ctx.touch.down(2, 160, 300);
  await ctx.touch.up(1);
  await ctx.touch.up(2);
  await until(() => ctx.clicks().length === 2, '右键');
  const right = ctx.clicks()[1];
  assert.equal(right.mask, 4);
  assert.ok(close(right.x, at.x, 1) && close(right.y, at.y, 1), JSON.stringify({ right, at }));
  assert.equal(ctx.pointers.at(-1)!.mask, 0);
});

run('触控板：长按后拖动，抬手松开', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.touch.down(1, 100, 300);
  await until(() => ctx.clicks().length === 1, '长按按下左键');
  for (let i = 1; i <= 5; i++) await ctx.touch.move([1, 100 + i * 10, 300]);
  await until(() => ctx.pointers.at(-1)!.x > WIDTH / 2 + 30, '拖动');
  assert.equal(ctx.pointers.at(-1)!.mask, 1);
  await ctx.touch.up(1);
  await until(() => ctx.pointers.at(-1)!.mask === 0, '松开');
  // 松开以后还能照常点按
  await ctx.touch.tap(60, 100);
  await until(() => ctx.clicks().length === 2, '再点一下');
});

run('双指滚动发滚轮；捏合只放大本地画面，不给远端发任何东西', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.touch.drag([[150, 350], [220, 350]], [[150, 200], [220, 200]]);
  await until(() => ctx.pointers.some((p) => p.mask === 16), '向下滚');
  assert.ok(!ctx.pointers.some((p) => p.mask === 8), '不往回滚');
  await sleep(100);
  ctx.pointers.length = 0;
  ctx.desktop.state.keys.length = 0;
  const before = await ctx.box();
  await ctx.touch.pinch(195, 300, 40, 120);
  await sleep(200);
  const after = await ctx.box();
  assert.ok(after.width > before.width * 2.5 && after.width < before.width * 3.5, JSON.stringify({ before, after }));
  assert.ok(ctx.pointers.every((p) => p.mask === 0), '没有滚轮也没有按键');
  assert.deepEqual(ctx.desktop.state.keys, []);
  assert.equal(await ctx.button('适应窗口').getAttribute('aria-pressed'), 'false');
  await ctx.button('适应窗口').tap();
  assert.ok(close((await ctx.box()).width, before.width, 1));
  await ctx.button('适应窗口').tap();
  assert.ok(close((await ctx.box()).width, WIDTH, 1), '原始大小');
});

run('触控板：放大后指针走到边上，画面跟着挪', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.touch.tap(195, 300);
  await ctx.touch.pinch(195, 300, 40, 160);
  await sleep(150);
  const before = await ctx.box();
  for (let i = 0; i < 4; i++) await ctx.touch.drag([[60, 300]], [[330, 300]]);
  await until(() => ctx.pointers.at(-1)!.x >= WIDTH - 2, '指针到最右边');
  const after = await ctx.box();
  assert.ok(after.x < before.x - 50, JSON.stringify({ before, after }));
  assert.ok(close(after.x + after.width, PORTRAIT.width, 45), '右边缘进了画面');
});

run('直接点按：放大与平移之后仍然点得准，滑动是移动画面，双击落在同一点', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.button('直接点按').tap();
  assert.deepEqual([await ctx.button('直接点按').getAttribute('aria-pressed'), await ctx.button('触控板').getAttribute('aria-pressed')], ['true', 'false']);
  const expectAt = async (x: number, y: number) => {
    const box = await ctx.box();
    const n = ctx.clicks().length;
    await ctx.touch.tap(x, y);
    await until(() => ctx.clicks().length === n + 1, `点 ${x},${y}`);
    const got = ctx.clicks().at(-1)!;
    const want = [(x - box.x) / box.width * WIDTH, (y - box.y) / box.height * HEIGHT];
    assert.ok(close(got.x, want[0], 2) && close(got.y, want[1], 2), JSON.stringify({ got, want }));
  };
  await expectAt(100, 300);
  await sleep(600);
  await ctx.touch.pinch(195, 300, 40, 140);
  await sleep(150);
  await expectAt(80, 200);
  const before = await ctx.box();
  const last = ctx.pointers.at(-1);
  await sleep(600);
  await ctx.touch.drag([[200, 300]], [[120, 260]]);
  await sleep(150);
  const after = await ctx.box();
  assert.ok(close(after.x, before.x - 80, 2) && close(after.y, before.y - 40, 2), JSON.stringify({ before, after }));
  // 指针的图案跟着画面走，远端那边它没有动
  assert.deepEqual(ctx.pointers.at(-1), last);
  await expectAt(300, 400);
  await ctx.touch.tap(306, 405);
  await until(() => ctx.clicks().length === 4, '双击的第二下');
  assert.deepEqual([ctx.clicks()[3].x, ctx.clicks()[3].y], [ctx.clicks()[2].x, ctx.clicks()[2].y]);
  // 长按拖动跟着手指
  await sleep(600);
  await ctx.touch.down(1, 100, 300);
  await until(() => ctx.clicks().length === 5, '长按');
  await ctx.touch.move([1, 160, 300]);
  await until(() => ctx.pointers.at(-1)!.x > ctx.clicks()[4].x + 5, '拖动');
  await ctx.touch.up(1);
  await until(() => ctx.pointers.at(-1)!.mask === 0, '松开');
});

run('按键条：普通键、按一下的修饰键、锁定的修饰键', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.button('Esc').tap();
  await ctx.button('上方向键').tap();
  await until(() => keyEvents(ctx).length === 4, 'Esc 与 ↑');
  assert.deepEqual(keyEvents(ctx), ['ff1b↓', 'ff1b↑', 'ff52↓', 'ff52↑']);
  ctx.desktop.state.keys.length = 0;
  await ctx.button('Ctrl').tap();
  assert.equal(await ctx.button('Ctrl').getAttribute('aria-pressed'), 'true');
  await ctx.button('Tab').tap();
  await until(() => keyEvents(ctx).length === 4, 'Ctrl+Tab');
  assert.deepEqual(keyEvents(ctx), ['ffe3↓', 'ff09↓', 'ff09↑', 'ffe3↑']);
  assert.equal(await ctx.button('Ctrl').getAttribute('aria-pressed'), 'false');
  ctx.desktop.state.keys.length = 0;
  await ctx.button('Alt').tap();
  await ctx.button('Alt').tap();
  await ctx.button('Alt 已锁定').waitFor();
  await ctx.button('Tab').tap();
  await ctx.button('Tab').tap();
  await ctx.button('Alt 已锁定').tap();
  await until(() => keyEvents(ctx).length === 6, 'Alt+Tab 两次');
  assert.deepEqual(keyEvents(ctx), ['ffe9↓', 'ff09↓', 'ff09↑', 'ff09↓', 'ff09↑', 'ffe9↑']);
});

run('锁着修饰键、按着左键时切「只看」、看不见、断线：远端都不会留下按着的', async (t) => {
  const ctx = await openPhone(t, { embedded: true, context: { viewport: { width: 500, height: 800 } } });
  await live(ctx);
  const { keys } = ctx.desktop.state;
  const lockAndHold = async () => {
    keys.length = 0;
    await ctx.button('Ctrl').tap();
    await ctx.button('Ctrl').tap();
    await until(() => keyEvents(ctx).includes('ffe3↓'), '锁定');
    ctx.pointers.length = 0;
    await ctx.touch.down(1, 200, 300);
    await until(() => ctx.pointers.at(-1)?.mask === 1, '按住左键');
  };
  const released = () => until(() => keyEvents(ctx).at(-1) === 'ffe3↑' && ctx.pointers.at(-1)!.mask === 0, `松开 ${keyEvents(ctx)} ${JSON.stringify(ctx.pointers.at(-1))}`);

  await lockAndHold();
  await ctx.button('只看').evaluate((b) => (b as HTMLElement).click());
  await released();
  await ctx.touch.up(1);
  await ctx.button('只看').tap();
  assert.equal(await ctx.button('Ctrl').getAttribute('aria-pressed'), 'false');

  const setHidden = (hidden: boolean) => ctx.frame.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await lockAndHold();
  await setHidden(true);
  await released();
  await ctx.touch.up(1);
  await setHidden(false);

  await lockAndHold();
  ctx.desktop.drop();
  // x11vnc 断线时既不松开按键也不松开鼠标，都要补上
  await until(() => ctx.desktop.server.connections === 2, '重连');
  ctx.pointers.length = 0;
  await until(() => keyEvents(ctx).filter((k) => k === 'ffe3↑').length === 1, '连回来补上松开');
  await until(() => ctx.pointers.at(-1)?.mask === 0, '鼠标也补上松开');
  await ctx.touch.up(1);
  await sleep(200);
  assert.equal(keyEvents(ctx).at(-1), 'ffe3↑');
  await ctx.touch.tap(200, 300);
  await until(() => ctx.clicks().length === 1 && ctx.pointers.at(-1)!.mask === 0, '还能照常点按');
});

run('软键盘：文字、退格、回车；组字只发选定的字；按键条不会收起键盘', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.button('键盘').tap();
  const typing = () => ctx.frame.evaluate(() => document.activeElement!.id === 'soft-input');
  await until(typing, '输入框得到焦点');
  assert.equal(await ctx.button('键盘').getAttribute('aria-pressed'), 'true');
  await ctx.page.keyboard.type('aB');
  await ctx.page.keyboard.press('Backspace');
  await ctx.page.keyboard.press('Enter');
  await until(() => keyEvents(ctx).length >= 8, '四个键');
  assert.deepEqual(keyEvents(ctx).filter((k) => k.endsWith('↓')), ['61↓', '42↓', 'ff08↓', 'ff0d↓']);
  ctx.desktop.state.keys.length = 0;

  if (WEBKIT) {
    await ctx.frame.evaluate(() => {
      const input = document.getElementById('soft-input') as HTMLTextAreaElement;
      const base = input.value;
      input.dispatchEvent(new CompositionEvent('compositionstart'));
      for (const step of ['n', 'ni', 'nihao', '你好']) {
        input.value = base + step;
        input.dispatchEvent(new InputEvent('input', { isComposing: true, data: step }));
      }
      input.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
    });
  } else {
    const cdp = await ctx.page.context().newCDPSession(ctx.page);
    for (const step of ['n', 'ni', 'nihao']) await cdp.send('Input.imeSetComposition', { text: step, selectionStart: step.length, selectionEnd: step.length });
    await sleep(100);
    assert.deepEqual(keyEvents(ctx), [], '拼音不发');
    await cdp.send('Input.insertText', { text: '你好' });
  }
  await until(() => keyEvents(ctx).length === 4, '选定的字');
  assert.deepEqual(keyEvents(ctx), ['1004f60↓', '1004f60↑', '100597d↓', '100597d↑']);
  ctx.desktop.state.keys.length = 0;

  // Ctrl 点一下再用软键盘打字；点画面、点按键条都不收起键盘
  await ctx.button('Ctrl').tap();
  await ctx.touch.tap(195, 200);
  assert.ok(await typing(), '键盘还在');
  await ctx.page.keyboard.type('c');
  await until(() => keyEvents(ctx).length === 4, 'Ctrl+C');
  assert.deepEqual(keyEvents(ctx), ['ffe3↓', '63↓', '63↑', 'ffe3↑']);
  await ctx.button('键盘').tap();
  await until(async () => !(await typing()), '收起');
});

run('只看：只能在本地放大和移动，什么都不发，键盘与按键条不可用', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.button('键盘').tap();
  await ctx.ui.locator('#view-only').evaluate((b) => (b as HTMLElement).click());
  assert.equal(await ctx.frame.evaluate(() => document.activeElement!.id === 'soft-input'), false, '键盘收起');
  await sleep(100);
  ctx.pointers.length = 0;
  ctx.desktop.state.keys.length = 0;
  for (const name of ['键盘', 'Esc', 'Ctrl', '触控板']) assert.ok(await ctx.button(name).isDisabled(), name);
  await ctx.touch.pinch(195, 300, 40, 140);
  await sleep(150);
  const before = await ctx.box();
  assert.ok(before.width > 900);
  await ctx.touch.drag([[200, 300]], [[140, 300]]);
  await sleep(100);
  const slid = await ctx.box();
  assert.ok(close(slid.x, before.x - 60, 2));
  await ctx.touch.drag([[150, 300], [220, 300]], [[180, 300], [250, 300]]);
  await sleep(100);
  assert.ok(close((await ctx.box()).x, slid.x + 30, 2), '双指也是移动画面');
  await ctx.touch.tap(195, 300);
  await ctx.touch.down(1, 195, 300);
  await sleep(600);
  await ctx.touch.up(1);
  await sleep(200);
  assert.deepEqual([ctx.pointers, ctx.desktop.state.keys], [[], []]);
});

run('内嵌时面板被宿主缩到键盘上方：画面和按键条都还在，只让出工具条', async (t) => {
  const ctx = await openPhone(t, {
    embedded: true,
    context: { viewport: { width: 500, height: 800 } },
    // 有的浏览器在内嵌框里也报告扣掉键盘之后的高度
    before: ({ page }) => page.addInitScript(() => {
      if (window !== window.top) Object.defineProperty(visualViewport!, 'height', { get: () => innerHeight - 100 });
    }),
  });
  await live(ctx);
  const resize = (height: number) => ctx.page.evaluate((h) => { document.querySelector('iframe')!.style.height = `${h}px`; }, height);
  await ctx.button('键盘').tap();
  await resize(330);
  const inside = async (id: string) => {
    const area = await boxOf(ctx.page.locator('iframe'));
    const box = await ctx.ui.locator(id).boundingBox();
    return box !== null && box.height > 0 && box.y >= area.y - 1 && box.y + box.height <= area.y + 331;
  };
  for (const id of ['#stage', '#touch-tools', '#touch-keys']) await until(() => inside(id), id);
  assert.ok((await boxOf(ctx.ui.locator('#stage'))).height > 200, '画面至少留了一大半');
  assert.equal(await ctx.ui.locator('#toolbar').isVisible(), false);
  // 应用不能再扣一次键盘的高度
  assert.equal(await ctx.frame.evaluate(() => document.body.getBoundingClientRect().height), 330);
  // 从键盘上收起：面板恢复，工具条回来
  await resize(660);
  await until(() => ctx.ui.locator('#toolbar').isVisible(), '工具条回来');
  assert.equal(await ctx.frame.evaluate(() => document.activeElement!.id === 'soft-input'), false);
});

run('单独打开时键盘盖在页面上：按看得见的高度排布', async (t) => {
  const ctx = await openPhone(t, {
    before: ({ page }) => page.addInitScript(() => {
      const viewport = Object.assign(new EventTarget(), { offsetTop: 0, scale: 1 });
      Object.defineProperty(viewport, 'height', { get: () => window.testHeight ?? innerHeight });
      Object.defineProperty(window, 'visualViewport', { value: viewport });
    }),
  });
  await live(ctx);
  await ctx.button('键盘').tap();
  const show = (height: number | undefined, top: number) => ctx.frame.evaluate((next) => {
    window.testHeight = next.height;
    Object.assign(visualViewport!, { offsetTop: next.top });
    visualViewport!.dispatchEvent(new Event('resize'));
  }, { height, top });
  await show(380, 40);
  const keys = await boxOf(ctx.ui.locator('#touch-keys'));
  assert.ok(close(keys.y + keys.height, 420, 1), JSON.stringify(keys));
  assert.ok(close((await boxOf(ctx.ui.locator('#stage'))).y, 40, 1));
  await show(undefined, 0);
  await until(() => ctx.ui.locator('#toolbar').isVisible(), '收起键盘');
});

run('横屏：工具在侧边，转屏不断线，放大与点按照旧', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.page.setViewportSize(LANDSCAPE);
  await until(async () => (await boxOf(ctx.ui.locator('#stage'))).height >= 315, '高度都给画面');
  const tools = await boxOf(ctx.ui.locator('#touch-tools'));
  const stage = await boxOf(ctx.ui.locator('#stage'));
  assert.ok(tools.x >= stage.x + stage.width - 1 && tools.width < 80, JSON.stringify({ tools, stage }));
  assert.equal(await ctx.ui.locator('#touch-keys').isVisible(), false);
  for (const name of ['触控板', '直接点按', '键盘', '剪贴板', '只看']) assert.equal(await ctx.button(name).count(), 1, name);
  await ctx.button('直接点按').tap();
  const box = await ctx.box();
  await ctx.touch.tap(Math.round(box.x + box.width / 4), Math.round(box.y + box.height / 2));
  await until(() => ctx.clicks().length === 1, '点按');
  assert.ok(close(ctx.clicks()[0].x, WIDTH / 4, 3), JSON.stringify(ctx.clicks()[0]));
  await ctx.button('键盘').tap();
  await until(() => ctx.ui.locator('#touch-keys').isVisible(), '打字时出现按键条');
  assert.equal(ctx.desktop.server.connections, 1);
});

run('断线重连后保持放大的位置，手势继续可用', async (t) => {
  const ctx = await openPhone(t);
  await live(ctx);
  await ctx.button('直接点按').tap();
  await ctx.touch.pinch(195, 300, 40, 120);
  await sleep(150);
  const before = await ctx.box();
  ctx.desktop.drop();
  await ctx.ui.getByText('已断开，正在重新连接').waitFor();
  const kept = await boxOf(ctx.ui.locator('.kept canvas'));
  // 留住的那一帧由 object-fit 摆放，外框就是整层
  assert.ok(close(kept.x, before.x, 1) && close(kept.width, before.width, 1), JSON.stringify({ kept, before }));
  await until(() => ctx.desktop.server.connections === 2, '重连');
  await ctx.ui.getByText('已断开，正在重新连接').waitFor({ state: 'hidden' });
  const after = await ctx.box();
  assert.ok(close(after.x, before.x, 1) && close(after.y, before.y, 1) && close(after.width, before.width, 1), JSON.stringify({ before, after }));
  await ctx.touch.tap(195, 300);
  await until(() => ctx.clicks().length === 1, '点按');
});

run('手机上的可访问性：触点够大，名称齐全，窄屏不溢出', async (t) => {
  const ctx = await openPhone(t, { size: { width: 320, height: 560 } });
  await live(ctx);
  const small = await ctx.frame.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null).filter((b) => { const r = b.getBoundingClientRect(); return r.height < 44 || r.width < 40 || !(b.getAttribute('aria-label') || b.innerText.trim()); }).map((b) => `${b.id}${b.textContent.trim()} ${b.offsetWidth}x${b.offsetHeight}`));
  assert.deepEqual(small, []);
  assert.ok(await ctx.frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const tools = await boxOf(ctx.ui.locator('#touch-tools button').last());
  assert.ok(tools.x + tools.width <= 320, JSON.stringify(tools));
  assert.match(await ctx.screen.evaluate((c) => document.getElementById(c.getAttribute('aria-describedby')!)!.textContent), /触控板：/);
  // 横屏只剩图标，两个按钮不能长得一样；点过的按钮不留悬停的底色，否则看不出选中
  const icons = await ctx.ui.locator('#touch-tools svg, #toolbar svg').evaluateAll((list) => list.map((svg) => svg.innerHTML));
  assert.equal(new Set(icons).size, icons.length);
  const background = (name: string) => ctx.button(name).evaluate((b) => getComputedStyle(b).backgroundColor);
  const chosen = await background('触控板');
  await ctx.button('直接点按').tap();
  assert.equal(await background('直接点按'), chosen);
});
