// 一次画面连接：页面的 WebSocket 与 VNC 服务器的 TCP 之间原样转发字节。

import { connectVnc, DesktopError, readBytes } from './vnc.mjs';
import { watchStall } from './websocket.mjs';

const GOING_AWAY = 1001;
const PROTOCOL_ERROR = 1002;
const MAX_REASON_BYTES = 123;

// 页面按这些关闭码区分失败，说明见 README「页面接口」。
const CLOSE_CODES = {
  unreachable: 4001,
  auth_failed: 4002,
  unsupported_security: 4003,
  disconnected: 4004,
  password_required: 4005,
  protocol_error: 4006,
  rejected: 4007,
  busy: 4008,
};

/** 把失败告诉页面；验证方式名称太多时留下放得进关闭帧的那些。 */
export function closeWithError(ws, code, methods) {
  const reason = { error: code, methods: methods && [...methods] };
  let text = JSON.stringify(reason);
  while (Buffer.byteLength(text) > MAX_REASON_BYTES) {
    reason.methods.pop();
    text = JSON.stringify(reason);
  }
  ws.close(CLOSE_CODES[code], text);
}

// 验证已经替页面做完，这里固定说 3.8 与「无需验证」，两边实际版本不同也不影响后面的消息。
async function greetPage(ws) {
  const version = Buffer.from('RFB 003.008\n');
  ws.write(version);
  if (!(await readBytes(ws, version.length)).equals(version)) return false;
  ws.write(Buffer.from([1, 1]));
  if ((await readBytes(ws, 1))[0] !== 1) return false;
  ws.write(Buffer.alloc(4));
  return true;
}

/**
 * 接管一条 WebSocket，直到它关闭。
 * @param {import('./websocket.mjs').WebSocketStream} ws
 * @param {{ host: string, port: number, password: string }} target
 * @param {{ connectMs: number, stallMs: number, closeMs: number, onError: (err: DesktopError) => void }} opts
 */
export function startSession(ws, target, { connectMs, stallMs, closeMs, onError }) {
  const left = new AbortController();
  let vnc = null;
  let closing = false;

  // 两边都不再转发；给最后一段数据和关闭帧一点时间，到点强制断开。
  const finish = (close) => {
    if (closing) return;
    closing = true;
    const timer = setTimeout(() => {
      ws.destroy();
      vnc?.destroy();
    }, closeMs);
    ws.once('close', () => clearTimeout(timer));
    close();
    ws.unpipe();
    ws.resume();
    if (vnc) {
      vnc.unpipe();
      vnc.resume();
      vnc.end(() => vnc.destroy());
    }
  };
  const fail = (err) => {
    if (closing) return;
    onError(err);
    finish(() => closeWithError(ws, err.code, err.methods));
  };

  ws.once('leave', () => left.abort());
  ws.once('close', () => {
    finish(() => {});
  });

  const run = async () => {
    vnc = await connectVnc({ ...target, timeoutMs: connectMs, signal: left.signal });
    const patience = setTimeout(() => ws.destroy(), connectMs);
    try {
      if (!(await greetPage(ws))) {
        finish(() => ws.close(PROTOCOL_ERROR));
        return;
      }
    } finally {
      clearTimeout(patience);
    }
    const lost = () => fail(new DesktopError('disconnected'));
    if (vnc.destroyed) {
      lost();
      return;
    }
    vnc.once('end', lost);
    vnc.once('close', lost);
    // 一边不收数据时另一边也停读，那边断开了都不会知道，所以要有时限。
    watchStall(vnc, stallMs, lost);
    ws.onStall(stallMs, () => ws.destroy());
    ws.once('end', () => finish(() => ws.end()));
    vnc.pipe(ws, { end: false });
    ws.pipe(vnc, { end: false });
  };

  run().catch((err) => {
    if (left.signal.aborted) finish(() => ws.end());
    else fail(err);
  });

  return {
    stop: () => finish(() => ws.close(GOING_AWAY)),
    bufferedBytes: () => ws.bufferedBytes + (vnc ? vnc.readableLength + vnc.writableLength : 0),
  };
}
