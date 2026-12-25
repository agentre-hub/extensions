// 测试夹具：假 VNC 服务器，以及能慢读、能发坏帧的原始 WebSocket 客户端。

import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

import { createRemoteDesktop } from '../server.mjs';

export const ACCESS_KEY = 'test-access-key-0123456789abcdef';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, what, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await sleep(10);
  }
}

/** 从 socket 按字节数读取；数据留在 socket 里没读走，所以不读就是慢读者。 */
export function byteReader(socket) {
  socket.on('error', () => {});
  return {
    read(n) {
      if (n === 0) return Promise.resolve(Buffer.alloc(0));
      return new Promise((resolve, reject) => {
        const events = ['readable', 'end', 'close'];
        const settle = (fn, value) => {
          for (const ev of events) socket.off(ev, attempt);
          fn(value);
        };
        const attempt = () => {
          const got = socket.read(n);
          if (got?.length === n) settle(resolve, got);
          else if (got || socket.destroyed || socket.readableEnded) settle(reject, new Error('连接已关闭'));
        };
        for (const ev of events) socket.on(ev, attempt);
        attempt();
      });
    },
  };
}

/** 边写边等对方读，返回已经交出去的字节数。 */
export function writeAll(socket, data, chunkSize = 64 * 1024) {
  const progress = { sent: 0, done: null };
  progress.done = (async () => {
    for (let at = 0; at < data.length; at += chunkSize) {
      const chunk = data.subarray(at, at + chunkSize);
      await new Promise((resolve, reject) => {
        socket.write(chunk, (err) => (err ? reject(err) : resolve()));
      });
      progress.sent += chunk.length;
    }
  })();
  progress.done.catch(() => {});
  return progress;
}

const reverseBits = (b) => {
  let out = 0;
  for (let i = 0; i < 8; i++) if (b & (1 << i)) out |= 0x80 >> i;
  return out;
};

function expectedResponse(password, challenge) {
  const key = Buffer.alloc(8);
  Buffer.from(password).copy(key);
  const k = key.map(reverseBits);
  const cipher = crypto.createCipheriv('des-ede3-ecb', Buffer.concat([k, k, k]), null).setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const withReason = (text) => Buffer.concat([u32(Buffer.byteLength(text)), Buffer.from(text)]);

const serverInit = (width, height) => Buffer.concat([
  Buffer.from([width >> 8, width & 255, height >> 8, height & 255]),
  Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]),
  withReason('fake desktop'),
]);
export const SERVER_INIT = serverInit(1920, 1080);

/**
 * 假 VNC 服务器。types 是它提供的验证方式，password 不为空时按它核对应答；
 * session(socket, reader) 在握手走完后接管连接。
 */
export async function startFakeVnc({
  version = '003.008', types = [1], password = '', refuse = '', silent = false,
  dropAt = '', result, size = [1920, 1080], session = async () => {},
} = {}) {
  const state = { connections: 0, open: 0, clientVersion: '', chosen: 0, clientInit: null, sockets: [] };
  const server = net.createServer((socket) => {
    state.connections++;
    state.open++;
    state.sockets.push(socket);
    socket.on('close', () => { state.open--; });
    socket.setNoDelay(true);
    const reader = byteReader(socket);
    serve(socket, reader).catch(() => {});
  });

  async function serve(socket, reader) {
    if (silent) {
      await reader.read(1);
      return;
    }
    socket.write(`RFB ${version}\n`);
    const got = (await reader.read(12)).toString('latin1');
    state.clientVersion = got.slice(4, 11);
    const v33 = state.clientVersion === '003.003';
    const v38 = state.clientVersion === '003.008';
    if (dropAt === 'version') return void socket.destroy();
    if (refuse) {
      socket.end(Buffer.concat([v33 ? u32(0) : Buffer.from([0]), withReason(refuse)]));
      return;
    }
    if (v33) {
      state.chosen = types[0];
      socket.write(u32(types[0]));
    } else {
      socket.write(Buffer.from([types.length, ...types]));
      state.chosen = (await reader.read(1))[0];
    }
    let code = result ?? 0;
    if (state.chosen === 2) {
      const challenge = crypto.randomBytes(16);
      socket.write(challenge);
      const response = await reader.read(16);
      if (dropAt === 'response') return void socket.destroy();
      if (result === undefined) code = response.equals(expectedResponse(password, challenge)) ? 0 : 1;
    }
    if (state.chosen === 2 || v38) {
      if (code !== 0) {
        socket.end(v38 ? Buffer.concat([u32(code), withReason('nope')]) : u32(code));
        return;
      }
      socket.write(u32(0));
    }
    state.clientInit = await reader.read(1);
    socket.write(serverInit(...size));
    await session(socket, reader);
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    state,
    async close() {
      for (const s of state.sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** 起一个应用实例；env 覆盖默认设置，limits 用来缩短超时。 */
export function startApp(env = {}, limits = {}) {
  return createRemoteDesktop({
    AGENTRE_APP_ACCESS_KEY: ACCESS_KEY, PORT: '0', VNC_HOST: '127.0.0.1', VNC_PORT: '1', ...env,
  }, { log: () => {}, ...limits });
}

export function request(port, { method = 'GET', path = '/', headers = {}, key = ACCESS_KEY } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { ...(key === null ? {} : { 'X-Agentre-App-Access': key }), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

export function encodeFrame(opcode, payload = Buffer.alloc(0), { fin = true, masked = true, rsv = 0 } = {}) {
  const data = Buffer.from(payload);
  const size = data.length < 126 ? 0 : data.length < 65536 ? 2 : 8;
  const head = Buffer.alloc(2 + size);
  head[0] = (fin ? 0x80 : 0) | rsv | opcode;
  head[1] = (masked ? 0x80 : 0) | (size === 0 ? data.length : size === 2 ? 126 : 127);
  if (size === 2) head.writeUInt16BE(data.length, 2);
  if (size === 8) head.writeBigUInt64BE(BigInt(data.length), 2);
  if (!masked) return Buffer.concat([head, data]);
  const mask = crypto.randomBytes(4);
  for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, data]);
}

/** 发一次升级请求；没升级成功时 status 是拒绝码。 */
export async function openSocket(port, { path = '/ws', headers = {}, key = ACCESS_KEY } = {}) {
  const socket = net.connect(port, '127.0.0.1');
  const reader = byteReader(socket);
  const lines = [`GET ${path} HTTP/1.1`];
  const all = {
    Host: `127.0.0.1:${port}`, Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
    ...(key === null ? {} : { 'X-Agentre-App-Access': key }), ...headers,
  };
  for (const [k, v] of Object.entries(all)) if (v !== undefined) lines.push(`${k}: ${v}`);
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  let head = '';
  while (!head.endsWith('\r\n\r\n')) head += (await reader.read(1)).toString('latin1');
  const client = {
    socket, reader, head, status: Number(head.split(' ')[1]), opcodes: new Set(),
    buffered: Buffer.alloc(0), closed: null,
    send: (payload, opcode = 2, opts) => socket.write(encodeFrame(opcode, payload, opts)),
    async frame() {
      const [b0, b1] = await reader.read(2);
      let len = b1 & 0x7f;
      if (len === 126) len = (await reader.read(2)).readUInt16BE(0);
      else if (len === 127) len = Number((await reader.read(8)).readBigUInt64BE(0));
      return { opcode: b0 & 0x0f, fin: b0 >> 7, masked: b1 >> 7, payload: await reader.read(len) };
    },
    /** 收够 n 个数据字节；收到关闭帧就停。 */
    async read(n) {
      const parts = [client.buffered];
      let have = client.buffered.length;
      while (have < n) {
        const f = await client.frame();
        client.opcodes.add(f.opcode);
        if (f.opcode === 8) {
          client.closed = { code: f.payload.length ? f.payload.readUInt16BE(0) : 1005, reason: f.payload.subarray(2).toString() };
          throw new Error(`连接被关闭：${client.closed.code} ${client.closed.reason}`);
        }
        parts.push(f.payload);
        have += f.payload.length;
      }
      const data = Buffer.concat(parts);
      client.buffered = data.subarray(n);
      return data.subarray(0, n);
    },
    /** 读到关闭帧为止，回它一帧，返回 { code, reason, data }。 */
    async close() {
      const parts = [client.buffered];
      for (;;) {
        const f = await client.frame();
        if (f.opcode === 8) {
          socket.write(encodeFrame(8, f.payload.subarray(0, 2)));
          return { code: f.payload.readUInt16BE(0), reason: f.payload.subarray(2).toString(), data: Buffer.concat(parts) };
        }
        parts.push(f.payload);
      }
    },
  };
  return client;
}

/** 走完页面这一侧的握手，停在可以收发画面与输入的位置。 */
export async function openDesktop(port, opts) {
  const client = await openSocket(port, opts);
  if (client.status !== 101) throw new Error(`没有升级成功：${client.status}`);
  const version = (await client.read(12)).toString();
  client.send(version);
  const [count] = await client.read(1);
  client.offered = [...await client.read(count)];
  client.send([1]);
  client.result = (await client.read(4)).readUInt32BE(0);
  client.version = version;
  client.send([1]);
  client.serverInit = await client.read(SERVER_INIT.length);
  return client;
}
