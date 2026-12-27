import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

import { checkTarget, createScheduler, describeFetchError } from '../src/checker.ts';

async function getClosedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('checker: 真实 fetch 连接被拒绝端口返回「连接被拒绝」', async () => {
  const port = await getClosedPort();
  const res = await checkTarget({ url: `http://127.0.0.1:${port}/health` }, { timeoutMs: 3000 });
  assert.equal(res.ok, false);
  assert.equal(res.status, 0);
  assert.equal(res.error, '连接被拒绝');
});

test('checker: describeFetchError 沿 cause 与 AggregateError.errors 映射错误码', () => {
  const agg = new AggregateError([Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })], 'failed');
  const wrappedRefused = new TypeError('fetch failed', { cause: agg });
  assert.equal(describeFetchError(wrappedRefused), '连接被拒绝');

  const dnsErr = new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) });
  assert.equal(describeFetchError(dnsErr), '域名解析失败');

  const certErr = new TypeError('fetch failed', { cause: Object.assign(new Error('self signed'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) });
  assert.equal(describeFetchError(certErr), 'TLS 证书校验失败');

  const certPrefixErr = new TypeError('fetch failed', { cause: Object.assign(new Error('expired'), { code: 'CERT_HAS_EXPIRED' }) });
  assert.equal(describeFetchError(certPrefixErr), 'TLS 证书校验失败');

  const timeoutErr = new TypeError('fetch failed', { cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
  assert.equal(describeFetchError(timeoutErr), '请求超时');
});

test('checker: 每次检查都会取消响应体，防止套接字与内存泄漏', async () => {
  let cancelled = 0;
  const res = await checkTarget(
    { url: 'https://example.com/health' },
    {
      fetchImpl: async () => ({
        status: 200,
        body: {
          async cancel() {
            cancelled += 1;
          },
        },
      }),
    },
  );
  assert.equal(res.ok, true);
  assert.equal(cancelled, 1);
});

test('checker: start() 立即执行首次检查，且 recordCheck 异常不会触发 unhandledRejection', async () => {
  let checks = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  const fakeStore = {
    getState() {
      return { targets: [{ id: 't1', url: 'https://example.com' }] };
    },
    getTarget(id: string) {
      return id === 't1' ? { id: 't1', url: 'https://example.com' } : null;
    },
    async recordCheck() {
      checks += 1;
      throw new Error('disk full');
    },
  };

  const scheduler = createScheduler({
    store: fakeStore,
    intervalMs: 60_000,
    timeoutMs: 1_000,
    fetchImpl: async () => ({ status: 200, body: { cancel: async () => {} } }),
  });

  try {
    scheduler.start();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(checks, 1, 'start() 应立即触发首轮探测而非等待完整周期');
    assert.equal(unhandled.length, 0, 'checkAll 不应产生 unhandledRejection');
  } finally {
    scheduler.stop();
    process.off('unhandledRejection', onUnhandled);
  }
});
