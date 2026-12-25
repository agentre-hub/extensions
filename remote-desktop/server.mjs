// 远程桌面：在本机提供页面，并把页面的 WebSocket 接到设置里那台 VNC 服务器。

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeWithError, startSession } from './session.mjs';
import { acceptWebSocket, isWebSocketRequest } from './websocket.mjs';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const LISTEN_ADDRESS = '127.0.0.1';
const DEFAULT_VNC_PORT = '5900';
const FORBIDDEN_TEXT = '请从 Agentre 里打开远程桌面。\nOpen Remote Desktop from Agentre.\n';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const CSP = "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'";

const DEFAULT_LIMITS = {
  maxSessions: 16,
  // 从连接到走完验证，以及等页面走完握手，各自的时限。
  connectMs: 10_000,
  stallMs: 60_000,
  closeMs: 3_000,
};

const ERROR_TEXT = {
  unreachable: '连不上',
  auth_failed: '密码不对',
  unsupported_security: '不支持这种验证方式',
  disconnected: '对方断开了连接',
  password_required: '需要密码，但设置里没有填',
  protocol_error: '对方没有按 VNC 协议回应',
  rejected: '对方拒绝了连接',
};

/** 设置有问题，message 可以直接给用户看。 */
class SettingsError extends Error {}

function readPort(raw, name, min) {
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < min || port > 65535) {
    throw new SettingsError(`${name}要填 1–65535 之间的数字。`);
  }
  return port;
}

function readSettings(env) {
  const accessKey = env.AGENTRE_APP_ACCESS_KEY ?? '';
  if (accessKey === '') {
    throw new SettingsError('没有收到访问凭据（AGENTRE_APP_ACCESS_KEY）。请从 Agentre 里启动远程桌面；如果已经是这样，请更新 Agentre。');
  }
  const host = (env.VNC_HOST ?? '').trim();
  const isHostname = /^[A-Za-z0-9._-]+$/.test(host);
  if (!isHostname && net.isIP(host) === 0) {
    throw new SettingsError('VNC 地址只填主机名或 IP，不带协议和端口。');
  }
  return {
    accessKey: Buffer.from(accessKey),
    listenPort: readPort(env.PORT ?? '', 'PORT ', 0),
    target: {
      host,
      port: readPort((env.VNC_PORT || DEFAULT_VNC_PORT).trim(), 'VNC 端口', 1),
      password: env.VNC_PASSWORD ?? '',
    },
  };
}

// 启动时一次读进来，请求路径只用来查表，碰不到 public 以外的文件。
async function loadPages() {
  const pages = new Map();
  for (const entry of await fs.readdir(PUBLIC_DIR, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    const url = `/${path.relative(PUBLIC_DIR, full).split(path.sep).join('/')}`;
    const type = CONTENT_TYPES[path.extname(entry.name)] ?? 'application/octet-stream';
    pages.set(url === '/index.html' ? '/' : url, { type, body: await fs.readFile(full) });
  }
  return pages;
}

function pathOf(req) {
  try {
    return new URL(req.url, 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function reply(req, res, status, type, body) {
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': CSP,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function refuseUpgrade(socket, status, body = '') {
  socket.on('error', () => {});
  socket.end([
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}`, 'Connection: close', 'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`, '', body,
  ].join('\r\n'), () => socket.destroy());
}

// 转发会把同源的 Origin 改写成应用自己的地址，所以与 Host 比就能认出别的网页。
function isForeignOrigin(req) {
  const { origin, host } = req.headers;
  if (origin === undefined) return false;
  try {
    return new URL(origin).host !== host?.toLowerCase();
  } catch {
    return true;
  }
}

/**
 * 按环境变量里的设置启动。
 * @param {Record<string, string | undefined>} env
 * @param {Partial<typeof DEFAULT_LIMITS> & { log?: (line: string) => void }} [opts]
 */
export async function createRemoteDesktop(env, { log = (line) => process.stderr.write(`${line}\n`), ...overrides } = {}) {
  const { accessKey, listenPort, target } = readSettings(env);
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const pages = await loadPages();
  const sessions = new Set();

  const isAllowed = (req) => {
    const got = Buffer.from(req.headers['x-agentre-app-access'] ?? '');
    return got.length === accessKey.length && crypto.timingSafeEqual(got, accessKey);
  };

  const onRequest = (req, res) => {
    if (!isAllowed(req)) {
      reply(req, res, 403, 'text/plain; charset=utf-8', FORBIDDEN_TEXT);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      reply(req, res, 405, 'text/plain; charset=utf-8', '');
      return;
    }
    const pathname = pathOf(req);
    if (pathname === '/api/target') {
      reply(req, res, 200, 'application/json; charset=utf-8', JSON.stringify({ host: target.host, port: target.port }));
      return;
    }
    const page = pages.get(pathname);
    if (page) reply(req, res, 200, page.type, page.body);
    else reply(req, res, 404, 'text/plain; charset=utf-8', '');
  };

  const onUpgrade = (req, socket, head) => {
    if (!isAllowed(req) || isForeignOrigin(req)) {
      refuseUpgrade(socket, 403, FORBIDDEN_TEXT);
      return;
    }
    if (pathOf(req) !== '/ws') {
      refuseUpgrade(socket, 404);
      return;
    }
    if (!isWebSocketRequest(req)) {
      refuseUpgrade(socket, 400);
      return;
    }
    const ws = acceptWebSocket(req, socket, head);
    if (sessions.size >= limits.maxSessions) {
      closeWithError(ws, 'busy');
      ws.resume();
      const timer = setTimeout(() => ws.destroy(), limits.closeMs);
      ws.once('close', () => clearTimeout(timer));
      return;
    }
    const session = startSession(ws, target, {
      ...limits,
      onError: (err) => {
        const detail = err.cause?.code ?? err.methods?.join('、');
        log(`${target.host}:${target.port} ${ERROR_TEXT[err.code]}${detail ? `（${detail}）` : ''}`);
      },
    });
    sessions.add(session);
    ws.once('close', () => sessions.delete(session));
  };

  const server = http.createServer(onRequest);
  // Node 默认自己回 417，会绕过凭据检查。
  server.on('checkExpectation', onRequest);
  server.on('upgrade', onUpgrade);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, LISTEN_ADDRESS, resolve);
  });

  return {
    port: server.address().port,
    address: server.address().address,
    sessions: () => sessions.size,
    /** 所有连接在应用里还没交给系统的字节数。 */
    buffered: () => [...sessions].reduce((sum, s) => sum + s.bufferedBytes(), 0),
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      for (const session of sessions) session.stop();
      server.closeAllConnections();
      await closed;
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const app = await createRemoteDesktop(process.env);
    const shutdown = () => app.close().then(() => process.exit(0));
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (err) {
    process.stderr.write(`远程桌面没有启动：${err instanceof SettingsError || err.code ? err.message : err.stack}\n`);
    process.exit(1);
  }
}
