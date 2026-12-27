import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";

import { listenLocal } from "../../lib/test/support.ts";
import { createBrowserPlugin, createCdpClient } from "../src/cdp.ts";
import type { BrowserTool, ToolResult } from "../src/tools.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(payload: Buffer | string, opcode = 0x1): Buffer {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = data.length;
  const header = Buffer.alloc(len < 126 ? 2 : len < 65536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (len < 126) header[1] = len;
  else if (len < 65536) { header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, data]);
}

function createWsDecoder(onFrame: (opcode: number, payload: Buffer) => void) {
  let buf: Buffer = Buffer.alloc(0);
  return (chunk: Buffer): void => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(offset + maskLen + len);
      onFrame(opcode, payload);
    }
  };
}

/** 插件发来的 CDP 命令；params 只列各测试读取的字段。 */
interface Command {
  id: number;
  sessionId?: string;
  method: string;
  params: {
    expression?: string;
    accept?: boolean;
  };
}

interface CommandReply {
  result?: object;
  error?: { message: string };
}

/** onCommand 返回 null 表示不回复。 */
async function startFakeCdp(
  onCommand: (msg: Command, sendJson: (obj: object) => void) => CommandReply | null,
) {
  const sockets = new Set<Duplex>();
  const commands: Command[] = [];
  let connections = 0;
  const wsPath = "/devtools/browser/safety";
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on("upgrade", (req, socket) => {
    connections += 1;
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    const sendJson = (obj: object): void => { if (!socket.destroyed) socket.write(encodeWsFrame(JSON.stringify(obj), 0x1)); };
    socket.on("data", createWsDecoder((opcode, payload) => {
      if (opcode === 0x8) return socket.end(encodeWsFrame(Buffer.alloc(0), 0x8));
      if (opcode !== 0x1) return;
      const msg = JSON.parse(payload.toString("utf8")) as Command;
      commands.push(msg);
      const res = onCommand(msg, sendJson);
      if (res === null) return;
      sendJson(res.error ? { id: msg.id, sessionId: msg.sessionId, error: res.error } : { id: msg.id, sessionId: msg.sessionId, result: res.result ?? {} });
    }));
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  const { port } = new URL(await listenLocal(server));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentre-browser-safety-"));
  fs.writeFileSync(path.join(profileDir, "DevToolsActivePort"), `${port}\n${wsPath}\n`, "utf8");
  return {
    profileDir,
    commands,
    getConnectionCount: () => connections,
    dropConnections: () => { for (const s of sockets) s.destroy(); },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(profileDir, { recursive: true, force: true });
    },
  };
}

function handlerOf(plugin: { tools: BrowserTool[] }, name: string): BrowserTool["handler"] {
  const tool = plugin.tools.find((t) => t.name === name);
  assert.ok(tool, `缺少工具 ${name}`);
  return tool.handler;
}

/** 取结果里第一块文字内容。 */
function textOf(res: ToolResult): string {
  const block = res.content[0];
  assert.ok(block.type === "text");
  return block.text;
}

test("browser 工具标注只读/写权限并拒绝非法协议 URL", async () => {
  const srv = await startFakeCdp((msg) => {
    if (msg.method === "Target.createTarget") return { result: { targetId: "p2" } };
    if (msg.method === "Target.attachToTarget") return { result: { sessionId: "s1" } };
    return { result: {} };
  });
  let plugin: ReturnType<typeof createBrowserPlugin> | undefined;
  try {
    plugin = createBrowserPlugin({ userDataDir: srv.profileDir });
    const byName = new Map(plugin.tools.map((t) => [t.name, t]));

    for (const name of ["list_tabs", "snapshot", "screenshot", "console_messages"]) {
      assert.equal(byName.get(name)?.annotations.readOnlyHint, true, `${name} 应为只读`);
    }
    for (const name of ["open_tab", "close_tab", "navigate", "click", "type_text", "press_key", "evaluate"]) {
      assert.equal(byName.get(name)?.annotations.readOnlyHint, false, `${name} 应为写操作`);
    }

    for (const badUrl of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "data:text/html,hi"]) {
      const navRes = await handlerOf(plugin, "navigate")({ target_id: "p1", url: badUrl });
      assert.equal(navRes.isError, true, `navigate 应拒绝 ${badUrl}`);
      const openRes = await handlerOf(plugin, "open_tab")({ url: badUrl });
      assert.equal(openRes.isError, true, `open_tab 应拒绝 ${badUrl}`);
    }
    assert.equal(srv.commands.length, 0);

    const blankRes = await handlerOf(plugin, "open_tab")({ url: "about:blank" });
    assert.equal(blankRes.isError, undefined);

    const cdp = createCdpClient({ userDataDir: srv.profileDir });
    try {
      await assert.rejects(() => cdp.send("Network.enable", {}), /隐私安全限制/);
      await assert.rejects(() => cdp.send("Storage.getCookies", {}), /隐私安全限制/);
    } finally {
      await cdp.close();
    }
  } finally {
    if (plugin) await plugin.close();
    await srv.close();
  }
});

test("browser 复用单条 WebSocket 连接并在断开后自动重连", async () => {
  const srv = await startFakeCdp((msg) => {
    if (msg.method === "Target.getTargets") {
      return { result: { targetInfos: [{ targetId: "p1", type: "page", title: "A", url: "https://a.test" }] } };
    }
    return { result: {} };
  });
  let plugin: ReturnType<typeof createBrowserPlugin> | undefined;
  try {
    plugin = createBrowserPlugin({ userDataDir: srv.profileDir });
    const listTabs = handlerOf(plugin, "list_tabs");

    assert.equal((await listTabs({})).isError, undefined);
    assert.equal((await listTabs({})).isError, undefined);
    assert.equal(srv.getConnectionCount(), 1);

    srv.dropConnections();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal((await listTabs({})).isError, undefined);
    assert.equal(srv.getConnectionCount(), 2);
  } finally {
    if (plugin) await plugin.close();
    await srv.close();
  }
});

test("browser 限制输出大小（文本 100 KB、JPEG 截图 ≤ 2 MB）", async () => {
  const bigJpeg = Buffer.alloc(2 * 1024 * 1024 + 1024, 0xab).toString("base64");
  const srv = await startFakeCdp((msg) => {
    if (msg.method === "Target.attachToTarget") return { result: { sessionId: "s1" } };
    if (msg.method === "Accessibility.getFullAXTree") {
      return {
        result: {
          nodes: [
            { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "大页面" }, childIds: ["2"] },
            { nodeId: "2", role: { value: "StaticText" }, name: { value: "甲".repeat(60_000) }, backendDOMNodeId: 9 },
          ],
        },
      };
    }
    if (msg.method === "Page.captureScreenshot") return { result: { data: bigJpeg } };
    return { result: {} };
  });
  let plugin: ReturnType<typeof createBrowserPlugin> | undefined;
  try {
    plugin = createBrowserPlugin({ userDataDir: srv.profileDir });
    const snapshot = handlerOf(plugin, "snapshot");
    const screenshot = handlerOf(plugin, "screenshot");

    const snapRes = await snapshot({ target_id: "p1" });
    assert.equal(snapRes.isError, undefined);
    assert.ok(Buffer.byteLength(textOf(snapRes), "utf8") <= 100 * 1024);
    assert.match(textOf(snapRes), /已截断/);

    const shotRes = await screenshot({ target_id: "p1" });
    assert.equal(shotRes.isError, true);
    assert.match(textOf(shotRes), /2 MB/);
  } finally {
    if (plugin) await plugin.close();
    await srv.close();
  }
});

test("browser 对 CDP 超时报错且遇到 JS 弹窗自动关闭不挂起", async () => {
  let pendingEval: { id: number; sessionId?: string; sendJson: (obj: object) => void } | null = null;
  const srv = await startFakeCdp((msg, sendJson) => {
    if (msg.method === "Target.attachToTarget") return { result: { sessionId: "s1" } };
    if (msg.method === "Runtime.evaluate" && msg.params.expression === "hang()") {
      return null; // 永不回复，触发超时
    }
    if (msg.method === "Runtime.evaluate" && msg.params.expression === "alert('hi')") {
      pendingEval = { id: msg.id, sessionId: msg.sessionId, sendJson };
      setTimeout(() => {
        sendJson({
          sessionId: msg.sessionId,
          method: "Page.javascriptDialogOpening",
          params: { url: "https://example.com", message: "hi", type: "alert" },
        });
      }, 10);
      return null; // 等待 handleJavaScriptDialog 后才返回
    }
    if (msg.method === "Page.handleJavaScriptDialog") {
      if (pendingEval) {
        const p = pendingEval;
        pendingEval = null;
        p.sendJson({ id: p.id, sessionId: p.sessionId, result: { result: { type: "undefined" } } });
      }
      return { result: {} };
    }
    return { result: {} };
  });
  let plugin: ReturnType<typeof createBrowserPlugin> | undefined;
  try {
    plugin = createBrowserPlugin({ userDataDir: srv.profileDir, timeoutMs: 120 });
    const evaluate = handlerOf(plugin, "evaluate");

    const dialogRes = await evaluate({ target_id: "p1", expression: "alert('hi')" });
    assert.equal(dialogRes.isError, undefined);
    assert.ok(srv.commands.some((c) => c.method === "Page.handleJavaScriptDialog" && c.params.accept === false));

    const timeoutRes = await evaluate({ target_id: "p1", expression: "hang()" });
    assert.equal(timeoutRes.isError, true);
    assert.match(textOf(timeoutRes), /超时/);
  } finally {
    if (plugin) await plugin.close();
    await srv.close();
  }
});

test("browser 不碰用户自己点出来的弹窗：提示等用户处理，关闭后恢复可用", async () => {
  let push: (obj: object) => void = () => {};
  const srv = await startFakeCdp((msg, sendJson) => {
    push = sendJson;
    if (msg.method === "Target.attachToTarget") return { result: { sessionId: "s1" } };
    if (msg.method === "Runtime.evaluate") return { result: { result: { type: "number", value: 1 } } };
    return { result: {} };
  });
  let plugin: ReturnType<typeof createBrowserPlugin> | undefined;
  try {
    plugin = createBrowserPlugin({ userDataDir: srv.profileDir, timeoutMs: 500 });
    const evaluate = handlerOf(plugin, "evaluate");
    await evaluate({ target_id: "p1", expression: "1" });

    push({ sessionId: "s1", method: "Page.javascriptDialogOpening", params: { type: "confirm", message: "删除？" } });
    await new Promise((r) => setTimeout(r, 30));
    const blocked = await evaluate({ target_id: "p1", expression: "1" });
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /弹窗/);
    assert.ok(!srv.commands.some((c) => c.method === "Page.handleJavaScriptDialog"));

    push({ sessionId: "s1", method: "Page.javascriptDialogClosed", params: { result: true } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await evaluate({ target_id: "p1", expression: "1" })).isError, undefined);
  } finally {
    if (plugin) await plugin.close();
    await srv.close();
  }
});
