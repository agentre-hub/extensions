import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { ACCESS_KEY, encodeFrame, openDesktop, openSocket, sleep, startApp, startFakeVnc, until, writeAll, type FakeVncOptions, type Progress } from './support.ts';

const MiB = 1024 * 1024;
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

type Session = NonNullable<FakeVncOptions['session']>;
type Rig = Awaited<ReturnType<typeof setup>>;

async function setup(t: TestContext, session: Session, limits?: Parameters<typeof startApp>[1]) {
  const vnc = await startFakeVnc({ session });
  const app = await startApp({ VNC_PORT: String(vnc.port) }, limits);
  t.after(async () => { await app.close(); await vnc.close(); });
  return { vnc, app };
}
const gone = ({ vnc, app }: Rig, what: string) => until(() => vnc.state.open === 0 && app.sessions() === 0, what);
const echo: Session = async (socket) => { socket.pipe(socket); };

test('往返的字节完全一致，页面收到的都是二进制帧', async (t) => {
  const { app } = await setup(t, echo);
  const ws = await openDesktop(app.port);
  const every = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const data = Buffer.concat([every, crypto.randomBytes(3 * MiB)]);
  // 各种帧长（含 126 / 65536 两道编码分界）与分片混着发
  const sizes = [1, 125, 126, 127, 65535, 65536, 300_000];
  const send = (async () => {
    for (let at = 0, i = 0; at < data.length; i++) {
      const size = sizes[i % sizes.length];
      const part = data.subarray(at, at + size);
      const cut = Math.floor(part.length / 2);
      const wire = i % 3 === 0 && cut > 0
        ? Buffer.concat([encodeFrame(2, part.subarray(0, cut), { fin: false }), encodeFrame(9, 'hi'), encodeFrame(0, part.subarray(cut))])
        : encodeFrame(2, part);
      await writeAll(ws.socket, wire, 777_777).done;
      at += part.length;
    }
  })();
  const got: Buffer[] = [];
  let have = 0;
  const seen = new Set<number>();
  while (have < data.length) {
    const f = await ws.frame();
    seen.add(f.opcode);
    assert.equal(f.masked, 0);
    if (f.opcode === 10) assert.equal(f.payload.toString(), 'hi');
    if (f.opcode !== 2) continue;
    got.push(f.payload);
    have += f.payload.length;
  }
  await send;
  assert.equal(sha(Buffer.concat(got)), sha(data));
  assert.deepEqual([...seen].sort(), [10, 2]);
  ws.socket.destroy();
});

test('标准 WebSocket 客户端也能用', { skip: typeof WebSocket !== 'function' }, async (t) => {
  const { app } = await setup(t, echo);
  // Node 的 WebSocket 能带请求头，浏览器的类型里没有。
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws`, { headers: { 'X-Agentre-App-Access': ACCESS_KEY } } as unknown as string[]);
  ws.binaryType = 'arraybuffer';
  const first = await new Promise<ArrayBuffer>((resolve, reject) => { ws.onmessage = (e) => resolve(e.data); ws.onerror = reject; });
  assert.equal(Buffer.from(first).toString(), 'RFB 003.008\n');
  const closed = new Promise<CloseEvent>((resolve) => { ws.onclose = resolve; });
  ws.close(1000);
  assert.equal((await closed).wasClean, true);
});

test('一个字节一个字节地到达也能拼回来', async (t) => {
  const { app } = await setup(t, echo);
  const ws = await openDesktop(app.port);
  for (const b of encodeFrame(2, Buffer.from('drip-drip'))) {
    ws.socket.write(Buffer.from([b]));
    await sleep(1);
  }
  assert.equal((await ws.read(9)).toString(), 'drip-drip');
  ws.socket.destroy();
});

test('页面读得慢：停读桌面，内存不涨，恢复后一个字节不少', async (t) => {
  const frame = crypto.randomBytes(96 * MiB);
  let progress: Progress = { sent: 0, done: Promise.resolve() };
  const { app } = await setup(t, async (socket) => { progress = writeAll(socket, frame); });
  const ws = await openDesktop(app.port);
  await until(() => progress.sent > 0, '开始发画面');
  let last = -1;
  await until(async () => { const same = progress.sent === last; last = progress.sent; await sleep(200); return same; }, '发送停住');
  // 其余的都在系统的收发缓冲里，大小因平台而异
  assert.ok(progress.sent < 80 * MiB, `对方不读时发送应停住，实际 ${progress.sent}`);
  assert.ok(app.buffered() <= MiB, `应用内积压 ${app.buffered()}`);
  assert.equal(sha(await ws.read(frame.length)), sha(frame));
  ws.socket.destroy();
});

test('桌面读得慢：停读页面，一条超大的消息也不整条放进内存', async (t) => {
  let allow = () => {};
  const gate = new Promise<void>((resolve) => { allow = resolve; });
  const input = crypto.randomBytes(96 * MiB);
  let received: Promise<string> | undefined;
  const { app } = await setup(t, async (socket, reader) => {
    await gate;
    received = (async () => {
      const parts: Buffer[] = [];
      for (let at = 0; at < input.length; at += MiB) parts.push(await reader.read(MiB));
      return sha(Buffer.concat(parts));
    })();
  });
  const ws = await openDesktop(app.port);
  const progress = writeAll(ws.socket, encodeFrame(2, input));
  let last = -1;
  await until(async () => { const same = progress.sent === last; last = progress.sent; await sleep(200); return same; }, '发送停住');
  // 其余的都在系统的收发缓冲里，大小因平台而异
  assert.ok(progress.sent < 80 * MiB, `对方不读时发送应停住，实际 ${progress.sent}`);
  assert.ok(app.buffered() <= MiB, `应用内积压 ${app.buffered()}`);
  allow();
  await until(() => received, '桌面开始读');
  assert.equal(await received, sha(input));
  ws.socket.destroy();
});

test('页面只发心跳不收数据，回应也不会越积越多', async (t) => {
  const { app } = await setup(t, async (socket) => { writeAll(socket, Buffer.alloc(64 * MiB)); });
  const ws = await openDesktop(app.port);
  await sleep(300);
  const pings = Buffer.concat(Array.from({ length: 2000 }, () => encodeFrame(9, Buffer.alloc(125))));
  for (let i = 0; i < 20; i++) await writeAll(ws.socket, pings).done;
  await sleep(200);
  assert.ok(app.buffered() <= MiB, `应用内积压 ${app.buffered()}`);
  ws.socket.destroy();
});

test('桌面断开：先收完已到的画面，再得到「对方断开」', async (t) => {
  const tail = crypto.randomBytes(2 * MiB);
  const ctx = await setup(t, async (socket) => { socket.end(tail); });
  const ws = await openDesktop(ctx.app.port);
  const end = await ws.close();
  assert.equal(sha(end.data), sha(tail));
  assert.deepEqual([end.code, JSON.parse(end.reason)], [4004, { error: 'disconnected' }]);
  await gone(ctx, '两边收干净');
  await until(() => ws.socket.destroyed || ws.socket.read() === null && ws.socket.readableEnded, '页面连接关闭');
});

test('桌面半路被重置，同样报「对方断开」', async (t) => {
  const ctx = await setup(t, async (socket) => { await sleep(50); socket.resetAndDestroy(); });
  const ws = await openDesktop(ctx.app.port);
  assert.equal((await ws.close()).code, 4004);
  await gone(ctx, '两边收干净');
});

test('页面正常关闭：先把已发的输入送到桌面，回关闭帧，再断开桌面', async (t) => {
  let got = '';
  const ctx = await setup(t, async (_socket, reader) => { got = (await reader.read(8)).toString(); });
  const ws = await openDesktop(ctx.app.port);
  ws.send('keys-up!');
  ws.send(Buffer.from([0x03, 0xe8]), 8);
  assert.equal((await ws.close()).code, 1000);
  await gone(ctx, '两边收干净');
  assert.equal(got, 'keys-up!');
});

test('页面直接消失、只半关、画面正堵着时消失，桌面连接都会断开', async (t) => {
  const flood = await setup(t, async (socket) => { writeAll(socket, Buffer.alloc(64 * MiB)); });
  for (const leave of ['destroy', 'end', 'resetAndDestroy'] as const) {
    const ws = await openDesktop(flood.app.port);
    await sleep(100);
    ws.socket[leave]();
    await gone(flood, leave);
  }
});

test('还在连桌面时页面就走了，不等超时', async (t) => {
  const vnc = await startFakeVnc({ silent: true });
  const app = await startApp({ VNC_PORT: String(vnc.port) }, { connectMs: 60_000 });
  t.after(async () => { await app.close(); await vnc.close(); });
  const ws = await openSocket(app.port);
  await until(() => vnc.state.open === 1, '连上假服务器');
  ws.socket.destroy();
  await gone({ vnc, app }, '马上收掉');
});

test('页面升级后一直不说话，到时间就断开两边', async (t) => {
  const ctx = await setup(t, echo, { connectMs: 200 });
  const ws = await openSocket(ctx.app.port);
  await ws.read(12);
  await gone(ctx, '握手超时');
  ws.socket.destroy();
});

test('页面不回关闭帧，到时间强制收掉', async (t) => {
  const ctx = await setup(t, async (socket) => { socket.end(); }, { closeMs: 200 });
  const ws = await openDesktop(ctx.app.port);
  await gone(ctx, '强制收掉');
  ws.socket.destroy();
});

test('页面一直不收画面，桌面又断了，不会一直挂着', async (t) => {
  const ctx = await setup(t, async (socket) => { writeAll(socket, Buffer.alloc(32 * MiB)); }, { stallMs: 300, closeMs: 200 });
  const ws = await openDesktop(ctx.app.port);
  await sleep(100);
  for (const s of ctx.vnc.state.sockets) s.destroy();
  await gone(ctx, '收掉');
  ws.socket.destroy();
});

test('桌面不再读输入而页面又消失，不会一直挂着', async (t) => {
  const ctx = await setup(t, async (socket) => { socket.pause(); }, { stallMs: 300, closeMs: 200 });
  const ws = await openDesktop(ctx.app.port);
  writeAll(ws.socket, encodeFrame(2, Buffer.alloc(64 * MiB)));
  await sleep(200);
  ws.socket.destroy();
  await until(() => ctx.app.sessions() === 0, '收掉');
});

test('先空闲很久再卡住，两个方向都仍能发现', async (t) => {
  let flood: () => unknown = () => {};
  const ctx = await setup(t, async (socket) => {
    socket.pause();
    flood = () => writeAll(socket, Buffer.alloc(32 * MiB));
  }, { stallMs: 100, closeMs: 100 });
  const toDesktop = await openDesktop(ctx.app.port);
  await sleep(350);
  writeAll(toDesktop.socket, Buffer.concat(Array.from({ length: 2000 }, () => encodeFrame(2, Buffer.alloc(10_000)))));
  await sleep(50);
  toDesktop.socket.destroy();
  await until(() => ctx.app.sessions() === 0, '桌面不收输入');

  const toPage = await openDesktop(ctx.app.port);
  await sleep(350);
  flood();
  await sleep(50);
  ctx.vnc.state.sockets.at(-1)?.destroy();
  await until(() => ctx.app.sessions() === 0, '页面不收画面');
  toPage.socket.destroy();
});

test('空闲的桌面不会被当成卡住', async (t) => {
  const ctx = await setup(t, echo, { stallMs: 100 });
  const ws = await openDesktop(ctx.app.port);
  await sleep(400);
  ws.send('still here');
  assert.equal((await ws.read(10)).toString(), 'still here');
  ws.socket.destroy();
});

test('不合规的帧：说明原因并断开两边', async (t) => {
  const ctx = await setup(t, echo);
  const bad: [name: string, bytes: Buffer, code: number][] = [
    ['没有掩码', encodeFrame(2, 'x', { masked: false }), 1002],
    ['保留位', encodeFrame(2, 'x', { rsv: 0x40 }), 1002],
    ['文本', encodeFrame(1, 'x'), 1003],
    ['没有开头的续帧', encodeFrame(0, 'x'), 1002],
    ['未知类型', encodeFrame(3, 'x'), 1002],
    ['分片的心跳', encodeFrame(9, 'x', { fin: false }), 1002],
    ['过长的心跳', encodeFrame(9, Buffer.alloc(126)), 1002],
    ['插队的新消息', Buffer.concat([encodeFrame(2, '', { fin: false }), encodeFrame(2, 'x')]), 1002],
  ];
  for (const [name, bytes, code] of bad) {
    const ws = await openDesktop(ctx.app.port);
    ws.socket.write(bytes);
    assert.equal((await ws.close()).code, code, name);
    await gone(ctx, name);
  }
});

test('应用停止：告诉页面并断开桌面', async (t) => {
  const { vnc, app } = await setup(t, echo);
  const ws = await openDesktop(app.port);
  const [end] = await Promise.all([ws.close(), app.close()]);
  assert.equal(end.code, 1001);
  await until(() => vnc.state.open === 0, '桌面断开');
});

test('日志：页面自己离开与应用停止不算桌面断开，桌面断开才记一行', async (t) => {
  const lines: string[] = [];
  const ctx = await setup(t, echo, { log: (line) => { lines.push(line); } });
  const { vnc, app } = ctx;
  const leaves = await openDesktop(app.port);
  leaves.socket.destroy();
  await gone(ctx, '页面离开');
  assert.deepEqual(lines, []);
  const dropped = await openDesktop(app.port);
  vnc.state.sockets.at(-1)?.destroy();
  await dropped.close();
  await until(() => app.sessions() === 0, '桌面断开');
  assert.deepEqual(lines, [`127.0.0.1:${vnc.port} 对方断开了连接`]);
  const stopped = await openDesktop(app.port);
  await Promise.all([stopped.close(), app.close()]);
  assert.equal(lines.length, 1);
});
