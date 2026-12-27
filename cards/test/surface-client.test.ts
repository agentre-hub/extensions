import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SURFACE_PROTOCOL_VERSION,
  SurfaceProtocolError,
  createSurfaceClient,
  observeContentHeight,
} from '../src/surface-client.ts';
import type { SurfaceState } from '../src/surface-client.ts';

/** 页面发给宿主的消息。 */
interface Sent {
  jsonrpc: string;
  id?: string;
  method: string;
  params: Record<string, unknown>;
}

function createFakeEndpoint() {
  const sentToHost: Sent[] = [];
  const listeners = new Set<EventListenerOrEventListenerObject>();

  const hostWindow = {
    postMessage(data: Sent) {
      sentToHost.push(data);
    },
  };

  const pageWindow = {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (type === 'message') listeners.delete(fn);
    },
  };

  function deliverFromHost(data: object, source: object = hostWindow) {
    for (const fn of [...listeners]) {
      const event = Object.assign(new Event('message'), { data, source });
      if (typeof fn === 'function') fn(event);
      else fn.handleEvent(event);
    }
  }

  return { sentToHost, hostWindow, pageWindow, deliverFromHost, listeners };
}

test('surface-client: 握手、状态增量合并、请求应答与拒绝原因', async () => {
  const env = createFakeEndpoint();
  const client = createSurfaceClient({
    targetWindow: env.hostWindow,
    listenWindow: env.pageWindow,
  });

  const receivedStates: { state: SurfaceState; patch: Partial<SurfaceState> }[] = [];
  client.onState((state, patch) => {
    receivedStates.push({ state, patch });
  });

  const readyPromise = client.ready();
  assert.equal(env.sentToHost.length, 1);
  assert.equal(env.sentToHost[0].jsonrpc, '2.0');
  assert.equal(env.sentToHost[0].method, 'surface/ready');
  assert.deepEqual(env.sentToHost[0].params, { protocolVersion: SURFACE_PROTOCOL_VERSION });

  const initialState = {
    content: { text: '<card title="A">hi</card>', complete: false },
    theme: { colorScheme: 'light', tokens: { foreground: '#111' } },
    locale: 'zh-CN',
    layout: { displayMode: 'inline', width: 420 },
    interaction: { canSend: true },
    reply: null,
    config: {},
  };

  // 错误来源的消息必须被忽略
  env.deliverFromHost(
    { jsonrpc: '2.0', id: env.sentToHost[0].id, result: { protocolVersion: 99 } },
    {},
  );

  env.deliverFromHost({
    jsonrpc: '2.0',
    id: env.sentToHost[0].id,
    result: {
      protocolVersion: 1,
      draft: { qty: 3 },
      state: initialState,
    },
  });

  const readyRes = await readyPromise;
  assert.equal(readyRes.protocolVersion, 1);
  assert.deepEqual(readyRes.draft, { qty: 3 });
  assert.deepEqual(client.getState(), initialState);

  // 宿主增量推送 surface/state
  env.deliverFromHost({
    jsonrpc: '2.0',
    method: 'surface/state',
    params: {
      content: { text: '<card title="A">hi</card>', complete: true },
      theme: { colorScheme: 'dark', tokens: { foreground: '#eee' } },
    },
  });

  assert.equal(receivedStates.length, 1);
  assert.equal(client.getState()?.content.complete, true);
  assert.equal(client.getState()?.theme.colorScheme, 'dark');
  assert.equal(client.getState()?.locale, 'zh-CN');

  // 再次握手不重复请求，草稿照旧，状态是此刻最新的
  const sentBefore = env.sentToHost.length;
  const againPromise = client.ready();
  assert.equal(env.sentToHost.length, sentBefore);
  const again = await againPromise;
  assert.deepEqual(again.draft, { qty: 3 });
  assert.equal(again.state.content.complete, true);

  // 请求成功（surface/send）
  const sendPromise = client.send({ text: '确认', values: { qty: 3 } });
  const sendMsg = env.sentToHost[env.sentToHost.length - 1];
  assert.equal(sendMsg.method, 'surface/send');
  assert.deepEqual(sendMsg.params, { text: '确认', values: { qty: 3 } });
  env.deliverFromHost({ jsonrpc: '2.0', id: sendMsg.id, result: {} });
  await sendPromise;

  // 请求被拒时返回带 reason 的 SurfaceProtocolError
  const refusedPromise = client.send({ text: '再发', values: {} });
  const refusedMsg = env.sentToHost[env.sentToHost.length - 1];
  env.deliverFromHost({
    jsonrpc: '2.0',
    id: refusedMsg.id,
    error: { code: -32000, message: 'Already sent', data: { reason: 'already_sent' } },
  });
  await assert.rejects(
    refusedPromise,
    (err) => err instanceof SurfaceProtocolError && err.reason === 'already_sent' && err.message === 'Already sent',
  );

  // 其余方法：draft / openLink / requestDisplayMode / loadAsset / unrecognized / error
  const draftP = client.saveDraft({ qty: 5 });
  const draftMsg = env.sentToHost[env.sentToHost.length - 1];
  assert.equal(draftMsg.method, 'surface/draft');
  env.deliverFromHost({ jsonrpc: '2.0', id: draftMsg.id, result: {} });
  await draftP;

  const linkP = client.openLink('https://example.com');
  const linkMsg = env.sentToHost[env.sentToHost.length - 1];
  assert.equal(linkMsg.method, 'ui/open-link');
  env.deliverFromHost({ jsonrpc: '2.0', id: linkMsg.id, result: {} });
  await linkP;

  const expandP = client.requestDisplayMode('fullscreen');
  const expandMsg = env.sentToHost[env.sentToHost.length - 1];
  assert.equal(expandMsg.method, 'ui/request-display-mode');
  env.deliverFromHost({ jsonrpc: '2.0', id: expandMsg.id, result: { mode: 'fullscreen' } });
  assert.deepEqual(await expandP, { mode: 'fullscreen' });

  const buf = new Uint8Array([1, 2, 3]).buffer;
  const assetP = client.loadAsset('assets/engine.js');
  const assetMsg = env.sentToHost[env.sentToHost.length - 1];
  assert.equal(assetMsg.method, 'surface/asset');
  env.deliverFromHost({ jsonrpc: '2.0', id: assetMsg.id, result: { path: 'assets/engine.js', data: buf } });
  const asset = await assetP;
  assert.equal(asset.path, 'assets/engine.js');
  assert.equal(asset.data.byteLength, 3);

  client.reportUnrecognized();
  assert.equal(env.sentToHost[env.sentToHost.length - 1].method, 'surface/unrecognized');

  client.reportError('boom', 'runtime');
  assert.deepEqual(env.sentToHost[env.sentToHost.length - 1].params, { message: 'boom', phase: 'runtime' });

  // reportSize 去重
  const beforeSize = env.sentToHost.length;
  client.reportSize(200.2);
  client.reportSize(200.9);
  client.reportSize(201);
  assert.equal(env.sentToHost.length, beforeSize + 1);
  assert.deepEqual(env.sentToHost[env.sentToHost.length - 1].params, { height: 201 });

  // dispose 清理监听并拒绝在途请求
  const pendingP = client.openLink('https://example.com/2');
  client.dispose();
  assert.equal(env.listeners.size, 0);
  await assert.rejects(pendingP, (err) => err instanceof SurfaceProtocolError && err.reason === 'disposed');
});

test('observeContentHeight: 仅在高度变化时报告、支持暂停与重置、不产生循环', () => {
  const reported: number[] = [];
  const fakeClient = {
    reportSize(height: number) {
      reported.push(height);
    },
  };

  let currentHeight = 140;
  const el = {
    get scrollHeight() {
      return currentHeight;
    },
    get offsetHeight() {
      return currentHeight;
    },
    getBoundingClientRect() {
      return { height: currentHeight };
    },
  };

  let observerCb: (() => void) | null = null;
  const notifyResize = () => observerCb?.();
  class FakeResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      observerCb = () => cb([], this);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      observerCb = null;
    }
  }

  let paused = false;
  const handle = observeContentHeight(el as HTMLElement, fakeClient, {
    ResizeObserverImpl: FakeResizeObserver,
    schedule: (fn) => fn(),
    isPaused: () => paused,
  });

  assert.deepEqual(reported, [140]);
  // 相同高度重复触发不会重复上报
  notifyResize();
  notifyResize();
  assert.deepEqual(reported, [140]);

  // 高度变化时上报一次
  currentHeight = 260;
  notifyResize();
  notifyResize();
  assert.deepEqual(reported, [140, 260]);

  // 暂停期间不上报
  paused = true;
  currentHeight = 900;
  notifyResize();
  assert.deepEqual(reported, [140, 260]);

  // 恢复并 reset 后重新上报当前高度
  paused = false;
  currentHeight = 260;
  handle.reset();
  assert.deepEqual(reported, [140, 260, 260]);

  handle.disconnect();
  assert.equal(observerCb, null);
});
