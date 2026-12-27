// WebSocket 服务端（RFC 6455），以 Duplex 的形式只收发二进制。载荷边到边往下传，
// 不等整条消息收齐，所以占用的内存与消息大小无关。

import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const MAX_CONTROL_BYTES = 125;
const MAX_HEADER_BYTES = 14;

const PROTOCOL_ERROR = 1002;
const UNSUPPORTED_DATA = 1003;

/** 请求是不是一次完整的 WebSocket 升级。 */
export function isWebSocketRequest(req: IncomingMessage): boolean {
  return req.method === 'GET'
    && req.headers.upgrade?.toLowerCase() === 'websocket'
    && req.headers['sec-websocket-version'] === '13'
    && /^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] ?? '');
}

/** 回 101，并把连接交给一个 WebSocketStream。 */
export function acceptWebSocket(req: IncomingMessage, socket: Socket, head: Buffer): WebSocketStream {
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new WebSocketStream(socket, head);
}

/**
 * 有数据等着发，却连续 ms 毫秒（最多两倍）一点都没发出去时调用 fn。
 * 不用 socket.setTimeout：它在空闲时触发过一次后，后面的写入不保证重新计时。
 */
export function watchStall(socket: Socket, ms: number, fn: () => void): void {
  let before = -1;
  const timer = setInterval(() => {
    const sent = socket.writableLength > 0 ? socket.bytesWritten - socket.writableLength : -1;
    if (sent !== -1 && sent === before) fn();
    before = sent;
  }, ms);
  socket.once('close', () => clearInterval(timer));
}

function frameHeader(opcode: number, length: number) {
  if (length < 126) return Buffer.from([0x80 | opcode, length]);
  if (length < 65536) return Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]);
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return header;
}

/** 正在接收的帧；control 攒控制帧的载荷，数据帧没有。 */
interface Frame { opcode: number; left: number; mask: Buffer; at: number; control: Buffer[] | null }

/**
 * 可读端是对方消息里的字节，可写端每次写入成为一帧。可读端结束表示对方不会再发，可写端结束表示
 * 我们已发出关闭帧；两者都到了就断开。
 *
 * 'leave' 在得知对方要走的当时触发，不等积压的数据被读完。
 */
export class WebSocketStream extends Duplex {
  #socket: Socket;
  #header = Buffer.alloc(MAX_HEADER_BYTES);
  #headerBytes = 0;
  #headerNeeded = 2;
  #frame: Frame | null = null;
  #inMessage = false;
  #left = false;
  #closeFrame: Buffer = Buffer.alloc(0);
  #latePong: Buffer | null = null;

  constructor(socket: Socket, head: Buffer) {
    super();
    this.#socket = socket;
    socket.setNoDelay(true);
    // 连接断了由 'close' 统一收尾，写失败不必再报一次。
    this.on('error', () => {});
    socket.on('error', () => {});
    socket.on('data', (chunk) => this.#receive(chunk));
    socket.on('drain', () => this.#pong(this.#latePong));
    socket.on('end', () => this.#leave());
    socket.on('close', () => {
      this.#leave();
      this.destroy();
    });
    if (head.length > 0) this.#receive(head);
  }

  /** 应用里还没交给系统的字节数。 */
  get bufferedBytes() {
    return this.readableLength + this.writableLength + this.#socket.readableLength + this.#socket.writableLength;
  }

  /** 见 watchStall。 */
  onStall(ms: number, fn: () => void) {
    watchStall(this.#socket, ms, fn);
  }

  /** 发完已写入的数据后关闭；reason 不超过 123 字节。 */
  close(code: number, reason = '') {
    if (this.writableEnded) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code);
    payload.write(reason, 2);
    this.#closeFrame = payload;
    this.end();
  }

  override _read() {
    this.#socket.resume();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (err?: Error | null) => void) {
    this.#send(OP_BINARY, chunk, done);
  }

  override _final(done: (err?: Error | null) => void) {
    this.#send(OP_CLOSE, this.#closeFrame, done);
  }

  override _destroy(err: Error | null, done: (err?: Error | null) => void) {
    if (this.writableFinished) this.#socket.end(() => this.#socket.destroy());
    else this.#socket.destroy();
    done(err);
  }

  #send(opcode: number, payload: Buffer, done?: (err?: Error | null) => void) {
    this.#socket.cork();
    this.#socket.write(frameHeader(opcode, payload.length));
    this.#socket.write(payload, done);
    this.#socket.uncork();
  }

  // 只回最近一次心跳（RFC 6455 5.5.3）：对方不收数据时，回应不能无限排队。
  #pong(payload: Buffer | null) {
    if (!payload || this.writableEnded) return;
    if (this.#socket.writableNeedDrain) {
      this.#latePong = payload;
      return;
    }
    this.#latePong = null;
    this.#send(OP_PONG, payload);
  }

  #leave() {
    if (this.#left) return;
    this.#left = true;
    this.push(null);
    this.emit('leave');
  }

  #reject(code: number) {
    this.close(code);
    this.#leave();
  }

  #receive(chunk: Buffer) {
    let hungry = true;
    let at = 0;
    while (at < chunk.length && !this.#left) {
      if (!this.#frame) {
        this.#header[this.#headerBytes++] = chunk[at++];
        this.#parseHeader();
        continue;
      }
      const frame = this.#frame;
      const piece = chunk.subarray(at, at + frame.left);
      at += piece.length;
      for (let i = 0; i < piece.length; i++) piece[i] ^= frame.mask[(frame.at + i) & 3];
      frame.at += piece.length;
      frame.left -= piece.length;
      if (frame.control) frame.control.push(piece);
      else hungry = this.push(piece);
      this.#finishFrame(frame);
    }
    if (!hungry) this.#socket.pause();
  }

  #parseHeader() {
    const h = this.#header;
    if (this.#headerBytes === 2) {
      const code = this.#checkHeader(h[0], h[1]);
      if (code) {
        this.#reject(code);
        return;
      }
      const size = h[1] & 0x7f;
      this.#headerNeeded = 6 + (size === 126 ? 2 : size === 127 ? 8 : 0);
    }
    if (this.#headerBytes < this.#headerNeeded || this.#headerNeeded === 2) return;

    const size = h[1] & 0x7f;
    const left = size === 126 ? h.readUInt16BE(2) : size === 127 ? Number(h.readBigUInt64BE(2)) : size;
    if (!Number.isSafeInteger(left)) {
      this.#reject(PROTOCOL_ERROR);
      return;
    }
    const opcode = h[0] & 0x0f;
    const mask = Buffer.from(h.subarray(this.#headerNeeded - 4, this.#headerNeeded));
    if (opcode < OP_CLOSE) this.#inMessage = (h[0] & 0x80) === 0;
    const frame: Frame = { opcode, left, mask, at: 0, control: opcode >= OP_CLOSE ? [] : null };
    this.#frame = frame;
    this.#headerBytes = 0;
    this.#headerNeeded = 2;
    this.#finishFrame(frame);
  }

  /** 返回要用来关闭连接的代码；帧头没问题时返回 0。 */
  #checkHeader(first: number, second: number) {
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    if ((first & 0x70) !== 0 || (second & 0x80) === 0) return PROTOCOL_ERROR;
    switch (opcode) {
      case OP_TEXT:
        return UNSUPPORTED_DATA;
      case OP_BINARY:
        return this.#inMessage ? PROTOCOL_ERROR : 0;
      case OP_CONTINUATION:
        return this.#inMessage ? 0 : PROTOCOL_ERROR;
      case OP_CLOSE:
      case OP_PING:
      case OP_PONG:
        return fin && (second & 0x7f) <= MAX_CONTROL_BYTES ? 0 : PROTOCOL_ERROR;
      default:
        return PROTOCOL_ERROR;
    }
  }

  #finishFrame({ opcode, left, control }: Frame) {
    if (left > 0) return;
    this.#frame = null;
    if (opcode === OP_PING) this.#pong(Buffer.concat(control ?? []));
    if (opcode === OP_CLOSE) {
      if (!this.writableEnded) this.#closeFrame = Buffer.concat(control ?? []).subarray(0, 2);
      this.#leave();
    }
  }
}
