// 起真正的进程：启动条件、输出里不带秘密。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { RUNTIME_NODE } from '../../lib/test/support.ts';
import type { Env } from '../src/server/app.ts';
import { ACCESS_KEY, openDesktop, openSocket, portOf, request, startFakeVnc, until } from './support.ts';

// 照清单里写的命令启动，跑的是打包后的产物。
const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const [command, ...args]: string[] = JSON.parse(fs.readFileSync(new URL('../app.json', import.meta.url), 'utf8')).run;

function run(env: Env) {
  assert.equal(command, 'node');
  const child = spawn(RUNTIME_NODE, args, { cwd: APP_DIR, env: { PATH: process.env.PATH, ...env } });
  const exit = new Promise<number | null>((resolve) => child.on('close', resolve));
  const out = { text: '', child, exit };
  child.stdout.on('data', (d) => { out.text += d; });
  child.stderr.on('data', (d) => { out.text += d; });
  return out;
}

async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => s.once('listening', resolve));
  const port = portOf(s);
  await new Promise((resolve) => s.close(resolve));
  return port;
}

test('没有凭据就不启动，并说清楚怎么办', async () => {
  for (const extra of [{}, { AGENTRE_APP_ACCESS_KEY: '' }]) {
    const p = run({ PORT: String(await freePort()), VNC_HOST: '127.0.0.1', VNC_PASSWORD: 'hunter2x', ...extra });
    assert.equal(await p.exit, 1);
    assert.match(p.text, /请从 Agentre 里启动/);
    assert.doesNotMatch(p.text, /hunter2x|\n\s+at /);
  }
});

test('设置填错就不启动，指出是哪一项', async () => {
  const base = { AGENTRE_APP_ACCESS_KEY: ACCESS_KEY, PORT: '0' };
  const wrong: [env: Env, about: RegExp][] = [
    [{}, /地址/],
    [{ VNC_HOST: 'http://10.0.0.2' }, /地址/],
    [{ VNC_HOST: '10.0.0.2:5900' }, /地址/],
    [{ VNC_HOST: '10.0.0.2 x' }, /地址/],
    [{ VNC_HOST: '10.0.0.2', VNC_PORT: '0' }, /端口/],
    [{ VNC_HOST: '10.0.0.2', VNC_PORT: '70000' }, /端口/],
    [{ VNC_HOST: '10.0.0.2', VNC_PORT: '59x' }, /端口/],
    [{ VNC_HOST: '10.0.0.2', PORT: 'abc' }, /PORT/],
  ];
  for (const [env, about] of wrong) {
    const p = run({ ...base, ...env });
    assert.equal(await p.exit, 1, JSON.stringify(env));
    assert.match(p.text, about);
    assert.doesNotMatch(p.text, /\n\s+at /);
  }
});

test('真进程：403、连上、失败、停止全程不输出凭据与密码', async (t) => {
  const password = 'hunter2x';
  const vnc = await startFakeVnc({ types: [2], password, session: async (s) => { s.pipe(s); } });
  const strict = await startFakeVnc({ types: [2], password: 'another' });
  t.after(async () => { await vnc.close(); await strict.close(); });
  const seen: string[] = [];
  for (const target of [vnc, strict]) {
    const port = await freePort();
    const p = run({ AGENTRE_APP_ACCESS_KEY: ACCESS_KEY, PORT: String(port), VNC_HOST: 'localhost', VNC_PORT: String(target.port), VNC_PASSWORD: password });
    t.after(() => p.child.kill());
    await until(() => request(port, { key: null }).then((r) => r.status === 403, () => false), '启动');
    for (const key of [null, 'bad', ACCESS_KEY]) {
      for (const path of ['/', '/main.js', '/api/target', '/nope']) {
        const r = await request(port, { path, key });
        seen.push(JSON.stringify(r.headers) + r.body);
      }
    }
    if (target === vnc) {
      const ws = await openDesktop(port);
      ws.send('ping-through');
      assert.equal((await ws.read(12)).toString(), 'ping-through');
      seen.push(ws.head);
      ws.socket.destroy();
    } else {
      const ws = await openSocket(port);
      const end = await ws.close();
      assert.equal(end.code, 4002);
      seen.push(ws.head, end.reason);
      await until(() => /密码不对/.test(p.text), '日志说明原因');
    }
    p.child.kill('SIGTERM');
    assert.equal(await p.exit, 0);
    seen.push(p.text);
  }
  for (const text of seen) assert.ok(!text.includes(password) && !text.includes(ACCESS_KEY), text);
});
