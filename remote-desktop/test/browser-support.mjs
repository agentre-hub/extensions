// 真浏览器测试的夹具：会画画面的假桌面，照 Agentre 的做法写入凭据的转发，与跨源内嵌的宿主页。

import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';

import { ACCESS_KEY, startFakeVnc } from './support.mjs';

export const WIDTH = 640;
export const HEIGHT = 400;

const CUT_CAPS = 1 << 24;
const CUT_REQUEST = 1 << 25;
const CUT_PEEK = 1 << 26;
const CUT_NOTIFY = 1 << 27;
const CUT_PROVIDE = 1 << 28;
const CONTINUOUS_UPDATES = -313;
const EXTENDED_CLIPBOARD = 0xc0a1e5ce | 0;

const u32 = (...values) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeInt32BE(v | 0, i * 4));
  return b;
};

function updateMessage([r, g, b]) {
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

/**
 * 会应答画面请求、记录输入的假桌面。
 * @param {{ pushes?: boolean, unicode?: boolean, vnc?: object }} [opts] pushes = 支持主动推送画面；unicode = 支持任意文字的剪贴板
 */
export async function startDesktop({ pushes = false, unicode = false, vnc = {} } = {}) {
  const state = { requests: [], keys: [], pointers: [], cutTexts: [], pushing: false, color: [200, 30, 30], socket: null };
  let waiting = false;

  const send = () => state.socket?.write(updateMessage(state.color));

  async function session(socket, reader) {
    state.socket = socket;
    state.pushing = false;
    waiting = false;
    for (;;) {
      const [type] = await reader.read(1);
      if (type === 0) await reader.read(19);
      else if (type === 2) {
        const count = (await reader.read(3)).readUInt16BE(1);
        const list = await reader.read(count * 4);
        const wants = (e) => Array.from({ length: count }, (_, i) => list.readInt32BE(i * 4)).includes(e);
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
    paint(color) {
      state.color = color;
      if (!state.pushing && !waiting) return false;
      waiting = false;
      send();
      return true;
    },
    copy: (text, encoding = 'latin1') => state.socket.write(Buffer.concat([u32(3 << 24, Buffer.byteLength(text, encoding)), Buffer.from(text, encoding)])),
    drop: () => state.socket.destroy(),
    close: () => server.close(),
  };
}

/** 照设备侧转发的做法：改写 Host 与同源的 Origin，写入凭据。 */
export async function startForward(appPort) {
  const rewrite = (req) => {
    const headers = { ...req.headers, 'x-agentre-app-access': ACCESS_KEY };
    if (headers.origin === `http://${headers.host}`) headers.origin = `http://127.0.0.1:${appPort}`;
    headers.host = `127.0.0.1:${appPort}`;
    return headers;
  };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    http.request({ host: '127.0.0.1', port: appPort, path: req.url, method: req.method, headers: rewrite(req) }, (up) => {
      res.writeHead(up.statusCode, up.headers);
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** 宿主页：与应用不同源，把应用放进内嵌框，权限与沙箱照 Agentre 的写法；onLoad 是页面一加载完就发的消息。 */
export async function startHostPage(appUrl, onLoad = []) {
  const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#fafafa}iframe{border:0;display:block;width:470px;height:660px}</style>
<textarea id="composer"></textarea>
<iframe src="${appUrl}" title="远程桌面" allow="clipboard-read; clipboard-write; fullscreen" sandbox="allow-scripts allow-forms allow-same-origin allow-popups"></iframe>
<script>
const frame = document.querySelector('iframe'); window.received = [];
addEventListener('message', (e) => { if (e.source !== frame.contentWindow) return; received.push(e.data); if (e.data.method === 'panel/release-focus') document.getElementById('composer').focus(); });
window.tell = (method, params) => frame.contentWindow.postMessage({ jsonrpc: '2.0', method, params }, new URL(frame.src).origin);
frame.addEventListener('load', () => { for (const [method, params] of ${JSON.stringify(onLoad)}) tell(method, params); });
</script>`;
  const server = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
