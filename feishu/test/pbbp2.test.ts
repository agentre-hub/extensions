import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  encodeFrame,
  decodeFrame,
  createFragmentAssembler,
} from '../src/pbbp2.ts';

test('pbbp2 Frame 编解码往返：支持 uint64、headers、bytes payload 与必填零值字段', () => {
  const payload = new TextEncoder().encode(JSON.stringify({ hello: '飞书' }));
  const frame = {
    SeqID: 18446744073709551610n,
    LogID: 9007199254740999n,
    service: 33554433,
    method: FRAME_METHOD_DATA,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'msg-1' },
      { key: 'sum', value: '1' },
      { key: 'seq', value: '0' },
    ],
    payload_encoding: 'utf8',
    payload_type: 'json',
    payload,
    LogIDNew: '202612140001',
  };

  const encoded = encodeFrame(frame);
  assert.ok(encoded instanceof Uint8Array);

  const decoded = decodeFrame(encoded);
  assert.equal(decoded.SeqID, frame.SeqID);
  assert.equal(decoded.LogID, frame.LogID);
  assert.equal(decoded.service, frame.service);
  assert.equal(decoded.method, FRAME_METHOD_DATA);
  assert.deepEqual(decoded.headers, frame.headers);
  assert.equal(decoded.payload_encoding, 'utf8');
  assert.equal(decoded.payload_type, 'json');
  assert.deepEqual(decoded.payload, payload);
  assert.equal(decoded.LogIDNew, '202612140001');

  // proto2 required 字段即使为 0 也必须写入（控制帧 ping 场景）
  const pingBytes = encodeFrame({
    SeqID: 0n,
    LogID: 0n,
    service: 123,
    method: FRAME_METHOD_CONTROL,
    headers: [{ key: 'type', value: 'ping' }],
  });
  const decodedPing = decodeFrame(pingBytes);
  assert.equal(decodedPing.SeqID, 0n);
  assert.equal(decodedPing.LogID, 0n);
  assert.equal(decodedPing.service, 123);
  assert.equal(decodedPing.method, FRAME_METHOD_CONTROL);
  assert.deepEqual(decodedPing.headers, [{ key: 'type', value: 'ping' }]);
});

test('pbbp2 解码器跳过未知字段而不报错', () => {
  const base = encodeFrame({
    SeqID: 1n,
    LogID: 2n,
    service: 3,
    method: FRAME_METHOD_CONTROL,
    headers: [],
  });
  // 追加未知字段 #15 (varint = 42) 与 #16 (tag 130 = 0x82 0x01, length-delimited "ab")
  const extra = new Uint8Array([
    (15 << 3) | 0, 42,
    0x82, 0x01, 2, 0x61, 0x62,
  ]);
  const combined = new Uint8Array(base.length + extra.length);
  combined.set(base, 0);
  combined.set(extra, base.length);

  const decoded = decodeFrame(combined);
  assert.equal(decoded.SeqID, 1n);
  assert.equal(decoded.service, 3);
});

test('createFragmentAssembler 支持乱序分片重组与非法分片元信息校验', () => {
  const assembler = createFragmentAssembler();
  const part0 = new TextEncoder().encode('{"a":');
  const part1 = new TextEncoder().encode('"飞书"}');

  // 乱序先到 seq=1
  assert.equal(assembler.push({ messageId: 'm1', sum: 2, seq: 1, data: part1 }), null);
  const full = assembler.push({ messageId: 'm1', sum: 2, seq: 0, data: part0 });
  assert.ok(full instanceof Uint8Array);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(full)), { a: '飞书' });

  // 单片直出
  const single = assembler.push({ messageId: 'm2', sum: 1, seq: 0, data: part0 });
  assert.deepEqual(single, part0);

  // 非法 seq / sum 抛错
  assert.throws(() => assembler.push({ messageId: 'm3', sum: 0, seq: 0, data: part0 }));
  assert.throws(() => assembler.push({ messageId: 'm3', sum: 2, seq: 2, data: part0 }));

  // 同 messageId 的 sum 不一致抛错
  assembler.push({ messageId: 'm4', sum: 2, seq: 0, data: part0 });
  assert.throws(() => assembler.push({ messageId: 'm4', sum: 3, seq: 1, data: part1 }));
});
