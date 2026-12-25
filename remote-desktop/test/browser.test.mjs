// 真浏览器里的行为。用本机已有的 Chromium；REMOTE_DESKTOP_BROWSER=webkit 换成 WebKit。
// 没有浏览器时跳过，CI 上则算失败。

import test from 'node:test';
import assert from 'node:assert/strict';

import { chromium, webkit } from 'playwright-core';

import { startApp, sleep, until } from './support.mjs';
import { HEIGHT, startDesktop, startForward, startHostPage, WIDTH } from './browser-support.mjs';

const WEBKIT = process.env.REMOTE_DESKTOP_BROWSER === 'webkit';
const RED = [200, 30, 30];
const GREEN = [20, 160, 60];
const BLUE = [30, 60, 200];

async function launch() {
  if (WEBKIT) return webkit.launch();
  // 默认参数会藏掉滚动条
  const options = { ignoreDefaultArgs: ['--hide-scrollbars'] };
  try {
    return await chromium.launch(options);
  } catch {
    return chromium.launch({ ...options, channel: 'chrome' });
  }
}
const browser = await launch().catch((err) => {
  if (process.env.CI) throw err;
  return null;
});
test.after(() => browser?.close());

/** 打开一个连着假桌面的页面；embedded 时放在跨源的宿主页里。 */
async function open(t, { desktop: opts, env = {}, embedded = false, size = { width: 470, height: 640 }, context: contextOpts = {}, sync = false, before, onLoad } = {}) {
  const desktop = await startDesktop(opts);
  const app = await startApp({ VNC_PORT: String(desktop.port), ...env }, { connectMs: 1000 });
  const forward = await startForward(app.port);
  const url = `http://localhost:${forward.port}/`;
  const host = embedded ? await startHostPage(url, onLoad) : null;
  const context = await browser.newContext({ viewport: embedded ? { width: 700, height: 800 } : size, locale: 'zh-CN', ...contextOpts });
  if (sync) await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  const problems = [];
  // WebKit 截图时 Playwright 会往页面里塞样式，那一条 CSP 报错不是我们的
  let capturing = false;
  const capture = async (options) => {
    capturing = true;
    const png = await page.screenshot(options);
    capturing = false;
    return png;
  };
  page.on('pageerror', (err) => problems.push(String(err)));
  page.on('console', (m) => { if (!capturing && /Content Security Policy|Refused to/.test(m.text())) problems.push(m.text()); });
  t.after(async () => {
    await context.close();
    await host?.close();
    await forward.close();
    await app.close();
    await desktop.close();
    assert.deepEqual(problems, []);
  });
  await before?.({ page, desktop });
  await page.goto(host ? host.url : url);
  const ui = host ? page.frameLocator('iframe') : page;
  const frame = host ? page.frames().find((f) => f.url().startsWith(url)) : page.mainFrame();
  return { desktop, app, page, ui, frame, capture, screen: ui.getByRole('application') };
}

/** 画面中心此刻在屏幕上的颜色。 */
async function centre(ctx) {
  const box = await ctx.ui.locator('#stage').boundingBox();
  const png = await ctx.capture({ clip: { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) - 60, width: 1, height: 1 } });
  return ctx.frame.evaluate(async (b64) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
    const canvas = new OffscreenCanvas(1, 1);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    return [...canvas.getContext('2d').getImageData(0, 0, 1, 1).data].slice(0, 3);
  }, png.toString('base64'));
}
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 14);
const shows = (ctx, color) => until(async () => near(await centre(ctx), color), `画面变成 ${color}`);
const live = async (ctx) => { await ctx.screen.waitFor(); await shows(ctx, ctx.desktop.state.color); };
const keyEvents = (ctx) => ctx.desktop.state.keys.map(([k, down]) => `${k.toString(16)}${down ? '↓' : '↑'}`);
const run = (name, fn) => test(name, { skip: browser ? false : '没有可用的浏览器', timeout: 60_000 }, fn);

run('画面：适应窗口按比例缩放，原始大小可以滚动', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  const stage = await ctx.ui.locator('#stage').boundingBox();
  const fitted = await ctx.screen.boundingBox();
  assert.ok(Math.abs(fitted.width - stage.width) < 2, JSON.stringify({ stage, fitted }));
  assert.ok(Math.abs(fitted.width / fitted.height - WIDTH / HEIGHT) < 0.02);
  const fit = ctx.ui.getByRole('button', { name: '适应窗口' });
  assert.equal(await fit.getAttribute('aria-pressed'), 'true');
  await fit.click();
  assert.equal(await fit.getAttribute('aria-pressed'), 'false');
  assert.equal(Math.round((await ctx.screen.boundingBox()).width), WIDTH);
  const scrolled = await ctx.screen.evaluate((c) => { const s = c.parentElement; s.scrollLeft = 9999; return [s.scrollLeft, s.offsetHeight - s.clientHeight]; });
  assert.ok(scrolled[0] >= WIDTH - stage.width, String(scrolled));
  assert.ok(scrolled[1] > 0, '滚轮归远端用，滚动条要一直看得见');
});

run('断线：留住最后一帧并标明，自动连回来，全程不闪', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  await ctx.frame.evaluate(() => {
    window.blank = 0;
    const look = () => {
      const c = [...document.querySelectorAll('#stage canvas')].filter((e) => getComputedStyle(e).visibility === 'visible' && e.width > 0 && e.getBoundingClientRect().width > 0);
      if (!c.some((e) => e.getContext('2d').getImageData(320, 200, 1, 1).data[0] + e.getContext('2d').getImageData(320, 200, 1, 1).data[1] > 100)) window.blank++;
      requestAnimationFrame(look);
    };
    look();
  });
  ctx.desktop.drop();
  await ctx.ui.getByText('已断开，正在重新连接').waitFor();
  assert.equal(await ctx.ui.getByRole('button', { name: '立即重试' }).count(), 1);
  assert.equal(await ctx.ui.locator('#stage canvas').count(), 1);
  ctx.desktop.state.color = GREEN;
  await shows(ctx, GREEN);
  await ctx.ui.getByText('已断开，正在重新连接').waitFor({ state: 'hidden' });
  assert.equal(ctx.desktop.server.connections, 2);
  assert.equal(await ctx.frame.evaluate(() => window.blank), 0);
});

run('断线后立即重试；键盘原来在画面里，连回来还在', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  await ctx.screen.click();
  ctx.desktop.drop();
  await ctx.ui.getByRole('button', { name: '立即重试' }).waitFor();
  await ctx.ui.locator('#stage canvas').last().waitFor();
  await until(() => ctx.desktop.server.connections === 2, '重连');
  await until(async () => ctx.screen.evaluate((c) => c === document.activeElement && c.isConnected), '键盘回到画面');
  await ctx.page.keyboard.press('a');
  await until(() => keyEvents(ctx).includes('61↓'), '按键到达');
});

run('密码不对这类：不自动重连，说清楚，只给一个操作', async (t) => {
  const ctx = await open(t, { desktop: { vnc: { types: [2], password: 'right' } }, env: { VNC_PASSWORD: 'wrong' } });
  await ctx.ui.getByRole('alert').getByText('密码不对').waitFor();
  assert.match(await ctx.ui.getByRole('alert').innerText(), /应用的设置/);
  await sleep(2500);
  assert.equal(ctx.desktop.server.connections, 1);
  assert.equal(await ctx.ui.locator('#stage').getByRole('button').count(), 1);
  await ctx.ui.getByRole('button', { name: '重试' }).click();
  await until(() => ctx.desktop.server.connections === 2, '手动重试');
});

run('其余失败各有说明', async (t) => {
  for (const [vnc, env, texts] of [
    [{ types: [19] }, {}, ['不支持这种验证方式', 'VeNCrypt']],
    [{ types: [2] }, {}, ['这台桌面需要密码']],
    [{ version: 'abc.def' }, {}, ['对方不是 VNC 服务器']],
    [{ refuse: 'too many' }, {}, ['对方拒绝了连接']],
    [{}, { VNC_PORT: '1' }, ['连不上这台桌面', '127.0.0.1:1 没有响应']],
  ]) {
    await t.test(texts[0], async (t2) => {
      const ctx = await open(t2, { desktop: { vnc }, env });
      for (const text of texts) await ctx.ui.getByRole('alert').getByText(text).waitFor();
      assert.equal(await ctx.ui.locator('#stage').getByRole('button').count(), 1);
      assert.ok(await ctx.ui.getByRole('button', { name: '剪贴板' }).isDisabled());
    });
  }
});

run('鼠标与滚轮：坐标按缩放换算', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  const box = await ctx.screen.boundingBox();
  await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 4);
  await ctx.page.mouse.down();
  await ctx.page.mouse.up();
  await ctx.page.mouse.wheel(0, 200);
  const { pointers } = ctx.desktop.state;
  await until(() => pointers.some((p) => p.mask & 16), '滚轮');
  const click = pointers.find((p) => p.mask === 1);
  assert.ok(Math.abs(click.x - WIDTH / 2) <= 2 && Math.abs(click.y - HEIGHT / 4) <= 2, JSON.stringify(click));
  assert.ok(pointers.some((p, i) => p.mask === 0 && i > pointers.indexOf(click)), '松开');
});

run('键盘：发到远端；离开画面时松开按住的键', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  await ctx.screen.click();
  await ctx.page.keyboard.press('Tab');
  await ctx.page.keyboard.press('F5');
  await until(() => keyEvents(ctx).includes('ffc2↑'), 'F5');
  assert.deepEqual(keyEvents(ctx), ['ff09↓', 'ff09↑', 'ffc2↓', 'ffc2↑'], 'Tab 与 F5 归远端，不移动焦点也不刷新');
  ctx.desktop.state.keys.length = 0;
  await ctx.page.keyboard.down('Control');
  await ctx.ui.getByRole('button', { name: '剪贴板' }).click();
  await until(() => keyEvents(ctx).length === 2, '松开');
  assert.deepEqual(keyEvents(ctx), ['ffe3↓', 'ffe3↑']);
  await ctx.page.keyboard.up('Control');
});

run('组合键菜单：键盘可操作，发完回到画面', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  await ctx.screen.click();
  await ctx.ui.getByRole('button', { name: '组合键' }).click();
  const menu = ctx.ui.getByRole('menu', { name: '发送组合键' });
  await menu.waitFor();
  assert.equal(await ctx.frame.evaluate(() => document.activeElement.textContent), 'Ctrl+Alt+Del');
  await ctx.page.keyboard.press('ArrowDown');
  await ctx.page.keyboard.press('ArrowUp');
  ctx.desktop.state.keys.length = 0;
  await ctx.page.keyboard.press('Enter');
  await until(() => keyEvents(ctx).length >= 6, '发出');
  assert.deepEqual(keyEvents(ctx), ['ffe3↓', 'ffe9↓', 'ffff↓', 'ffff↑', 'ffe9↑', 'ffe3↑']);
  assert.equal(await menu.count(), 0);
  assert.ok(await ctx.screen.evaluate((c) => c === document.activeElement));
  await ctx.ui.getByRole('button', { name: '组合键' }).click();
  await ctx.page.keyboard.press('Escape');
  assert.equal(await menu.count(), 0);
  assert.ok(await ctx.ui.getByRole('button', { name: '组合键' }).evaluate((b) => b === document.activeElement), 'Esc 回到按钮');
});

run('只看：什么输入都不发，先松开按住的键；能关掉', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  await ctx.screen.click();
  await ctx.page.keyboard.down('Shift');
  await until(() => keyEvents(ctx).length === 1, '按住 Shift');
  const button = ctx.ui.getByRole('button', { name: '只看' });
  await button.click();
  await until(() => keyEvents(ctx).length === 2, '松开 Shift');
  await ctx.page.keyboard.up('Shift');
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
  const { keys, pointers } = ctx.desktop.state;
  await sleep(100);
  keys.length = 0;
  pointers.length = 0;
  await ctx.screen.click();
  await ctx.page.keyboard.press('x');
  await ctx.page.mouse.wheel(0, 200);
  assert.ok(await ctx.ui.getByRole('button', { name: '组合键' }).isDisabled());
  await sleep(300);
  assert.deepEqual([keys, pointers], [[], []]);
  assert.equal(await ctx.ui.locator('#keyboard').innerText(), '只看模式');
  await button.click();
  await ctx.screen.click();
  await ctx.page.keyboard.press('x');
  await until(() => keyEvents(ctx).includes('78↓'), '恢复操作');
});

run('跨源内嵌：显示键盘归谁，⇧Esc 交还给宿主且不发给远端', async (t) => {
  const ctx = await open(t, { embedded: true });
  await live(ctx);
  assert.match(await ctx.ui.locator('#keyboard').innerText(), /键盘在本机/);
  await ctx.screen.click();
  await until(async () => /键盘在远端[\s\S]*Esc 交还/.test(await ctx.ui.locator('#keyboard').innerText()), '键盘在远端');
  await ctx.page.keyboard.press('b');
  await until(() => keyEvents(ctx).includes('62↑'), 'b');
  ctx.desktop.state.keys.length = 0;
  await ctx.page.keyboard.press('Shift+Escape');
  await until(() => ctx.page.evaluate(() => document.activeElement.id === 'composer'), '焦点回到输入框');
  assert.deepEqual(await ctx.page.evaluate(() => window.received), [{ jsonrpc: '2.0', method: 'panel/release-focus' }]);
  await until(() => keyEvents(ctx).length === 2, 'Shift 松开');
  assert.deepEqual(keyEvents(ctx), ['ffe1↓', 'ffe1↑']);
  assert.match(await ctx.ui.locator('#keyboard').innerText(), /键盘在本机/);
});

run('跨源内嵌：主题与语言跟随宿主，换主题不重连', async (t) => {
  const ctx = await open(t, { embedded: true, context: { colorScheme: 'light' } });
  await live(ctx);
  const look = () => ctx.frame.evaluate(() => ({
    lang: document.documentElement.lang,
    bar: getComputedStyle(document.getElementById('toolbar')).backgroundColor,
    text: getComputedStyle(document.getElementById('toolbar')).color,
  }));
  const light = await look();
  await ctx.page.evaluate(() => window.tell('ui/notifications/host-context-changed', { theme: 'dark', locale: 'en', styles: { variables: {} }, agentreCss: 'color-scheme:dark;--foreground:#e8e8e9;--primary:#5b8dbf' }));
  await ctx.ui.getByRole('button', { name: 'Clipboard' }).waitFor();
  const dark = await look();
  assert.deepEqual(dark, { lang: 'en', bar: 'rgb(32, 33, 34)', text: 'rgb(232, 232, 233)' });
  await ctx.page.evaluate(() => window.tell('ui/notifications/host-context-changed', { theme: 'light', locale: 'zh-CN', agentreCss: 'color-scheme:light' }));
  await ctx.ui.getByRole('button', { name: '剪贴板' }).waitFor();
  assert.deepEqual(await look(), light);
  assert.equal(ctx.desktop.server.connections, 1);
});

run('页面一加载完宿主就发来的主题、语言与可见性不会漏', async (t) => {
  const ctx = await open(t, {
    embedded: true,
    onLoad: [['ui/notifications/host-context-changed', { theme: 'dark', locale: 'en', agentreCss: 'color-scheme:dark;--foreground:#e8e8e9' }], ['panel/visibility', { visible: false }]],
    // 拖慢 noVNC 启动时的解码能力检查
    before: ({ page }) => page.addInitScript(() => {
      window.VideoDecoder = { isConfigSupported: () => new Promise((resolve) => { setTimeout(resolve, 500, { supported: false }); }) };
    }),
  });
  await ctx.ui.getByRole('button', { name: 'Clipboard' }).waitFor();
  assert.equal(await ctx.frame.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await sleep(700);
  assert.equal(ctx.desktop.server.connections, 0, '看不见时不连');
  await ctx.page.evaluate(() => window.tell('panel/visibility', { visible: true }));
  await live(ctx);
});

run('没有宿主：跟随浏览器的语言与明暗，⇧Esc 把键盘还给页面', async (t) => {
  const ctx = await open(t, { context: { locale: 'en-US', colorScheme: 'dark' } });
  await live(ctx);
  assert.equal(await ctx.frame.evaluate(() => getComputedStyle(document.getElementById('toolbar')).backgroundColor), 'rgb(32, 33, 34)');
  await ctx.screen.click();
  await ctx.page.keyboard.press('Shift+Escape');
  assert.ok(await ctx.ui.getByRole('button', { name: 'Fit' }).evaluate((b) => b === document.activeElement));
});

for (const pushes of [false, true]) {
  run(`看不见时停止要画面，看得见立即要一整帧（${pushes ? '服务器推送' : '逐帧请求'}）`, async (t) => {
    const ctx = await open(t, { embedded: true, desktop: { pushes } });
    await live(ctx);
    const { state, paint } = ctx.desktop;
    assert.equal(state.pushing, pushes);
    const setVisible = (visible) => ctx.page.evaluate((v) => window.tell('panel/visibility', { visible: v }), visible);
    await setVisible(false);
    await sleep(200);
    state.requests.length = 0;
    // 停下前要过的那一帧可以到，之后不再要
    paint(GREEN);
    await sleep(200);
    assert.equal(paint(BLUE), false, '没人要画面');
    assert.deepEqual([state.pushing, state.requests], [false, []]);
    await setVisible(true);
    await shows(ctx, BLUE);
    assert.equal(state.requests[0], 'full');
    assert.equal(state.pushing, pushes);
    await until(() => paint(RED), '恢复后继续要');
    await shows(ctx, RED);
    assert.equal(ctx.desktop.server.connections, 1);
  });
}

run('浏览器标签页藏到后台同样停；看不见时断了不重连，回来马上连', async (t) => {
  const ctx = await open(t);
  await live(ctx);
  const setHidden = (hidden) => ctx.frame.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await setHidden(true);
  await sleep(100);
  ctx.desktop.paint(GREEN);
  await sleep(200);
  assert.equal(ctx.desktop.paint(BLUE), false);
  ctx.desktop.drop();
  await sleep(1800);
  assert.equal(ctx.desktop.server.connections, 1);
  await setHidden(false);
  await shows(ctx, BLUE);
  assert.equal(ctx.desktop.server.connections, 2);
});

run('剪贴板默认不自动往来：远端复制的只显示在面板里，发出去要自己点', async (t) => {
  const ctx = await open(t, {
    before: ({ page }) => page.addInitScript(() => {
      window.touched = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => { window.touched.push('read'); return 'local secret'; }, writeText: async (text) => { window.touched.push(text); } } });
    }),
  });
  await live(ctx);
  await ctx.screen.click();
  ctx.desktop.copy('copied over there');
  await sleep(200);
  await ctx.ui.getByRole('button', { name: '剪贴板' }).click();
  assert.equal(await ctx.ui.getByRole('textbox', { name: '远端复制的文字' }).inputValue(), 'copied over there');
  assert.equal(await ctx.ui.getByRole('checkbox', { name: '自动同步' }).isChecked(), false);
  ctx.desktop.copy('远端中文', 'utf8');
  await until(async () => await ctx.ui.getByRole('textbox', { name: '远端复制的文字' }).inputValue() === '远端中文', '中文还原');
  ctx.desktop.copy('copied over there');
  await until(async () => await ctx.ui.getByRole('textbox', { name: '远端复制的文字' }).inputValue() === 'copied over there', '再次复制');
  assert.deepEqual([await ctx.frame.evaluate(() => window.touched), ctx.desktop.state.cutTexts], [[], []]);
  await ctx.ui.getByRole('textbox', { name: '发到远端' }).fill('hello');
  await ctx.ui.getByRole('button', { name: '放进远端剪贴板' }).click();
  await until(() => ctx.desktop.state.cutTexts.length === 1, '发出');
  assert.deepEqual(ctx.desktop.state.cutTexts, ['hello']);
  await ctx.ui.getByRole('button', { name: '复制', exact: true }).click();
  assert.deepEqual(await ctx.frame.evaluate(() => window.touched), ['copied over there']);
  // 打开同步才会读本机剪贴板
  await ctx.ui.getByRole('checkbox', { name: '自动同步' }).check();
  await until(() => ctx.desktop.state.cutTexts.includes('local secret'), '同步');
});

run('中文：桌面不支持时说明并可当作键盘输入，支持时直接放进剪贴板', async (t) => {
  for (const unicode of [false, true]) {
    await t.test(unicode ? '支持' : '不支持', async (t2) => {
      const ctx = await open(t2, { desktop: { unicode } });
      await live(ctx);
      await ctx.ui.getByRole('button', { name: '剪贴板' }).click();
      await ctx.ui.getByRole('textbox', { name: '发到远端' }).fill('你好');
      await ctx.ui.getByRole('button', { name: '放进远端剪贴板' }).click();
      if (unicode) {
        await until(() => ctx.desktop.state.cutTexts.length === 1, '发出');
        assert.deepEqual(ctx.desktop.state.cutTexts, ['你好']);
        return;
      }
      await ctx.ui.getByText('只支持拉丁字母').waitFor();
      assert.deepEqual(ctx.desktop.state.cutTexts, []);
      await ctx.ui.getByRole('button', { name: '当作键盘输入' }).click();
      await until(() => ctx.desktop.state.keys.length === 4, '输入');
      assert.deepEqual(keyEvents(ctx), ['1004f60↓', '1004f60↑', '100597d↓', '100597d↑']);
    });
  }
});

run('浏览器没有剪贴板接口（http 访问）：同步不能开，粘贴框照用，复制退回选中', async (t) => {
  const ctx = await open(t, { before: ({ page }) => page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })) });
  await live(ctx);
  ctx.desktop.copy('remote text');
  await ctx.ui.getByRole('button', { name: '剪贴板' }).click();
  await ctx.ui.getByText('浏览器不允许自动读写剪贴板').waitFor();
  assert.ok(await ctx.ui.getByRole('checkbox', { name: '自动同步' }).isDisabled());
  assert.equal(await ctx.frame.evaluate(() => document.activeElement.id), 'outgoing');
  await ctx.frame.evaluate(() => { window.copied = ''; document.addEventListener('copy', () => { window.copied = document.activeElement.value.slice(document.activeElement.selectionStart, document.activeElement.selectionEnd); }); });
  if (!WEBKIT) {
    await ctx.ui.getByRole('button', { name: '复制', exact: true }).click();
    assert.equal(await ctx.frame.evaluate(() => window.copied), 'remote text');
  }
});

run('窄到 280 像素：工具都在、名称还在、不横向溢出', async (t) => {
  const ctx = await open(t, { size: { width: 280, height: 420 } });
  await live(ctx);
  await ctx.screen.click();
  for (const name of ['适应窗口', '剪贴板', '组合键', '只看']) {
    const box = await ctx.ui.getByRole('button', { name }).boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 280, `${name} ${JSON.stringify(box)}`);
  }
  const keyboard = await ctx.ui.locator('#keyboard').boundingBox();
  assert.ok(keyboard.x + keyboard.width <= 280 && keyboard.width > 30, JSON.stringify(keyboard));
  await ctx.ui.getByRole('button', { name: '剪贴板' }).click();
  const panel = await ctx.ui.getByRole('dialog').boundingBox();
  assert.ok(panel.x >= 0 && panel.x + panel.width <= 280 && panel.y >= 0, JSON.stringify(panel));
  assert.ok(await ctx.frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

run('可访问性：Tab 能走到画面与全部工具，画面说明怎么离开；减少动态效果时不转圈', async (t) => {
  const ctx = await open(t, { context: { reducedMotion: 'reduce' }, desktop: { vnc: { silent: true } } });
  await ctx.ui.getByText('正在连接').waitFor();
  assert.equal(await ctx.ui.locator('.spinner').first().evaluate((e) => getComputedStyle(e).animationName), 'none');

  const other = await open(t);
  await live(other);
  const names = [];
  const focused = () => other.frame.evaluate(() => document.activeElement.getAttribute('aria-label'));
  for (let i = 0; i < 5; i++) {
    await other.page.keyboard.press(WEBKIT ? 'Alt+Tab' : 'Tab');
    names.push(await focused());
    if (names.at(-1) !== '远程桌面画面') continue;
    // 画面会收下 Tab，要用 ⇧Esc 出来
    await other.page.keyboard.press('Shift+Escape');
    names.push(await focused());
  }
  assert.deepEqual(names.slice(0, 5), ['远程桌面画面', '适应窗口', '剪贴板', '组合键', '只看']);
  const help = await other.screen.evaluate((c) => document.getElementById(c.getAttribute('aria-describedby')).textContent);
  assert.match(help, /Esc/);
});
