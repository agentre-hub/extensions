// 连上 VNC 服务器并替页面走完验证；密码只在这里用到。

import crypto from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import type { Duplex } from 'node:stream';

const SECURITY_NONE = 1;
const SECURITY_VNC = 2;
const RESULT_FAILED = 1;
const KEEP_ALIVE_MS = 30_000;

// 只用来告诉用户对方要的是哪种验证；编号见 IANA 的 RFB Security Types。
const SECURITY_NAMES: Record<number, string> = {
  5: 'RA2', 6: 'RA2ne', 16: 'Tight', 17: 'UltraVNC', 18: 'TLS', 19: 'VeNCrypt', 20: 'SASL', 21: 'MD5',
  22: 'xvp', 30: 'Apple Remote Desktop', 33: 'Apple', 35: 'Apple', 36: 'Apple', 113: 'MS-Logon II', 129: 'RA2-256', 130: 'RA2ne-256',
};

/** VNC 服务器的地址；password 为空表示没有填。 */
export interface Target { host: string; port: number; password: string }

/** 页面能区分的失败，说明见 README「页面接口」；busy 是连上 VNC 之前就拒绝的。 */
export type FailureCode =
  | 'unreachable' | 'auth_failed' | 'unsupported_security' | 'disconnected'
  | 'password_required' | 'protocol_error' | 'rejected' | 'busy';

/** methods 只在验证方式不支持时有。 */
export class DesktopError extends Error {
  readonly code: FailureCode;
  readonly methods?: string[];

  constructor(code: FailureCode, { methods, cause }: { methods?: string[]; cause?: unknown } = {}) {
    super(code, { cause });
    this.code = code;
    this.methods = methods;
  }
}

/** 从流里取恰好 n 个字节，多到的留在流里；流提前结束时抛 disconnected。 */
export function readBytes(stream: Duplex, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const settle = (done: () => void) => {
      stream.off('readable', pull);
      stream.off('end', ended);
      stream.off('close', ended);
      stream.off('error', failed);
      done();
    };
    const pull = () => {
      const bytes: Buffer | null = stream.read(n);
      if (bytes?.length === n) settle(() => resolve(bytes));
      else if (bytes) ended();
    };
    const ended = () => settle(() => reject(new DesktopError('disconnected')));
    const failed = (err: Error) => settle(() => reject(err instanceof DesktopError ? err : new DesktopError('disconnected', { cause: err })));
    if (stream.destroyed || stream.readableEnded) {
      ended();
      return;
    }
    stream.on('readable', pull);
    stream.on('end', ended);
    stream.on('close', ended);
    stream.on('error', failed);
    pull();
  });
}

/**
 * VNC 的 DES：密钥每个字节的位序与标准相反。单 DES 在 OpenSSL 3 之后默认不可用，
 * 三把相同密钥的 3DES 与它等价。
 */
export function vncDes(key: Buffer, data: Buffer): Buffer {
  const k = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) {
    for (let bit = 0; bit < 8; bit++) {
      if (key[i] & (1 << bit)) k[i] |= 0x80 >> bit;
    }
  }
  const cipher = crypto.createCipheriv('des-ede3-ecb', Buffer.concat([k, k, k]), null).setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function answerChallenge(password: string, challenge: Buffer) {
  const key = Buffer.alloc(8);
  Buffer.from(password, 'utf8').copy(key);
  return vncDes(key, challenge);
}

// RFC 6143：3.7 与 3.8 以外的小版本按 3.3 处理；更高的版本按 3.8 与它说话。
function negotiateMinor(greeting: string): 0 | 3 | 7 | 8 {
  const m = /^RFB (\d{3})\.(\d{3})\n$/.exec(greeting);
  if (!m) return 0;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major > 3 || (major === 3 && minor >= 8)) return 8;
  if (major < 3 || minor < 3) return 0;
  return minor === 7 ? 7 : 3;
}

function pickSecurity(offered: number[], password: string) {
  if (offered.includes(SECURITY_NONE)) return SECURITY_NONE;
  if (!offered.includes(SECURITY_VNC)) {
    throw new DesktopError('unsupported_security', { methods: [...new Set(offered.map((t) => SECURITY_NAMES[t] ?? String(t)))] });
  }
  if (!password) throw new DesktopError('password_required');
  return SECURITY_VNC;
}

async function authenticate(socket: net.Socket, password: string) {
  const minor = negotiateMinor((await readBytes(socket, 12)).toString('latin1'));
  if (minor === 0) throw new DesktopError('protocol_error');
  socket.write(`RFB 003.00${minor}\n`);

  let offered: number[];
  if (minor === 3) {
    offered = [(await readBytes(socket, 4)).readUInt32BE(0)];
  } else {
    const [count] = await readBytes(socket, 1);
    offered = count === 0 ? [0] : [...await readBytes(socket, count)];
  }
  if (offered[0] === 0) throw new DesktopError('rejected');
  const security = pickSecurity(offered, password);
  if (minor > 3) socket.write(Buffer.from([security]));

  if (security === SECURITY_VNC) socket.write(answerChallenge(password, await readBytes(socket, 16)));
  // 无密码时只有 3.8 会回一个结果。
  if (security === SECURITY_VNC || minor === 8) {
    const result = (await readBytes(socket, 4)).readUInt32BE(0);
    if (result !== 0) {
      throw new DesktopError(security === SECURITY_VNC && result === RESULT_FAILED ? 'auth_failed' : 'rejected');
    }
  }
}

/** 连接并完成验证，返回停在 ClientInit 之前的 socket；失败抛 DesktopError，socket 已销毁。 */
export async function connectVnc(
  { host, port, password }: Target,
  { timeoutMs, signal }: { timeoutMs: number; signal: AbortSignal },
): Promise<net.Socket> {
  const socket = net.connect({ host, port, noDelay: true, keepAlive: true, keepAliveInitialDelay: KEEP_ALIVE_MS });
  socket.on('error', () => {});
  const abort = () => socket.destroy(new DesktopError('disconnected'));
  const timer = setTimeout(() => {
    socket.destroy(new DesktopError(socket.connecting ? 'unreachable' : 'protocol_error'));
  }, timeoutMs);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    await once(socket, 'connect').catch((err) => {
      throw err instanceof DesktopError ? err : new DesktopError('unreachable', { cause: err });
    });
    await authenticate(socket, password);
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
