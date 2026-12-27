// 夹在 noVNC 与 WebSocket 之间的一层：只看 noVNC 发出的消息，用来停下和恢复画面。
// noVNC 收完一帧就自动要下一帧，没有暂停的办法，所以在这里拦。

const HANDSHAKE_SENDS = 3; // 版本、安全方式、ClientInit
const FRAMEBUFFER_UPDATE_REQUEST = 3;
const CLIENT_CUT_TEXT = 6;
const ENABLE_CONTINUOUS_UPDATES = 150;
const CUT_TEXT_HEADER_BYTES = 8;

/** noVNC 每次交来的字节；它的发送缓冲区不会是共享内存。 */
type Bytes = Uint8Array<ArrayBuffer>;

/** noVNC 每条消息单独调用一次 send；只有长剪贴板会分成几次。 */
export class GatedChannel {
  #socket: WebSocket;
  #handshakeLeft = HANDSHAKE_SENDS;
  /** 一条长剪贴板消息还没发完的字节数，以及剩下的要不要拦。 */
  #textBytesLeft = 0;
  #dropText = false;
  #latinWouldGarble = false;
  #paused = false;
  /** 桌面的宽高，原样保留消息里的四个字节；没进入画面阶段时为 null。 */
  #size: Bytes | null = null;
  /** 服务器在主动推送画面，不用逐帧请求。 */
  #pushing = false;
  #pushedSize: Bytes | null = null;

  constructor(socket: WebSocket) {
    this.#socket = socket;
  }

  pause() {
    if (this.#paused) return;
    this.#paused = true;
    if (this.#pushing && this.#size) this.#push(false, this.#size);
  }

  /** 恢复画面，并要一整帧。 */
  resume() {
    if (!this.#paused) return;
    this.#paused = false;
    if (!this.#size) return;
    if (this.#pushing) this.#push(true, this.#size);
    this.#socket.send(Uint8Array.of(FRAMEBUFFER_UPDATE_REQUEST, 0, 0, 0, 0, 0, ...this.#size));
  }

  send(data: Bytes) {
    if (this.#allow(data)) this.#socket.send(data);
  }

  /**
   * 让 noVNC 用 send 发剪贴板文字。对方只认拉丁字母时 noVNC 会把其余字符换成问号，
   * 这种消息拦下不发，返回 false。
   */
  sendsText(text: string, send: () => void): boolean {
    this.#latinWouldGarble = /[^\u0000-\u00ff]/.test(text);
    this.#dropText = false;
    send();
    this.#latinWouldGarble = false;
    return !this.#dropText;
  }

  close(code?: number, reason?: string) {
    this.#socket.close(code, reason);
  }

  #push(on: boolean, size: Bytes) {
    this.#pushedSize = size;
    this.#socket.send(Uint8Array.of(ENABLE_CONTINUOUS_UPDATES, on ? 1 : 0, 0, 0, 0, 0, ...size));
  }

  #allow(data: Bytes): boolean {
    if (this.#handshakeLeft > 0) {
      this.#handshakeLeft--;
      return true;
    }
    if (this.#textBytesLeft > 0) {
      this.#textBytesLeft -= data.length;
      return !this.#dropText;
    }
    switch (data[0]) {
      case FRAMEBUFFER_UPDATE_REQUEST:
        this.#size = data.slice(6, 10);
        if (this.#paused) return false;
        if (!this.#pushing) return true;
        if (String(this.#size) !== String(this.#pushedSize)) this.#push(true, this.#size);
        return false;
      case ENABLE_CONTINUOUS_UPDATES:
        this.#size = data.slice(6, 10);
        this.#pushedSize = this.#size;
        this.#pushing = data[1] !== 0;
        return !this.#paused;
      case CLIENT_CUT_TEXT: {
        // 长度为负是支持任意文字的扩展格式。
        const length = new DataView(data.buffer, data.byteOffset).getInt32(4);
        this.#textBytesLeft = CUT_TEXT_HEADER_BYTES + Math.abs(length) - data.length;
        this.#dropText = length >= 0 && this.#latinWouldGarble;
        return !this.#dropText;
      }
      default:
        return true;
    }
  }

  // noVNC 要求通道带有下面这些成员。
  get readyState() { return this.#socket.readyState; }
  get protocol() { return this.#socket.protocol; }
  get binaryType() { return this.#socket.binaryType; }
  set binaryType(v) { this.#socket.binaryType = v; }
  get onopen() { return this.#socket.onopen; }
  set onopen(fn) { this.#socket.onopen = fn; }
  get onmessage() { return this.#socket.onmessage; }
  set onmessage(fn) { this.#socket.onmessage = fn; }
  get onerror() { return this.#socket.onerror; }
  set onerror(fn) { this.#socket.onerror = fn; }
  get onclose() { return this.#socket.onclose; }
  set onclose(fn) { this.#socket.onclose = fn; }
}
