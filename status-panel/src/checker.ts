// 定时探测：对每个监控目标执行 HTTP(S) 检查并写入历史记录。

import type { CheckRecord } from './store.ts';

const TIMEOUT_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ETIMEDOUT',
  'ABORT_ERR',
]);

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const RESET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);
const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** 抛出的错误及其 cause / errors 里的子错误；来自 fetch 实现，每一项都可能缺失。 */
interface ErrorNode {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  cause?: ErrorNode;
  errors?: ErrorNode[];
}

function collectErrorChain(root: unknown): ErrorNode[] {
  const nodes: ErrorNode[] = [];
  const seen = new Set<ErrorNode>();
  const queue = [root as ErrorNode | null | undefined];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    nodes.push(cur);
    if (cur.cause) queue.push(cur.cause);
    if (Array.isArray(cur.errors)) {
      for (const sub of cur.errors) queue.push(sub);
    }
  }
  return nodes;
}

/** 将 fetch / undici 异常（含 cause 链与 AggregateError.errors）映射为中文错误说明。 */
export function describeFetchError(err: unknown): string {
  const nodes = collectErrorChain(err);

  for (const node of nodes) {
    const code = typeof node.code === 'string' ? node.code.toUpperCase() : '';
    if (TIMEOUT_CODES.has(code)) return '请求超时';
    if (DNS_CODES.has(code)) return '域名解析失败';
    if (code === 'ECONNREFUSED') return '连接被拒绝';
    if (RESET_CODES.has(code)) return '连接被重置';
    if (code.startsWith('CERT_') || code.startsWith('ERR_TLS_') || TLS_CODES.has(code)) {
      return 'TLS 证书校验失败';
    }
  }

  for (const node of nodes) {
    const name = String(node.name || '');
    const msg = String(node.message || '');
    if (name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(msg)) {
      return '请求超时';
    }
    if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return '域名解析失败';
    if (/ECONNREFUSED/i.test(msg)) return '连接被拒绝';
    if (/ECONNRESET|socket hang up/i.test(msg)) return '连接被重置';
    if (/CERT|TLS|SSL/i.test(msg)) return 'TLS 证书校验失败';
  }

  return '网络请求失败';
}

/** 探测只用到响应里的这两项。 */
export type FetchImpl = (url: string, init: RequestInit) => Promise<{
  status?: number;
  body?: { cancel?: () => Promise<void> } | null;
}>;

interface CheckOptions {
  timeoutMs?: number;
  fetchImpl?: FetchImpl;
  now?: () => number;
}

/** 对单个目标执行一次 HTTP 探测。 */
export async function checkTarget(target: { url: string }, opts: CheckOptions = {}): Promise<CheckRecord> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const fetchImpl: FetchImpl = opts.fetchImpl || globalThis.fetch;
  const now = opts.now || (() => Date.now());

  const start = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const res = await fetchImpl(target.url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'user-agent': 'Agentre-Status-Panel/0.1',
      },
    });
    const latencyMs = Math.max(0, now() - start);
    const status = Number(res?.status || 0);
    // 主动释放响应体，避免 undici 连接池长期占用套接字与缓冲内存
    try {
      await res?.body?.cancel?.();
    } catch {
      // 忽略取消响应体时的次生错误
    }
    const ok = status >= 200 && status < 400;
    return {
      at: now(),
      ok,
      status,
      latencyMs,
      error: ok ? '' : `HTTP ${status}`,
    };
  } catch (err) {
    return {
      at: now(),
      ok: false,
      status: 0,
      latencyMs: Math.max(0, now() - start),
      error: describeFetchError(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 巡检用到的存储能力。 */
interface CheckStore {
  getState(): { targets: { id: string }[] };
  getTarget(id: string): { url: string } | null;
  recordCheck(id: string, result: CheckRecord): Promise<unknown>;
}

/** 创建定时巡检调度器。 */
export function createScheduler(opts: CheckOptions & { store: CheckStore; intervalMs: number }) {
  const { store, intervalMs, timeoutMs, fetchImpl, now } = opts;
  let timer: NodeJS.Timeout | null = null;
  let runningAll = false;

  async function checkOne(id: string) {
    const target = store.getTarget(id);
    if (!target) return null;
    const result = await checkTarget(target, { timeoutMs, fetchImpl, now });
    return store.recordCheck(id, result);
  }

  async function checkAll() {
    if (runningAll) return;
    runningAll = true;
    try {
      const ids = store.getState().targets.map((t) => t.id);
      await Promise.allSettled(ids.map((id) => checkOne(id)));
    } catch {
      // 后台定时巡检吞掉未预期异常，防止产生 unhandledRejection
    } finally {
      runningAll = false;
    }
  }

  function start() {
    if (timer) return;
    void checkAll();
    timer = setInterval(() => {
      void checkAll();
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    checkOne,
    checkAll,
  };
}
