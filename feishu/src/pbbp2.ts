// 飞书长连接协议（pbbp2）Frame/Header 极简 Protobuf 编解码器与分片重组器。
// 字段编号依据官方 github.com/larksuite/oapi-sdk-go (v3_main/ws/pbbp2.pb.go)：
// Header: 1=key(string), 2=value(string)
// Frame:  1=SeqID(uint64), 2=LogID(uint64), 3=service(int32), 4=method(int32),
//         5=headers(repeated Header), 6=payload_encoding(string), 7=payload_type(string),
//         8=payload(bytes), 9=LogIDNew(string)

export const FRAME_METHOD_CONTROL = 0;
export const FRAME_METHOD_DATA = 1;

export interface FrameHeader {
  key: string;
  value: string;
}

export interface Frame {
  SeqID: bigint;
  LogID: bigint;
  service: number;
  method: number;
  headers: FrameHeader[];
  payload_encoding: string;
  payload_type: string;
  payload: Uint8Array;
  LogIDNew: string;
}

/** 读取位置与可读范围的终点。 */
interface ReadState {
  pos: number;
  end: number;
}

interface FragmentEntry {
  parts: (Uint8Array | null)[];
  received: number;
  createdAt: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

function writeVarint(out: number[], value: bigint | number): void {
  let v = BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(value || 0));
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

function writeTag(out: number[], fieldNum: number, wireType: number): void {
  writeVarint(out, BigInt((fieldNum << 3) | wireType));
}

function writeBytesField(out: number[], fieldNum: number, bytes: Uint8Array): void {
  writeTag(out, fieldNum, 2);
  writeVarint(out, BigInt(bytes.length));
  for (let i = 0; i < bytes.length; i++) {
    out.push(bytes[i]);
  }
}

function writeStringField(out: number[], fieldNum: number, str: string): void {
  writeBytesField(out, fieldNum, textEncoder.encode(str));
}

function readVarint(buf: Uint8Array, state: ReadState): bigint {
  let result = 0n;
  let shift = 0n;
  while (state.pos < state.end) {
    const byte = buf[state.pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return result;
    }
    shift += 7n;
    if (shift > 63n) {
      throw new Error('protobuf varint 溢出');
    }
  }
  throw new Error('protobuf varint 意外截断');
}

function readLengthDelimited(buf: Uint8Array, state: ReadState): Uint8Array {
  const len = Number(readVarint(buf, state));
  if (!Number.isSafeInteger(len) || len < 0 || state.pos + len > state.end) {
    throw new Error('protobuf 长度字段越界');
  }
  const slice = buf.subarray(state.pos, state.pos + len);
  state.pos += len;
  return slice;
}

function skipField(buf: Uint8Array, state: ReadState, wireType: number): void {
  switch (wireType) {
    case 0:
      readVarint(buf, state);
      return;
    case 1:
      if (state.pos + 8 > state.end) throw new Error('protobuf fixed64 截断');
      state.pos += 8;
      return;
    case 2:
      readLengthDelimited(buf, state);
      return;
    case 5:
      if (state.pos + 4 > state.end) throw new Error('protobuf fixed32 截断');
      state.pos += 4;
      return;
    default:
      throw new Error(`不支持的 protobuf wireType: ${wireType}`);
  }
}

function decodeHeader(buf: Uint8Array): FrameHeader {
  const state = { pos: 0, end: buf.length };
  let key = '';
  let value = '';
  while (state.pos < state.end) {
    const tag = Number(readVarint(buf, state));
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    if (fieldNum === 1 && wireType === 2) {
      key = textDecoder.decode(readLengthDelimited(buf, state));
    } else if (fieldNum === 2 && wireType === 2) {
      value = textDecoder.decode(readLengthDelimited(buf, state));
    } else {
      skipField(buf, state, wireType);
    }
  }
  return { key, value };
}

function encodeHeader(header: FrameHeader): Uint8Array {
  const out: number[] = [];
  writeStringField(out, 1, String(header?.key ?? ''));
  writeStringField(out, 2, String(header?.value ?? ''));
  return new Uint8Array(out);
}

/** 编码 pbbp2 Frame。 */
export function encodeFrame(frame: Partial<Frame>): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  // proto2 required 字段即使为 0 也必须写入
  writeTag(out, 1, 0);
  writeVarint(out, frame.SeqID ?? 0n);

  writeTag(out, 2, 0);
  writeVarint(out, frame.LogID ?? 0n);

  writeTag(out, 3, 0);
  writeVarint(out, frame.service ?? 0);

  writeTag(out, 4, 0);
  writeVarint(out, frame.method ?? 0);

  if (Array.isArray(frame.headers)) {
    for (const h of frame.headers) {
      writeBytesField(out, 5, encodeHeader(h));
    }
  }
  if (frame.payload_encoding !== undefined && frame.payload_encoding !== '') {
    writeStringField(out, 6, String(frame.payload_encoding));
  }
  if (frame.payload_type !== undefined && frame.payload_type !== '') {
    writeStringField(out, 7, String(frame.payload_type));
  }
  if (frame.payload !== undefined && frame.payload !== null) {
    const bytes = frame.payload instanceof Uint8Array
      ? frame.payload
      : new Uint8Array(frame.payload);
    writeBytesField(out, 8, bytes);
  }
  if (frame.LogIDNew !== undefined && frame.LogIDNew !== '') {
    writeStringField(out, 9, String(frame.LogIDNew));
  }
  return new Uint8Array(out);
}

/** 解码 pbbp2 Frame。 */
export function decodeFrame(input: Uint8Array | ArrayBuffer): Frame {
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  const state = { pos: 0, end: buf.length };
  const frame: Frame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
    payload_encoding: '',
    payload_type: '',
    payload: new Uint8Array(0),
    LogIDNew: '',
  };

  while (state.pos < state.end) {
    const tag = Number(readVarint(buf, state));
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;

    switch (fieldNum) {
      case 1:
        if (wireType === 0) frame.SeqID = readVarint(buf, state);
        else skipField(buf, state, wireType);
        break;
      case 2:
        if (wireType === 0) frame.LogID = readVarint(buf, state);
        else skipField(buf, state, wireType);
        break;
      case 3:
        if (wireType === 0) frame.service = Number(BigInt.asIntN(32, readVarint(buf, state)));
        else skipField(buf, state, wireType);
        break;
      case 4:
        if (wireType === 0) frame.method = Number(BigInt.asIntN(32, readVarint(buf, state)));
        else skipField(buf, state, wireType);
        break;
      case 5:
        if (wireType === 2) frame.headers.push(decodeHeader(readLengthDelimited(buf, state)));
        else skipField(buf, state, wireType);
        break;
      case 6:
        if (wireType === 2) frame.payload_encoding = textDecoder.decode(readLengthDelimited(buf, state));
        else skipField(buf, state, wireType);
        break;
      case 7:
        if (wireType === 2) frame.payload_type = textDecoder.decode(readLengthDelimited(buf, state));
        else skipField(buf, state, wireType);
        break;
      case 8:
        if (wireType === 2) frame.payload = new Uint8Array(readLengthDelimited(buf, state));
        else skipField(buf, state, wireType);
        break;
      case 9:
        if (wireType === 2) frame.LogIDNew = textDecoder.decode(readLengthDelimited(buf, state));
        else skipField(buf, state, wireType);
        break;
      default:
        skipField(buf, state, wireType);
    }
  }
  return frame;
}

/** 读取 headers 列表为键值对象。 */
export function headersToMap(headers: FrameHeader[]): Record<string, string> {
  const map: Record<string, string> = {};
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (h && typeof h.key === 'string') {
        map[h.key] = String(h.value ?? '');
      }
    }
  }
  return map;
}

/** 飞书数据帧拆包重组器（按 message_id / sum / seq 拼接完整字节流）。 */
export function createFragmentAssembler(opts: { expireMs?: number } = {}) {
  const expireMs = opts.expireMs ?? 10000;
  const cache = new Map<string, FragmentEntry>();

  function sweepExpired(now: number): void {
    for (const [key, entry] of cache.entries()) {
      if (now - entry.createdAt > expireMs) {
        cache.delete(key);
      }
    }
  }

  return {
    push({ messageId, sum, seq, data }: {
      messageId: string;
      sum: number;
      seq: number;
      data: Uint8Array;
    }): Uint8Array | null {
      const total = Number(sum);
      const index = Number(seq);
      if (!Number.isInteger(total) || total <= 0 || !Number.isInteger(index) || index < 0 || index >= total) {
        throw new Error(`非法分片元信息（sum=${sum}, seq=${seq}）`);
      }
      const chunk = data instanceof Uint8Array ? data : new Uint8Array(data || 0);
      if (total === 1) {
        return chunk;
      }

      const key = String(messageId || '');
      const now = Date.now();
      sweepExpired(now);

      let entry = cache.get(key);
      if (!entry) {
        entry = { parts: new Array<Uint8Array | null>(total).fill(null), received: 0, createdAt: now };
        cache.set(key, entry);
      } else if (entry.parts.length !== total) {
        throw new Error(`分片总数不一致（expected=${entry.parts.length}, got=${total}）`);
      }

      if (entry.parts[index] === null) {
        entry.received += 1;
      }
      entry.parts[index] = chunk;

      if (entry.received < total) {
        return null;
      }

      cache.delete(key);
      // 收齐后每一片都已填上
      const parts = entry.parts as Uint8Array[];
      const totalLen = parts.reduce((acc, p) => acc + p.length, 0);
      const merged = new Uint8Array(totalLen);
      let offset = 0;
      for (const p of parts) {
        merged.set(p, offset);
        offset += p.length;
      }
      return merged;
    },

    clear(): void {
      cache.clear();
    },
  };
}
