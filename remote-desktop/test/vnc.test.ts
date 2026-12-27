import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { vncDes } from '../src/server/vnc.ts';
import { openDesktop, openSocket, portOf, SERVER_INIT, startApp, startFakeVnc, until, type FakeVncOptions } from './support.ts';

async function outcome(fake: FakeVncOptions, password?: string) {
  const vnc = await startFakeVnc(fake);
  const app = await startApp({ VNC_PORT: String(vnc.port), ...(password ? { VNC_PASSWORD: password } : {}) }, { connectMs: 300 });
  try {
    const ws = await openSocket(app.port);
    const end = await ws.close();
    assert.equal(end.data.length, 0, '失败前不能给页面任何握手数据');
    await until(() => vnc.state.open === 0 && app.sessions() === 0, '失败后两边都收掉');
    return { code: end.code, ...JSON.parse(end.reason) };
  } finally {
    await app.close();
    await vnc.close();
  }
}

test('VNC 的 DES 位序与公开的已知结果一致', () => {
  // vncpasswd 用固定密钥存密码，"password" 存成的字节是公开可查的
  const fixedKey = Buffer.from([23, 82, 107, 6, 35, 78, 88, 7]);
  assert.equal(vncDes(fixedKey, Buffer.from('password')).toString('hex'), 'dbd83cfd727a1458');
});

test('RFB 3.3 / 3.7 / 3.8 与更高版本，无密码和密码验证都能连上，页面看到的都是无需验证', async (t) => {
  for (const [version, spoken] of [['003.003', '003.003'], ['003.006', '003.003'], ['003.007', '003.007'], ['003.008', '003.008'], ['003.889', '003.008'], ['005.000', '003.008']] as const) {
    for (const [types, password, chosen] of [[[1], '', 1], [[2], 'secret', 2]] as const) {
      await t.test(`${version} 方式 ${types}`, async () => {
        const vnc = await startFakeVnc({ version, types, password });
        const app = await startApp({ VNC_PORT: String(vnc.port), VNC_PASSWORD: password });
        try {
          const ws = await openDesktop(app.port);
          assert.equal(ws.version, 'RFB 003.008\n');
          assert.deepEqual(ws.offered, [1]);
          assert.equal(ws.result, 0);
          assert.deepEqual(ws.serverInit, SERVER_INIT);
          assert.equal(vnc.state.clientVersion, spoken);
          assert.equal(vnc.state.chosen, chosen);
          assert.deepEqual([...vnc.state.clientInit], [1]);
          ws.socket.destroy();
        } finally {
          await app.close();
          await vnc.close();
        }
      });
    }
  }
});

test('多种方式里挑能用的；密码只看前 8 个字节', async () => {
  for (const [types, password, configured, chosen] of [
    [[19, 2], 'secret', 'secret', 2], [[19, 1], '', '', 1], [[2, 1], 'secret', 'wrong', 1], [[2], '12345678', '12345678-more', 2],
  ] as const) {
    const vnc = await startFakeVnc({ types, password });
    const app = await startApp({ VNC_PORT: String(vnc.port), VNC_PASSWORD: configured });
    try {
      const ws = await openDesktop(app.port);
      assert.equal(vnc.state.chosen, chosen);
      ws.socket.destroy();
    } finally {
      await app.close();
      await vnc.close();
    }
  }
});

test('失败原因可以区分', async () => {
  for (const version of ['003.003', '003.007', '003.008']) {
    const vncAuth: FakeVncOptions = { version, types: [2], password: 'secret' };
    assert.deepEqual(await outcome(vncAuth, 'wrong'), { code: 4002, error: 'auth_failed' }, version);
    assert.deepEqual(await outcome(vncAuth), { code: 4005, error: 'password_required' }, version);
    assert.deepEqual(await outcome({ version, refuse: 'Too many security failures' }, 'x'), { code: 4007, error: 'rejected' }, version);
    assert.deepEqual(await outcome({ version, dropAt: 'version' }), { code: 4004, error: 'disconnected' }, version);
    assert.deepEqual(await outcome({ ...vncAuth, dropAt: 'response' }, 'secret'), { code: 4004, error: 'disconnected' }, version);
  }
  assert.deepEqual(await outcome({ types: [2], password: 's', result: 2 }, 's'), { code: 4007, error: 'rejected' });
  assert.deepEqual(await outcome({ types: [1], result: 1 }), { code: 4007, error: 'rejected' });
  assert.deepEqual(await outcome({ version: '003.003', types: [30] }), { code: 4003, error: 'unsupported_security', methods: ['Apple Remote Desktop'] });
  assert.deepEqual(await outcome({ types: [19, 77] }, 'x'), { code: 4003, error: 'unsupported_security', methods: ['VeNCrypt', '77'] });
  // macOS 屏幕共享一次报出好几种同名的方式，页面上只列一次
  assert.deepEqual(await outcome({ types: [30, 33, 36, 35] }), { code: 4003, error: 'unsupported_security', methods: ['Apple Remote Desktop', 'Apple'] });
  assert.deepEqual(await outcome({ version: '000.000' }), { code: 4006, error: 'protocol_error' });
  assert.deepEqual(await outcome({ version: 'abc.def' }), { code: 4006, error: 'protocol_error' });
  assert.deepEqual(await outcome({ silent: true }), { code: 4006, error: 'protocol_error' });
});

test('不支持的方式再多，关闭帧也放得下', async () => {
  const res = await outcome({ types: [5, 6, 16, 17, 18, 19, 20, 21, 22, 23, 24, 30, 113, 129, 200, 201] });
  assert.equal(res.error, 'unsupported_security');
  assert.deepEqual(res.methods.slice(0, 3), ['RA2', 'RA2ne', 'Tight']);
});

test('连不上：端口没人听、域名解析不了', async () => {
  const spare = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => spare.once('listening', resolve));
  const port = portOf(spare);
  await new Promise((resolve) => spare.close(resolve));
  for (const env of [{ VNC_PORT: String(port) }, { VNC_HOST: 'no-such-host.invalid', VNC_PORT: '5900' }]) {
    const app = await startApp(env, { connectMs: 5000 });
    try {
      const ws = await openSocket(app.port);
      const end = await ws.close();
      assert.deepEqual([end.code, JSON.parse(end.reason)], [4001, { error: 'unreachable' }]);
    } finally {
      await app.close();
    }
  }
});
