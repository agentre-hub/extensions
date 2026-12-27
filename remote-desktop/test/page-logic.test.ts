// 页面里不需要浏览器的那部分逻辑；真浏览器里的行为见 browser.test.ts。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { GatedChannel } from '../src/web/channel.ts';
import { createClipboardSync, decodeRemoteText } from '../src/web/clipboard-sync.ts';
import { connectHost } from '../src/web/host.ts';
import { COMBOS, pressCombo, typeText } from '../src/web/keys.ts';
import { Backoff, describeLoss } from '../src/web/loss.ts';
import { MESSAGES, pickLocale } from '../src/web/messages.ts';

// ---------- 画面请求的闸门 ----------

const request = (incremental: boolean, w = 800, h = 600) => Uint8Array.of(3, incremental ? 1 : 0, 0, 0, 0, 0, w >> 8, w & 255, h >> 8, h & 255);
const continuous = (on: boolean, w = 800, h = 600) => Uint8Array.of(150, on ? 1 : 0, 0, 0, 0, 0, w >> 8, w & 255, h >> 8, h & 255);
const key = Uint8Array.of(4, 1, 0, 0, 0, 0, 0, 97);

function channel({ greeted = true } = {}) {
  const sent: number[][] = [];
  const socket: Partial<WebSocket> = { send: (d) => { sent.push([...d as Uint8Array]); }, close() {}, readyState: 1, protocol: '' };
  const gate = new GatedChannel(socket as WebSocket);
  if (greeted) {
    gate.send(new TextEncoder().encode('RFB 003.008\n'));
    gate.send(Uint8Array.of(1));
    gate.send(Uint8Array.of(1));
    sent.length = 0;
  }
  return { gate, sent };
}

test('闸门：平时原样放行；停下后不再要画面，输入照发；恢复时要一整帧', () => {
  const { gate, sent } = channel();
  gate.send(request(false));
  gate.send(request(true));
  gate.pause();
  gate.send(request(true));
  gate.send(key);
  assert.deepEqual(sent, [[...request(false)], [...request(true)], [...key]]);
  sent.length = 0;
  gate.resume();
  assert.deepEqual(sent, [[...request(false)]]);
  gate.resume();
  assert.equal(sent.length, 1, '没停过就不用再要');
});

test('闸门：握手阶段的字节不当成消息；停着时完成握手，恢复才要第一帧', () => {
  const { gate, sent } = channel({ greeted: false });
  gate.pause();
  gate.send(new TextEncoder().encode('RFB 003.008\n'));
  gate.send(Uint8Array.of(3));
  gate.send(Uint8Array.of(3));
  assert.equal(sent.length, 3);
  gate.send(request(false, 1024, 768));
  assert.equal(sent.length, 3);
  gate.resume();
  assert.deepEqual(sent[3], [...request(false, 1024, 768)]);
});

test('闸门：服务器主动推送画面时，停下要叫停推送，恢复再打开', () => {
  const { gate, sent } = channel();
  gate.send(request(false));
  gate.send(continuous(true));
  sent.length = 0;
  gate.pause();
  assert.deepEqual(sent, [[...continuous(false)]]);
  sent.length = 0;
  gate.resume();
  assert.deepEqual(sent, [[...continuous(true)], [...request(false)]]);
  sent.length = 0;
  // noVNC 收到「推送已停」后会退回逐帧请求；推送开着时这些请求是多余的
  gate.send(request(true));
  assert.deepEqual(sent, []);
  // 但桌面尺寸变了要重新圈定推送范围
  gate.send(request(true, 1024, 768));
  assert.deepEqual(sent, [[...continuous(true, 1024, 768)]]);
});

test('闸门：停着时开启的推送留到恢复再开', () => {
  const { gate, sent } = channel();
  gate.send(request(false));
  sent.length = 0;
  gate.pause();
  gate.send(continuous(true, 640, 480));
  assert.deepEqual(sent, []);
  gate.resume();
  assert.deepEqual(sent, [[...continuous(true, 640, 480)], [...request(false, 640, 480)]]);
});

test('闸门：长剪贴板分几次发出，后续内容里像消息头的字节照样放行', () => {
  const { gate, sent } = channel();
  gate.pause();
  const text = new Uint8Array(20).fill(3);
  const head = Uint8Array.of(6, 0, 0, 0, 0, 0, 0, 20);
  gate.send(new Uint8Array([...head, ...text.subarray(0, 10)]));
  gate.send(text.subarray(10));
  gate.send(request(true));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], [...text.subarray(10)]);
});

test('闸门：桌面只认拉丁字母时，其余文字整条拦下，不发问号过去', () => {
  const { gate, sent } = channel();
  const legacy = Uint8Array.of(6, 0, 0, 0, 0, 0, 0, 12, 63, 63);
  const notify = Uint8Array.of(6, 0, 0, 0, 0xff, 0xff, 0xff, 0xfc, 0x08, 0, 0, 1);
  assert.equal(gate.sendsText('hi', () => gate.send(Uint8Array.of(6, 0, 0, 0, 0, 0, 0, 2, 104, 105))), true);
  assert.equal(sent.length, 1);
  sent.length = 0;
  // 分几次发出的也整条拦下，后面的消息照旧
  assert.equal(gate.sendsText('中文', () => { gate.send(legacy); gate.send(new Uint8Array(10).fill(63)); }), false);
  gate.send(key);
  assert.deepEqual(sent, [[...key]]);
  sent.length = 0;
  assert.equal(gate.sendsText('中文', () => gate.send(notify)), true);
  assert.deepEqual(sent, [[...notify]]);
});

// ---------- 断线 ----------

test('断线原因：能自愈的重连，要用户处理的不重连', () => {
  const close = (code: number, body: object) => describeLoss({ code, reason: JSON.stringify(body) } as CloseEvent);
  for (const [code, error] of [[4001, 'unreachable'], [4004, 'disconnected'], [4008, 'busy']] as const) {
    assert.deepEqual(close(code, { error }), { error, methods: [], retry: true });
  }
  for (const [code, error] of [[4002, 'auth_failed'], [4005, 'password_required'], [4006, 'protocol_error'], [4007, 'rejected']] as const) {
    assert.deepEqual(close(code, { error }), { error, methods: [], retry: false });
  }
  assert.deepEqual(close(4003, { error: 'unsupported_security', methods: ['VeNCrypt'] }), { error: 'unsupported_security', methods: ['VeNCrypt'], retry: false });
  for (const event of [{ code: 1006, reason: '' }, { code: 1001, reason: '' }, { code: 4999, reason: 'not json' }, { code: 4998, reason: '{"error":"__proto__"}' }]) {
    assert.deepEqual(describeLoss(event), { error: 'lost', methods: [], retry: true });
  }
});

test('重连间隔翻倍到 30 秒封顶；稳定连上一阵才从头算', () => {
  let now = 0;
  const backoff = new Backoff(() => now);
  assert.deepEqual(Array.from({ length: 8 }, () => backoff.next()), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  backoff.connected();
  now += 2000;
  assert.equal(backoff.next(), 30000, '刚连上又断，不能变成每秒重试');
  backoff.connected();
  now += 10_000;
  assert.equal(backoff.next(), 1000);
  backoff.reset();
  assert.equal(backoff.next(), 1000);
});

// ---------- 按键 ----------

test('组合键：按顺序按下，反序松开，且每个键都松开', () => {
  for (const combo of COMBOS) {
    const log: [keysym: number, code: string, down: boolean][] = [];
    pressCombo((...event) => { log.push(event); }, combo.keys);
    const downs = log.filter((e) => e[2]).map((e) => e[0]);
    const ups = log.filter((e) => !e[2]).map((e) => e[0]);
    assert.deepEqual(downs, combo.keys.map((k) => k[0]), combo.label);
    assert.deepEqual(ups, [...downs].reverse(), combo.label);
    assert.ok(log.every((e) => typeof e[1] === 'string' && e[1] !== ''));
  }
  const labels = COMBOS.map((c) => c.label);
  for (const needed of ['Ctrl+Alt+Del', 'Alt+Tab', 'Win', 'Shift+Esc']) assert.ok(labels.includes(needed), needed);
});

test('当作键盘输入：中文与表情按字符发，换行是回车；中途失效就停', async () => {
  const typed: number[] = [];
  const sendKey = (keysym: number) => { typed.push(keysym); };
  assert.equal(await typeText('aÿ中😀\r\n\t', { sendKey, pause: async () => {}, isActive: () => true }), true);
  assert.deepEqual(typed, [0x61, 0xff, 0x01004e2d, 0x0101f600, 0xff0d, 0xff09]);
  typed.length = 0;
  assert.equal(await typeText('abc', { sendKey, pause: async () => {}, isActive: () => typed.length < 2 }), false);
  assert.equal(typed.length, 2);
});

// ---------- 剪贴板同步 ----------

function sync(clipboard: Parameters<typeof createClipboardSync>[0]['clipboard']) {
  const log = { sent: [] as string[], blocked: 0 };
  const it = createClipboardSync({ clipboard, send: (t) => log.sent.push(t) > 0, onBlocked: () => { log.blocked++; } });
  return { it, log };
}

test('远端用旧消息送来的 UTF-8 能还原，真正的拉丁文字不动', () => {
  const latin1 = (text: string) => Buffer.from(text, 'utf8').toString('latin1');
  assert.equal(decodeRemoteText(latin1('远端复制 copied')), '远端复制 copied');
  for (const text of ['plain', 'café', 'Ä', '已经是中文', '']) assert.equal(decodeRemoteText(text), text);
});

test('剪贴板同步默认关：既不读本机，也不写本机', async () => {
  const touched: string[] = [];
  const { it, log } = sync({ readText: async () => { touched.push('read'); return 'secret'; }, writeText: async (t) => { touched.push(t); } });
  assert.equal(it.enabled, false);
  await it.pictureFocused();
  await it.remoteCopied('from remote');
  assert.deepEqual([touched, log.sent], [[], []]);
});

test('剪贴板同步开着：回到画面时把新内容发过去，远端复制的写进本机，不来回倒', async () => {
  let local = 'one';
  const { it, log } = sync({ readText: async () => local, writeText: async (t) => { local = t; } });
  assert.equal(await it.enable(), true);
  assert.deepEqual(log.sent, ['one']);
  await it.pictureFocused();
  assert.deepEqual(log.sent, ['one'], '没变就不发');
  local = 'two';
  await it.pictureFocused();
  assert.deepEqual(log.sent, ['one', 'two']);
  await it.remoteCopied('three');
  assert.equal(local, 'three');
  await it.pictureFocused();
  assert.deepEqual(log.sent, ['one', 'two'], '远端来的不再发回去');
  it.disable();
  local = 'private';
  await it.pictureFocused();
  assert.deepEqual(log.sent, ['one', 'two']);
});

test('浏览器不给剪贴板：开不起来；中途收回权限就关掉并告知', async () => {
  for (const clipboard of [undefined, {}, { readText: async () => { throw new Error('denied'); }, writeText: async () => {} }]) {
    const { it, log } = sync(clipboard);
    assert.equal(await it.enable(), false);
    assert.equal(it.enabled, false);
    assert.deepEqual(log.sent, []);
  }
  let allowed = true;
  const { it, log } = sync({ readText: async () => { if (!allowed) throw new Error('denied'); return ''; }, writeText: async () => {} });
  assert.equal(await it.enable(), true);
  assert.deepEqual(log.sent, [], '空剪贴板不发');
  allowed = false;
  await it.pictureFocused();
  assert.deepEqual([it.enabled, log.blocked], [false, 1]);
});

test('关掉同步时，已经在读的那一次也不发', async () => {
  let finish = (_text: string) => {};
  const { it, log } = sync({ readText: () => new Promise((r) => { finish = r; }), writeText: async () => {} });
  const enabling = it.enable();
  finish('first');
  await enabling;
  const reading = it.pictureFocused();
  it.disable();
  finish('late');
  await reading;
  assert.deepEqual(log.sent, ['first']);
});

test('等浏览器授权时又关掉：授权下来也不开、不读出去', async () => {
  let grant = (_text: string) => {};
  const { it, log } = sync({ readText: () => new Promise((r) => { grant = r; }), writeText: async () => {} });
  const enabling = it.enable();
  it.disable();
  grant('secret');
  await enabling;
  assert.deepEqual([it.enabled, log.sent], [false, []]);
});

test('此刻发不出去（断线、只看）的内容不算已经一致，能发时补上', async () => {
  const sent: string[] = [];
  let live = false;
  const it = createClipboardSync({
    clipboard: { readText: async () => 'local', writeText: async () => {} },
    send: (text) => live && sent.push(text) > 0,
    onBlocked: () => {},
  });
  await it.enable();
  live = true;
  await it.pictureFocused();
  await it.pictureFocused();
  assert.deepEqual(sent, ['local']);
});

// ---------- 宿主消息 ----------

function fakeWindow(embedded: boolean) {
  const posted: unknown[][] = [];
  const listeners: ((event: { data: unknown; source: unknown }) => void)[] = [];
  const win = {
    parent: null as unknown,
    addEventListener: (type: string, fn: typeof listeners[number]) => { if (type === 'message') listeners.push(fn); },
  };
  win.parent = embedded ? { postMessage: (...message: unknown[]) => posted.push(message) } : win;
  const deliver = (data: unknown, source = win.parent) => { for (const fn of listeners) fn({ data, source }); };
  return { win: win as unknown as Window, deliver, posted };
}

test('宿主：只听上一层窗口发来的约定消息', () => {
  const { win, deliver, posted } = fakeWindow(true);
  const seen: unknown[] = [];
  const host = connectHost(win);
  host.subscribe({ onContext: (c) => seen.push(c), onVisible: (v) => seen.push(v) });
  const context = { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'dark', locale: 'zh-CN', agentreCss: '--primary: red' } };
  deliver(context, {});
  deliver({ ...context, jsonrpc: '1.0' });
  deliver(null);
  deliver('x');
  deliver({ jsonrpc: '2.0', method: 'panel/visibility', params: { visible: 'no' } });
  deliver({ jsonrpc: '2.0', method: 'something/else', params: {} });
  assert.deepEqual(seen, []);
  deliver(context);
  deliver({ jsonrpc: '2.0', method: 'panel/visibility', params: { visible: false } });
  assert.deepEqual(seen, [{ theme: 'dark', locale: 'zh-CN', css: '--primary: red' }, false]);
  assert.equal(host.embedded, true);
  host.releaseFocus();
  assert.deepEqual(posted, [[{ jsonrpc: '2.0', method: 'panel/release-focus' }, '*']]);
});

test('宿主：页面准备好之前到的消息，只补最新的', () => {
  const { win, deliver } = fakeWindow(true);
  const host = connectHost(win);
  for (const visible of [true, false]) deliver({ jsonrpc: '2.0', method: 'panel/visibility', params: { visible } });
  const seen: unknown[] = [];
  host.subscribe({ onContext: () => seen.push('context'), onVisible: (v) => seen.push(v) });
  assert.deepEqual(seen, [false]);
});

test('没有宿主：不发消息', () => {
  const { win, posted } = fakeWindow(false);
  const host = connectHost(win);
  assert.equal(host.embedded, false);
  host.releaseFocus();
  assert.deepEqual(posted, []);
});

// ---------- 文案 ----------

test('中英文文案齐全，页面用到的都有', () => {
  const zh = MESSAGES['zh-CN'];
  const { en } = MESSAGES;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const [name, text] of [...Object.entries(zh), ...Object.entries(en)]) assert.ok(text.trim(), name);
  for (const [name, text] of Object.entries(en)) assert.doesNotMatch(text, /[\u4e00-\u9fff]/, name);
  const used = [...fs.readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8').matchAll(/data-(?:text|label)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(used.length > 10);
  for (const name of used) assert.ok(name in zh, name);
  const errors = ['unreachable', 'auth_failed', 'unsupported_security', 'disconnected', 'password_required', 'protocol_error', 'rejected', 'busy', 'lost'];
  for (const error of errors) assert.ok(`error.${error}` in zh, error);
});

test('语言：中文地区都用中文，其余用英文', () => {
  assert.deepEqual(['zh-CN', 'zh', 'zh-Hant-TW', 'en', 'fr-FR', '', undefined].map(pickLocale), ['zh-CN', 'zh-CN', 'zh-CN', 'en', 'en', 'en', 'en']);
});
