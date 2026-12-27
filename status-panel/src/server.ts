// 状态面板 HTTP 服务：监听 127.0.0.1:PORT，提供单页界面、JSON API、访客只读隔离与 CSRF 校验。

import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { errorInfo } from '../../lib/errors.ts';
import { createStateStore, toPublicState } from './store.ts';
import { createScheduler } from './checker.ts';
import type { FetchImpl } from './checker.ts';
import { createAgentController } from './agent.ts';
import type { AgrctlRunner } from './agent.ts';
import { RequestError } from './request-error.ts';
import { renderPageHtml } from './ui.ts';

const MAX_BODY_BYTES = 64 * 1024;
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function parsePositiveNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(n, max);
}

/**
 * 判断请求是否来自 Agentre 分享转发的访客。
 * 宿主始终注入 X-Agentre-Visitor 并剥离伪造头，因此只要该请求头存在即视为访客。
 */
export function isVisitorRequest(req: IncomingMessage): boolean {
  return Object.prototype.hasOwnProperty.call(req.headers, 'x-agentre-visitor')
    && req.headers['x-agentre-visitor'] !== undefined;
}

/** 校验写请求的 CSRF 防护：必须带 X-Requested-With，且若带 Origin/Referer 须与 Host 同源。 */
function verifyCsrf(req: IncomingMessage): string {
  const xrw = req.headers['x-requested-with'];
  if (!xrw || String(Array.isArray(xrw) ? xrw[0] : xrw).trim() === '') {
    return '缺少 X-Requested-With 请求头，已拒绝操作';
  }
  const host = String(req.headers.host || '').trim().toLowerCase();
  const origin = req.headers.origin ? String(req.headers.origin).trim() : '';
  const referer = req.headers.referer ? String(req.headers.referer).trim() : '';
  const sourceHeader = origin || referer;
  if (sourceHeader && host) {
    let parsed: URL;
    try {
      parsed = new URL(sourceHeader);
    } catch {
      return '来源地址不合法，已拒绝跨源请求';
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.host.toLowerCase() !== host) {
      return '检测到跨源请求，已拒绝操作';
    }
  }
  return '';
}

function sendJson(res: ServerResponse, statusCode: number, payload: object): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.writeHead(statusCode, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(html);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new RequestError('请求体过大', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown> | null;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new RequestError('请求体必须为 JSON 对象', 400));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new RequestError('请求体不是合法的 JSON', 400));
      }
    });
    req.on('error', reject);
  });
}

export interface AppServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  checkIntervalMs?: number;
  timeoutMs?: number;
  autoStartTimer?: boolean;
  fetchImpl?: FetchImpl;
  agrctlRunner?: AgrctlRunner;
  waitingPollMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
}

/** 创建并启动状态面板服务。 */
export async function createAppServer(opts: AppServerOptions = {}) {
  const host = opts.host || '127.0.0.1';
  const port = opts.port ?? Number(process.env.PORT || 3000);
  // 本文件在 dist/ 或 src/ 下，默认数据目录在应用根目录
  const dataDir = opts.dataDir || process.env.AGENTRE_APP_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.data');
  const intervalSeconds = opts.checkIntervalMs
    ? Math.max(1, Math.round(opts.checkIntervalMs / 1000))
    : parsePositiveNumber(process.env.CHECK_INTERVAL_SECONDS, 60, 5, 3600);
  const timeoutSeconds = opts.timeoutMs
    ? Math.max(1, Math.round(opts.timeoutMs / 1000))
    : parsePositiveNumber(process.env.TIMEOUT_SECONDS, 10, 1, 60);

  const store = await createStateStore({ dataDir, now: opts.now });
  const scheduler = createScheduler({
    store,
    intervalMs: opts.checkIntervalMs ?? intervalSeconds * 1000,
    timeoutMs: opts.timeoutMs ?? timeoutSeconds * 1000,
    fetchImpl: opts.fetchImpl,
    now: opts.now,
  });
  const agent = createAgentController({
    store,
    runner: opts.agrctlRunner,
    waitingPollMs: opts.waitingPollMs,
    initialBackoffMs: opts.initialBackoffMs,
    maxBackoffMs: opts.maxBackoffMs,
  });

  // 启动时恢复重启前仍在运行或等待中的排查跟随循环
  agent.resume();

  if (opts.autoStartTimer !== false) {
    scheduler.start();
  }

  function publicState(visitor: boolean) {
    return toPublicState(store.getState(), {
      visitor,
      intervalSeconds,
      timeoutSeconds,
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = parsedUrl.pathname;
      const visitor = isVisitorRequest(req);

      if (STATE_CHANGING_METHODS.has(method)) {
        if (visitor) {
          sendJson(res, 403, { error: '访客模式下只读，无法执行修改操作' });
          return;
        }
        const csrfErr = verifyCsrf(req);
        if (csrfErr) {
          sendJson(res, 403, { error: csrfErr });
          return;
        }
      }

      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && pathname === '/') {
        const nowMs = opts.now ? opts.now() : Date.now();
        sendHtml(res, 200, renderPageHtml(publicState(visitor), { nowMs }));
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, publicState(visitor));
        return;
      }

      if (method === 'POST' && pathname === '/api/targets') {
        const body = await readJsonBody(req);
        const created = await store.addTarget({ name: body.name, url: body.url });
        // 新增后立刻执行一次探测，让页面马上显示当前状态
        const checked = (await scheduler.checkOne(created.id)) || created;
        sendJson(res, 201, { target: checked });
        return;
      }

      if (method === 'POST' && pathname === '/api/check') {
        await scheduler.checkAll();
        sendJson(res, 200, publicState(false));
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const settings = await store.updateSettings({ agentName: body.agentName });
        sendJson(res, 200, { settings });
        return;
      }

      const targetMatch = pathname.match(/^\/api\/targets\/([^/]+)(?:\/(check|investigate|followup|stop))?$/);
      if (targetMatch) {
        const targetId = decodeURIComponent(targetMatch[1]);
        const sub = targetMatch[2] || '';

        if (method === 'DELETE' && !sub) {
          agent.cancel(targetId);
          const removed = await store.removeTarget(targetId);
          if (!removed) {
            sendJson(res, 404, { error: '找不到对应的监控目标' });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && sub === 'check') {
          const updated = await scheduler.checkOne(targetId);
          if (!updated) {
            sendJson(res, 404, { error: '找不到对应的监控目标' });
            return;
          }
          sendJson(res, 200, { target: updated });
          return;
        }

        if (method === 'POST' && sub === 'investigate') {
          const body = await readJsonBody(req);
          const investigation = await agent.investigate(targetId, {
            agentName: body.agentName,
            prompt: body.prompt,
          });
          sendJson(res, 202, { investigation });
          return;
        }

        if (method === 'POST' && sub === 'followup') {
          const body = await readJsonBody(req);
          const investigation = await agent.followUp(targetId, { text: body.text });
          sendJson(res, 202, { investigation });
          return;
        }

        if (method === 'POST' && sub === 'stop') {
          const investigation = await agent.stop(targetId);
          sendJson(res, 200, { investigation });
          return;
        }
      }

      sendJson(res, 404, { error: '未找到对应接口' });
    } catch (err) {
      const code = err instanceof RequestError ? err.statusCode : 400;
      sendJson(res, code, { error: errorInfo(err).message || '服务内部错误' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    server,
    port: actualPort,
    store,
    scheduler,
    agent,
    async close() {
      scheduler.stop();
      agent.dispose();
      await store.flush();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = await createAppServer();
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
