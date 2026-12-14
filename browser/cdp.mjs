// 零依赖 Chrome DevTools Protocol WebSocket 客户端与会话管理。

import crypto from "node:crypto";
import http from "node:http";
import { formatConnectionGuide, readDevToolsActivePort, resolveChromeUserDataDir } from "./profile.mjs";
import { createBrowserTools } from "./tools.mjs";

export { resolveChromeUserDataDir };

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_TIMEOUT_MS = 15_000;
// 首次连接时 Chrome 会弹出授权框，要留出用户点「允许」的时间。
const CONNECT_TIMEOUT_MS = 60_000;
const MAX_CONSOLE_ENTRIES = 200;
// 禁止网络抓包、Cookie 与浏览器存储域，避免泄露用户凭据。
const FORBIDDEN_DOMAINS = ["Network.", "Storage.", "DOMStorage.", "IndexedDB.", "CacheStorage."];

function encodeMaskedFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = data.length;
  const header = Buffer.alloc(len < 126 ? 2 : len < 65536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (len < 126) header[1] = 0x80 | len;
  else if (len < 65536) { header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
  else { header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function attachFrameParser(socket, onText, onClose) {
  let buf = Buffer.alloc(0);
  let frags = [];
  let closed = false;
  const finish = () => { if (!closed) { closed = true; onClose(); } };
  const feed = (chunk) => {
    if (!chunk?.length) return;
    buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(off + maskLen + len);
      if (opcode === 0x8) {
        if (!socket.destroyed) socket.end(encodeMaskedFrame(Buffer.alloc(0), 0x8));
        return finish();
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) socket.write(encodeMaskedFrame(payload, 0xa));
      } else if (opcode === 0x1 || opcode === 0x0) {
        frags.push(payload);
        if (fin) {
          const full = frags.length === 1 ? frags[0] : Buffer.concat(frags);
          frags = [];
          onText(full.toString("utf8"));
        }
      }
    }
  };
  socket.on("data", feed);
  socket.on("close", finish);
  socket.on("error", finish);
  return { feed };
}

function openHttpWebSocket({ port, wsPath, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    let settled = false;
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: wsPath,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" },
    });
    const fail = (kind) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(formatConnectionGuide(kind)));
    };
    const timer = setTimeout(() => { req.destroy(); fail("TIMEOUT"); }, timeoutMs);
    timer.unref?.();
    req.on("response", (res) => { res.resume(); fail(res.statusCode === 403 ? "DENIED" : "UNKNOWN"); });
    req.on("error", (err) => fail(err?.code === "ECONNREFUSED" || err?.code === "ECONNRESET" ? "REFUSED" : "UNKNOWN"));
    req.on("upgrade", (res, socket, head) => {
      if (settled || res.headers["sec-websocket-accept"] !== expectedAccept) { socket.destroy(); return fail("UNKNOWN"); }
      settled = true;
      clearTimeout(timer);
      socket.setNoDelay(true);
      let onMsg = () => {};
      let onCls = () => {};
      const parser = attachFrameParser(socket, (t) => onMsg(t), () => onCls());
      if (head?.length) parser.feed(head);
      resolve({
        send: (text) => { if (socket.destroyed) throw new Error("CDP 连接已断开"); socket.write(encodeMaskedFrame(text, 0x1)); },
        // 发送关闭帧后正常半关闭并 unref，避免发出 TCP RST 也不阻止进程退出。
        close: () => { if (!socket.destroyed) { try { socket.end(encodeMaskedFrame(Buffer.alloc(0), 0x8)); } catch {} socket.unref?.(); } },
        onMessage: (fn) => { onMsg = fn; },
        onClose: (fn) => { onCls = fn; },
      });
    });
    req.end();
  });
}

function formatConsoleArg(arg) {
  if (!arg || typeof arg !== "object") return "";
  if (arg.value !== undefined) return typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value);
  return arg.description || arg.unserializableValue || `[${arg.type || "unknown"}]`;
}

/** 创建单连接复用的 CDP 客户端：进程期内保持一条连接，断开后于下次调用时自动重连。 */
export function createCdpClient({ userDataDir, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, connectTimeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  let conn = null;
  let connecting = null;
  let nextId = 1;
  const pending = new Map();
  const sessions = new Map();
  const sessionById = new Map();
  const waiters = new Set();

  function resetState(reason) {
    conn = null;
    for (const [id, e] of pending) { pending.delete(id); clearTimeout(e.timer); e.reject(new Error(reason)); }
    for (const w of waiters) w.resolve(null);
    waiters.clear();
    sessions.clear();
    sessionById.clear();
  }

  function handleIncoming(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      return msg.error ? entry.reject(new Error(msg.error.message || "CDP 命令执行失败")) : entry.resolve(msg.result ?? {});
    }
    if (!msg.method) return;
    if (msg.method === "Target.detachedFromTarget" && msg.params?.sessionId) {
      const st = sessionById.get(msg.params.sessionId);
      if (st) { sessions.delete(st.targetId); sessionById.delete(st.sessionId); }
    }
    const st = msg.sessionId ? sessionById.get(msg.sessionId) : null;
    if (st && msg.method === "Page.javascriptDialogOpening") {
      // 只取消本插件操作引出的弹窗；用户自己点出来的留给用户回答。
      if (st.busy > 0) send("Page.handleJavaScriptDialog", { accept: false }, msg.sessionId).catch(() => {});
      else st.dialogOpen = true;
    } else if (st && msg.method === "Page.javascriptDialogClosed") {
      st.dialogOpen = false;
    }
    if (st && msg.method === "Runtime.consoleAPICalled") {
      st.consoleLog.push({ level: msg.params?.type || "log", text: (msg.params?.args || []).map(formatConsoleArg).join(" "), timestamp: msg.params?.timestamp || Date.now() });
    } else if (st && msg.method === "Runtime.exceptionThrown") {
      const d = msg.params?.exceptionDetails;
      st.consoleLog.push({ level: "error", text: d?.exception?.description || d?.text || "Uncaught exception", timestamp: msg.params?.timestamp || Date.now() });
    }
    if (st && st.consoleLog.length > MAX_CONSOLE_ENTRIES) st.consoleLog.splice(0, st.consoleLog.length - MAX_CONSOLE_ENTRIES);
    for (const w of [...waiters]) {
      if (w.method === msg.method && (!w.sessionId || w.sessionId === msg.sessionId)) { waiters.delete(w); w.resolve(msg.params ?? {}); }
    }
  }

  async function ensureConnected() {
    if (conn) return conn;
    if (connecting) return connecting;
    connecting = (async () => {
      const { port, wsPath } = readDevToolsActivePort(userDataDir || resolveChromeUserDataDir({ env }));
      const client = await openHttpWebSocket({ port, wsPath, timeoutMs: connectTimeoutMs });
      client.onMessage(handleIncoming);
      client.onClose(() => { if (conn === client) resetState("Chrome 远程调试连接已断开"); });
      conn = client;
      return client;
    })();
    try { return await connecting; } finally { connecting = null; }
  }

  async function send(method, params = {}, sessionId) {
    if (FORBIDDEN_DOMAINS.some((p) => method.startsWith(p))) throw new Error(`出于隐私安全限制，禁止调用 ${method}。`);
    const active = await ensureConnected();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${formatConnectionGuide("TIMEOUT")}（命令：${method}）`)); }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try { active.send(JSON.stringify(sessionId ? { id, sessionId, method, params } : { id, method, params })); }
      catch (err) { pending.delete(id); clearTimeout(timer); reject(err); }
    });
  }

  async function ensureSession(targetId) {
    const existing = sessions.get(targetId);
    if (existing?.dialogOpen) throw new Error("这个标签页正开着一个弹窗，等用户在 Chrome 里处理后再试。");
    if (existing) return existing;
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const state = { targetId, sessionId, domains: new Set(), consoleLog: [], refs: new Map(), busy: 0, dialogOpen: false };
    sessions.set(targetId, state);
    sessionById.set(sessionId, state);
    await enableDomain(state, "Page");
    return state;
  }

  /** 在 fn 执行期间把标签页记为「正由插件操作」。 */
  async function withTab(targetId, fn) {
    const state = await ensureSession(targetId);
    state.busy += 1;
    try { return await fn(state); } finally { state.busy -= 1; }
  }

  async function enableDomain(state, domain) {
    if (state.domains.has(domain)) return;
    await send(`${domain}.enable`, {}, state.sessionId);
    state.domains.add(domain);
  }

  function waitForEvent(sessionId, method, waitMs = Math.min(timeoutMs, 5000)) {
    let entry;
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => { waiters.delete(entry); resolve(null); }, waitMs);
      timer.unref?.();
      entry = { sessionId, method, resolve: (v) => { clearTimeout(timer); resolve(v); } };
      waiters.add(entry);
    });
    return { promise, cancel: () => { waiters.delete(entry); entry.resolve(null); } };
  }

  function dropTarget(targetId) {
    const st = sessions.get(targetId);
    if (st) { sessions.delete(targetId); sessionById.delete(st.sessionId); }
  }

  async function close() {
    const active = conn;
    resetState("插件已关闭");
    if (active) active.close();
  }

  return { send, ensureSession, withTab, enableDomain, waitForEvent, dropTarget, close };
}

/** 创建本机浏览器插件实例（包含 11 个 MCP 工具与 close 生命周期方法）。 */
export function createBrowserPlugin(options = {}) {
  const cdp = createCdpClient(options);
  return { tools: createBrowserTools(cdp), close: () => cdp.close() };
}
