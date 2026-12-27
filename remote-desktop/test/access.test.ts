import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';

import { ACCESS_KEY, openDesktop, openSocket, request, startApp, startFakeVnc } from './support.ts';

test('凭据：页面、静态资源、接口、未知路径与 WebSocket 升级，缺失或不对一律 403', async (t) => {
  const vnc = await startFakeVnc();
  const app = await startApp({ VNC_PORT: String(vnc.port) });
  t.after(async () => { await app.close(); await vnc.close(); });

  const wrong = [null, '', 'x', `${ACCESS_KEY}x`, ACCESS_KEY.slice(1), ACCESS_KEY.toUpperCase(), `${ACCESS_KEY}, ${ACCESS_KEY}`];
  for (const key of wrong) {
    for (const [method, path] of [['GET', '/'], ['GET', '/main.js'], ['GET', '/api/target'], ['GET', '/nope'], ['POST', '/'], ['GET', '/ws']]) {
      const res = await request(app.port, { method, path, key });
      assert.equal(res.status, 403, `${method} ${path} ${key}`);
      assert.ok(!res.body.includes(ACCESS_KEY));
    }
    // 凭据放在网址或别的头里都不算
    const dressed = { path: `/?AGENTRE_APP_ACCESS_KEY=${ACCESS_KEY}&key=${ACCESS_KEY}`, headers: { Authorization: `Bearer ${ACCESS_KEY}`, 'X-Agentre-App-Accesss': ACCESS_KEY } };
    assert.equal((await request(app.port, { ...dressed, key })).status, 403);
    for (const path of ['/ws', '/', '/nope']) {
      const ws = await openSocket(app.port, { path, key });
      assert.equal(ws.status, 403, `升级 ${path} ${key}`);
      ws.socket.destroy();
    }
  }
  // Node 对不认识的 Expect 会自己回 417，不能绕过凭据
  assert.equal((await request(app.port, { key: null, headers: { Expect: 'something' } })).status, 403);
  assert.equal(vnc.state.connections, 0, '没有凭据的请求不能连到桌面');

  assert.equal((await request(app.port)).status, 200);
  assert.equal((await request(app.port, { path: '/main.js' })).status, 200);
  const desktop = await openDesktop(app.port);
  assert.equal(desktop.result, 0);
  desktop.socket.destroy();
});

test('静态资源：类型正确、不缓存，目录外的文件与写方法都拿不到', async (t) => {
  const app = await startApp();
  t.after(() => app.close());
  const page = await request(app.port);
  const header = (from: typeof page, name: string) => String(from.headers[name]);
  assert.match(header(page, 'content-type'), /^text\/html/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(header(page, 'content-security-policy'), /default-src 'self'/);
  assert.match(header(await request(app.port, { path: '/main.js' }), 'content-type'), /^text\/javascript/);
  const head = await request(app.port, { method: 'HEAD' });
  assert.deepEqual([head.status, head.body], [200, '']);
  for (const path of ['/server.mjs', '/../server.mjs', '/%2e%2e/server.mjs', '/..%2fserver.mjs', '/app.json', '//x/y', '/%zz']) {
    assert.equal((await request(app.port, { path })).status, 404, path);
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    assert.equal((await request(app.port, { method, path: '/api/target' })).status, 405, method);
  }
});

test('升级请求：别的网页来源、错误路径与残缺握手都被拒绝', async (t) => {
  const vnc = await startFakeVnc();
  const app = await startApp({ VNC_PORT: String(vnc.port) });
  t.after(async () => { await app.close(); await vnc.close(); });
  const refused: [opts: Parameters<typeof openSocket>[1], status: number][] = [
    [{ headers: { Origin: 'http://evil.example' } }, 403],
    [{ headers: { Origin: 'null' } }, 403],
    [{ path: '/' }, 404],
    [{ headers: { Upgrade: 'h2c' } }, 400],
    [{ headers: { 'Sec-WebSocket-Version': '8' } }, 400],
    [{ headers: { 'Sec-WebSocket-Key': undefined } }, 400],
    [{ headers: { 'Sec-WebSocket-Key': 'short' } }, 400],
  ];
  for (const [opts, status] of refused) {
    const ws = await openSocket(app.port, opts);
    assert.equal(ws.status, status, JSON.stringify(opts));
    ws.socket.destroy();
  }
  assert.equal(vnc.state.connections, 0);
  const ok = await openDesktop(app.port, { headers: { Origin: `http://127.0.0.1:${app.port}` } });
  ok.socket.destroy();
});

test('只在本机监听，HOST 改不了', async (t) => {
  const app = await startApp({ HOST: '0.0.0.0' });
  t.after(() => app.close());
  assert.equal(app.address, '127.0.0.1');
});

test('连接目标只来自设置：网址参数、请求头、页面消息、写请求都改不了', async (t) => {
  const real = await startFakeVnc();
  const decoy = await startFakeVnc();
  const app = await startApp({ VNC_PORT: String(real.port) });
  t.after(async () => { await app.close(); await real.close(); await decoy.close(); });
  const there = `127.0.0.1:${decoy.port}`;
  const query = `host=127.0.0.1&port=${decoy.port}&target=${there}&token=${there}&path=${there}&VNC_HOST=127.0.0.1&VNC_PORT=${decoy.port}`;

  const attempts: Record<string, Parameters<typeof openSocket>[1]> = {
    网址参数: { path: `/ws?${query}` },
    请求头: {
      headers: {
        'X-VNC-Host': '127.0.0.1', 'X-VNC-Port': decoy.port, 'VNC-PORT': decoy.port, 'X-Target': there,
        'X-Forwarded-Host': there, 'X-Original-URL': `/ws?${query}`, Forwarded: `host=${there}`, Cookie: `VNC_PORT=${decoy.port}`,
      },
    },
    Host: { headers: { Host: there } },
    子协议: { headers: { 'Sec-WebSocket-Protocol': `binary, ${there}` } },
  };
  for (const [name, opts] of Object.entries(attempts)) {
    const before = real.state.connections;
    const ws = await openDesktop(app.port, opts);
    assert.equal(real.state.connections, before + 1, name);
    ws.socket.destroy();
  }
  // 绝对网址形式的请求行也只取路径
  const absolute = await openDesktop(app.port, { path: `http://${there}/ws` });
  absolute.socket.destroy();
  assert.equal((await openSocket(app.port, { path: `/ws/${there}` })).status, 404);

  // 握手前后夹带的消息只会原样进到桌面，或让连接被拒
  for (const [opcode, code] of [[2, 1002], [1, 1003]]) {
    const ws = await openSocket(app.port);
    ws.send(JSON.stringify({ type: 'connect', host: '127.0.0.1', port: decoy.port }), opcode);
    assert.equal((await ws.close()).code, code);
  }
  for (const [method, path] of [['POST', `/api/target?${query}`], ['PUT', '/api/target'], ['POST', `/ws?${query}`]]) {
    assert.equal((await request(app.port, { method, path })).status, 405);
  }
  const shown = await request(app.port, { path: `/api/target?${query}` });
  assert.deepEqual(JSON.parse(shown.body), { host: '127.0.0.1', port: real.port });
  assert.equal(decoy.state.connections, 0);
});

test('同时打开的画面有上限，多出来的明确告知', async (t) => {
  const vnc = await startFakeVnc();
  const app = await startApp({ VNC_PORT: String(vnc.port) }, { maxSessions: 1 });
  t.after(async () => { await app.close(); await vnc.close(); });
  const first = await openDesktop(app.port);
  const second = await openSocket(app.port);
  assert.deepEqual(await second.close().then(({ code, reason }) => [code, JSON.parse(reason)]), [4008, { error: 'busy' }]);
  assert.equal(vnc.state.connections, 1);
  first.socket.destroy();
  net.connect(app.port).destroy();
});

test('清单：不能分享，密码是只在设备上的密钥，权限只要剪贴板与全屏', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../app.json', import.meta.url), 'utf8'));
  assert.equal(manifest.shareable, false);
  assert.equal(manifest.config.VNC_PASSWORD.secret, true);
  assert.deepEqual(Object.keys(manifest.config), ['VNC_HOST', 'VNC_PORT', 'VNC_PASSWORD']);
  assert.deepEqual(manifest.panel, { defaultSlot: 'rightTop', follow: true, permissions: ['clipboard-read', 'clipboard-write', 'fullscreen'] });
});
