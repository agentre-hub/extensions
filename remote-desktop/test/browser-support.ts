// 真浏览器测试的夹具。用本机已有的 Chromium 或 Chrome；REMOTE_DESKTOP_BROWSER=webkit 换成 WebKit。
// 没有浏览器时跳过，CI 上则算失败。
//
// 这里有：会画画面的假桌面，照 Agentre 的做法写入凭据的转发，与跨源内嵌的宿主页。

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import test, { type TestContext } from 'node:test';
import zlib from 'node:zlib';

import { chromium, webkit, type Browser, type BrowserContextOptions, type Frame, type Locator, type Page, type PageScreenshotOptions } from 'playwright-core';

import type { Env } from '../src/server/app.ts';
import { ACCESS_KEY, portOf, startApp, startFakeVnc, until, type ByteReader, type FakeVncOptions } from './support.ts';

export const WIDTH = 640;
export const HEIGHT = 400;

const CUT_CAPS = 1 << 24;
const CUT_REQUEST = 1 << 25;
const CUT_PEEK = 1 << 26;
const CUT_NOTIFY = 1 << 27;
const CUT_PROVIDE = 1 << 28;
const CONTINUOUS_UPDATES = -313;
const EXTENDED_CLIPBOARD = 0xc0a1e5ce | 0;

const u32 = (...values: number[]) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeInt32BE(v | 0, i * 4));
  return b;
};

declare global {
  // 宿主页与各用例往页面上挂的东西。
  interface Window {
    received: unknown[];
    tell: (method: string, params: object) => void;
    blank: number;
    touched: string[];
    copied: string;
    testHeight?: number;
  }
}

export type Color = [r: number, g: number, b: number];

function updateMessage([r, g, b]: Color) {
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set([r, g, b, 0], i);
  // 左上角画一块白色，用来核对坐标与缩放
  for (let y = 0; y < 40; y++) for (let x = 0; x < 80; x++) pixels.set([255, 255, 255, 0], (y * WIDTH + x) * 4);
  const head = Buffer.alloc(16);
  head.writeUInt16BE(1, 2);
  head.writeUInt16BE(WIDTH, 8);
  head.writeUInt16BE(HEIGHT, 10);
  return Buffer.concat([head, pixels]);
}

interface DesktopOptions {
  /** 支持主动推送画面。 */
  pushes?: boolean;
  /** 支持任意文字的剪贴板。 */
  unicode?: boolean;
  vnc?: FakeVncOptions;
}

interface DesktopState {
  requests: ('next' | 'full')[];
  keys: [keysym: number, down: boolean][];
  pointers: { mask: number; x: number; y: number }[];
  cutTexts: string[];
  pushing: boolean;
  color: Color;
  socket: net.Socket | null;
}

/** 会应答画面请求、记录输入的假桌面。 */
export async function startDesktop({ pushes = false, unicode = false, vnc = {} }: DesktopOptions = {}) {
  const state: DesktopState = { requests: [], keys: [], pointers: [], cutTexts: [], pushing: false, color: [200, 30, 30], socket: null };
  let waiting = false;

  const send = () => state.socket?.write(updateMessage(state.color));

  async function session(socket: net.Socket, reader: ByteReader): Promise<void> {
    state.socket = socket;
    state.pushing = false;
    waiting = false;
    for (;;) {
      const [type] = await reader.read(1);
      if (type === 0) await reader.read(19);
      else if (type === 2) {
        const count = (await reader.read(3)).readUInt16BE(1);
        const list = await reader.read(count * 4);
        const wants = (e: number) => Array.from({ length: count }, (_, i) => list.readInt32BE(i * 4)).includes(e);
        if (pushes && wants(CONTINUOUS_UPDATES)) socket.write(Buffer.from([150]));
        // x11vnc 也声明扩展剪贴板，但不带「通知」，noVNC 仍会退回只认拉丁字母的消息
        if (wants(EXTENDED_CLIPBOARD)) socket.write(u32(3 << 24, -8, CUT_CAPS | CUT_REQUEST | CUT_PROVIDE | (unicode ? CUT_NOTIFY | CUT_PEEK : 0) | 1, 1 << 20));
      } else if (type === 3) {
        const [incremental] = await reader.read(9);
        state.requests.push(incremental ? 'next' : 'full');
        if (incremental) waiting = true;
        else send();
      } else if (type === 4) {
        const m = await reader.read(7);
        state.keys.push([m.readUInt32BE(3), m[0] === 1]);
      } else if (type === 5) {
        const m = await reader.read(5);
        state.pointers.push({ mask: m[0], x: m.readUInt16BE(1), y: m.readUInt16BE(3) });
      } else if (type === 6) {
        const length = (await reader.read(7)).readInt32BE(3);
        const body = await reader.read(Math.abs(length));
        if (length >= 0) state.cutTexts.push(body.toString('latin1'));
        else {
          const flags = body.readInt32BE(0);
          if (flags & CUT_CAPS) continue;
          if (flags & CUT_NOTIFY && flags & 1) socket.write(u32(3 << 24, -4, CUT_REQUEST | 1));
          if (flags & CUT_PROVIDE) {
            const data = zlib.inflateSync(body.subarray(4), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
            state.cutTexts.push(data.subarray(4, 4 + data.readUInt32BE(0)).toString('utf8').replace(/\0$/, ''));
          }
        }
      } else if (type === 150) {
        const on = (await reader.read(9))[0] === 1;
        state.pushing = on;
        if (!on) socket.write(Buffer.from([150]));
      } else if (type === 248) {
        const m = await reader.read(8);
        await reader.read(m[7]);
      } else throw new Error(`没见过的消息 ${type}`);
    }
  }

  const server = await startFakeVnc({ ...vnc, size: [WIDTH, HEIGHT], session });
  return {
    port: server.port,
    server: server.state,
    state,
    /** 画面变成这个颜色：推送开着就直接发，否则等客户端请求过才发。 */
    paint(color: Color) {
      state.color = color;
      if (!state.pushing && !waiting) return false;
      waiting = false;
      send();
      return true;
    },
    copy: (text: string, encoding: BufferEncoding = 'latin1') => state.socket?.write(Buffer.concat([u32(3 << 24, Buffer.byteLength(text, encoding)), Buffer.from(text, encoding)])),
    drop: () => state.socket?.destroy(),
    close: () => server.close(),
  };
}

/** 照设备侧转发的做法：改写 Host 与同源的 Origin，写入凭据。 */
export async function startForward(appPort: number) {
  const rewrite = (req: http.IncomingMessage) => {
    const headers: http.IncomingHttpHeaders = { ...req.headers, 'x-agentre-app-access': ACCESS_KEY };
    if (headers.origin === `http://${headers.host}`) headers.origin = `http://127.0.0.1:${appPort}`;
    headers.host = `127.0.0.1:${appPort}`;
    return headers;
  };
  const sockets = new Set<Duplex>();
  const server = http.createServer((req, res) => {
    http.request({ host: '127.0.0.1', port: appPort, path: req.url, method: req.method, headers: rewrite(req) }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    }).on('error', () => res.destroy()).end();
  });
  server.on('upgrade', (req, socket) => {
    const up = net.connect(appPort, '127.0.0.1');
    up.write(`GET ${req.url} HTTP/1.1\r\n${Object.entries(rewrite(req)).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    up.pipe(socket).pipe(up);
    for (const s of [up, socket]) {
      s.on('error', () => {});
      s.on('close', () => { up.destroy(); socket.destroy(); });
    }
    sockets.add(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: portOf(server),
    close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** 宿主页：与应用不同源，把应用放进内嵌框，权限与沙箱照 Agentre 的写法；onLoad 是页面一加载完就发的消息。 */
type HostMessage = [method: string, params: object];
export async function startHostPage(appUrl: string, onLoad: HostMessage[] = []) {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>body{margin:0;background:#fafafa}iframe{border:0;display:block;width:470px;height:660px}</style>
<textarea id="composer"></textarea>
<iframe src="${appUrl}" title="远程桌面" allow="clipboard-read; clipboard-write; fullscreen" sandbox="allow-scripts allow-forms allow-same-origin allow-popups"></iframe>
<script>
const frame = document.querySelector('iframe'); window.received = [];
addEventListener('message', (e) => { if (e.source !== frame.contentWindow) return; received.push(e.data); if (e.data.method === 'panel/release-focus') document.getElementById('composer').focus(); });
window.tell = (method, params) => frame.contentWindow.postMessage({ jsonrpc: '2.0', method, params }, new URL(frame.src).origin);
frame.addEventListener('load', () => { for (const [method, params] of ${JSON.stringify(onLoad)}) tell(method, params); });
</script>`;
  const server = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${portOf(server)}/`,
    close() {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------- 打开页面 ----------

export const WEBKIT = process.env.REMOTE_DESKTOP_BROWSER === 'webkit';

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
/** 用到时才启动：node --test 也会单独执行这个文件。没有浏览器时是 null，CI 里直接报错。 */
let browser: Promise<Browser | null> | undefined;
const getBrowser = () => {
  browser ??= launch().catch((err) => {
    if (process.env.CI) throw err;
    return null;
  });
  return browser;
};
test.after(async () => (await browser)?.close());

/** 打开一个连着假桌面的页面；embedded 时放在跨源的宿主页里。 */
export interface OpenOptions {
  desktop?: DesktopOptions;
  env?: Env;
  embedded?: boolean;
  size?: { width: number; height: number };
  context?: BrowserContextOptions;
  /** 给剪贴板权限。 */
  sync?: boolean;
  /** 打开网址之前。 */
  before?: (ctx: { page: Page; desktop: Desktop }) => Promise<unknown>;
  onLoad?: HostMessage[];
}
type Desktop = Awaited<ReturnType<typeof startDesktop>>;
export type Opened = Awaited<ReturnType<typeof open>>;

export async function open(t: TestContext, { desktop: opts, env = {}, embedded = false, size = { width: 470, height: 640 }, context: contextOpts = {}, sync = false, before, onLoad }: OpenOptions = {}) {
  const desktop = await startDesktop(opts);
  const app = await startApp({ VNC_PORT: String(desktop.port), ...env }, { connectMs: 1000 });
  const forward = await startForward(app.port);
  const url = `http://localhost:${forward.port}/`;
  const host = embedded ? await startHostPage(url, onLoad) : null;
  const context = await (await getBrowser())!.newContext({ viewport: embedded ? { width: 700, height: 800 } : size, locale: 'zh-CN', ...contextOpts });
  if (sync) await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  const problems: string[] = [];
  // WebKit 截图时 Playwright 会往页面里塞样式，那一条 CSP 报错不是我们的
  let capturing = false;
  const capture = async (options?: PageScreenshotOptions) => {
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
  const frame: Frame = host ? page.frames().find((f) => f.url().startsWith(url))! : page.mainFrame();
  return { desktop, app, page, ui, frame, capture, screen: ui.getByRole('application') };
}

/** 元素在屏幕上的位置；要它一定看得见。 */
export async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  assert.ok(box, `看不见 ${locator}`);
  return box;
}

/** 画面中心此刻在屏幕上的颜色。 */
async function centre(ctx: Opened): Promise<number[]> {
  const box = await boxOf(ctx.ui.locator('#stage'));
  const png = await ctx.capture({ clip: { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) - 60, width: 1, height: 1 } });
  return ctx.frame.evaluate(async (b64) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
    const canvas = new OffscreenCanvas(1, 1);
    const pen = canvas.getContext('2d')!;
    pen.drawImage(bitmap, 0, 0);
    return [...pen.getImageData(0, 0, 1, 1).data].slice(0, 3);
  }, png.toString('base64'));
}
const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 14);
export const shows = (ctx: Opened, color: Color) => until(async () => near(await centre(ctx), color), `画面变成 ${color}`);
export const live = async (ctx: Opened) => { await ctx.screen.waitFor(); await shows(ctx, ctx.desktop.state.color); };
export const keyEvents = (ctx: Opened) => ctx.desktop.state.keys.map(([k, down]) => `${k.toString(16)}${down ? '↓' : '↑'}`);
export const run = (name: string, fn: (t: TestContext) => Promise<void>) => test(name, { timeout: 60_000 }, async (t) => {
  if (await getBrowser()) await fn(t);
  else t.skip('没有可用的浏览器');
});
