import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";

import { listenLocal, startMcp } from "../../lib/test/support.ts";
import { createBrowserPlugin, resolveChromeUserDataDir } from "../src/cdp.ts";
import type { BrowserTool, ToolResult } from "../src/tools.ts";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(payload: Buffer | string, opcode = 0x1): Buffer {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = data.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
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
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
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
    targetId?: string;
    url?: string;
    background?: boolean;
    flatten?: boolean;
    backendNodeId?: number;
    expression?: string;
    text?: string;
    type?: string;
    format?: string;
    modifiers?: number;
  };
}

interface CommandReply {
  result?: object;
  error?: { message: string };
}

interface FakeCdpOptions {
  wsPath?: string;
  deny?: boolean;
  onCommand?: (msg: Command, sendJson: (obj: object) => void) => CommandReply;
}

async function startFakeCdpServer({ wsPath = "/devtools/browser/fake-1", deny = false, onCommand }: FakeCdpOptions = {}) {
  const sockets = new Set<Duplex>();
  const commands: Command[] = [];
  let connections = 0;
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    if (deny || req.url !== wsPath) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    connections += 1;
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    const sendJson = (obj: object): void => {
      if (!socket.destroyed) socket.write(encodeWsFrame(JSON.stringify(obj), 0x1));
    };
    const decode = createWsDecoder((opcode, payload) => {
      if (opcode === 0x8) {
        socket.end(encodeWsFrame(Buffer.alloc(0), 0x8));
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(payload, 0xa));
        return;
      }
      if (opcode !== 0x1) return;
      const msg = JSON.parse(payload.toString("utf8")) as Command;
      commands.push(msg);
      if (onCommand) {
        const res = onCommand(msg, sendJson);
        if (res.error) {
          sendJson({ id: msg.id, sessionId: msg.sessionId, error: res.error });
        } else {
          sendJson({ id: msg.id, sessionId: msg.sessionId, result: res.result ?? {} });
        }
      } else {
        sendJson({ id: msg.id, sessionId: msg.sessionId, result: {} });
      }
    });
    socket.on("data", decode);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });

  const { port } = new URL(await listenLocal(server));
  return {
    port,
    wsPath,
    commands,
    getConnectionCount: () => connections,
    dropConnections: () => {
      for (const s of sockets) s.destroy();
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeTempProfile(port: string | null, wsPath: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentre-browser-test-"));
  if (port !== null) {
    fs.writeFileSync(path.join(dir, "DevToolsActivePort"), `${port}\n${wsPath}\n`, "utf8");
  }
  return dir;
}

interface TabsJson {
  tabs: { target_id: string; title: string; url: string }[];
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

test("browser plugin.json、mcp.json、icon.svg 与 README 符合契约", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8")) as {
    $schema: string;
    name: string;
    version: string;
    author: object;
    license: string;
    extensions: {
      "com.agentrehub": {
        displayName: string;
        icon: string;
        publisher: string;
        placement: string;
        config: { CHROME_USER_DATA: { secret: boolean; required: boolean } };
      };
    };
  };
  assert.equal(manifest.$schema, "https://agentplugins.org/schema/1.0/plugin.json");
  assert.equal(manifest.name, "browser");
  assert.match(manifest.name, KEY_RE);
  assert.equal(manifest.version, "0.1.0");
  assert.deepEqual(manifest.author, { name: "Agentre" });
  assert.equal(manifest.license, "Apache-2.0");

  const ext = manifest.extensions["com.agentrehub"];
  assert.equal(ext.displayName, "本机浏览器");
  assert.equal(ext.icon, "./icon.svg");
  assert.equal(ext.publisher, "Agentre");
  assert.equal(ext.placement, "device");
  assert.equal(ext.config.CHROME_USER_DATA.secret, false);
  assert.equal(ext.config.CHROME_USER_DATA.required, false);

  const mcp = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "mcp.json"), "utf8")) as {
    $schema: string;
    mcpServers: { browser: object };
  };
  assert.equal(mcp.$schema, "https://agentplugins.org/schema/1.0/mcp.json");
  assert.deepEqual(mcp.mcpServers.browser, {
    type: "stdio",
    command: "node",
    args: ["${PLUGIN_ROOT}/dist/server.mjs"],
  });

  const svg = fs.readFileSync(path.join(PLUGIN_DIR, "icon.svg"), "utf8");
  assert.match(svg, /<svg\b[^>]*viewBox="/);
  // 图标自带满幅底色，深色与浅色界面下都看得清。
  assert.match(svg, /<rect\b[^>]*width="24"[^>]*height="24"[^>]*fill="#[0-9A-Fa-f]{6}"/);
  const readme = fs.readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8");
  assert.match(readme, /chrome:\/\/inspect\/#remote-debugging/);
});

test("browser 按平台解析默认 Chrome 用户数据目录并支持 CHROME_USER_DATA 覆盖", async () => {
  assert.equal(
    resolveChromeUserDataDir({ platform: "darwin", homedir: "/Users/alice", env: {} }),
    path.join("/Users/alice", "Library", "Application Support", "Google", "Chrome")
  );
  assert.equal(
    resolveChromeUserDataDir({ platform: "linux", homedir: "/home/alice", env: {} }),
    path.join("/home/alice", ".config", "google-chrome")
  );
  assert.equal(
    resolveChromeUserDataDir({
      platform: "win32",
      homedir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    }),
    path.win32.join("C:\\Users\\alice\\AppData\\Local", "Google", "Chrome", "User Data")
  );
  assert.equal(
    resolveChromeUserDataDir({
      platform: "darwin",
      homedir: "/Users/alice",
      env: { CHROME_USER_DATA: "/custom/chrome-profile" },
    }),
    "/custom/chrome-profile"
  );
});

test("browser 在缺失 DevToolsActivePort、拒绝连接或缺少 WebSocket 时返回中文指引", async () => {
  // 1. 缺失 DevToolsActivePort
  const emptyDir = makeTempProfile(null, "");
  try {
    const plugin = createBrowserPlugin({ userDataDir: emptyDir });
    const listTabs = handlerOf(plugin, "list_tabs");
    const res = await listTabs({});
    assert.equal(res.isError, true);
    assert.match(textOf(res), /chrome:\/\/inspect\/#remote-debugging/);
    assert.match(textOf(res), /144/);
    await plugin.close();
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  // 2. 端口被拒绝（先占再关拿一个未监听端口）
  const deadSrv = net.createServer();
  await new Promise<void>((resolve) => deadSrv.listen(0, "127.0.0.1", resolve));
  const deadAddress = deadSrv.address();
  assert.ok(deadAddress !== null && typeof deadAddress === "object");
  const deadPort = String(deadAddress.port);
  await new Promise((resolve) => deadSrv.close(resolve));
  const deadDir = makeTempProfile(deadPort, "/devtools/browser/dead");
  try {
    const plugin = createBrowserPlugin({ userDataDir: deadDir });
    const listTabs = handlerOf(plugin, "list_tabs");
    const res = await listTabs({});
    assert.equal(res.isError, true);
    assert.match(textOf(res), /chrome:\/\/inspect\/#remote-debugging/);
    await plugin.close();
  } finally {
    fs.rmSync(deadDir, { recursive: true, force: true });
  }

  // 3. Chrome 拒绝授权（HTTP 403）
  const deniedSrv = await startFakeCdpServer({ deny: true });
  const deniedDir = makeTempProfile(deniedSrv.port, deniedSrv.wsPath);
  try {
    const plugin = createBrowserPlugin({ userDataDir: deniedDir });
    const listTabs = handlerOf(plugin, "list_tabs");
    const res = await listTabs({});
    assert.equal(res.isError, true);
    assert.match(textOf(res), /允许|授权|chrome:\/\/inspect\/#remote-debugging/);
    await plugin.close();
  } finally {
    await deniedSrv.close();
    fs.rmSync(deniedDir, { recursive: true, force: true });
  }

  // 4. 缺少全局 WebSocket（模拟 Node 20）时回退到内置 HTTP Upgrade WebSocket 客户端并正常工作
  const okSrv = await startFakeCdpServer({
    onCommand(msg) {
      if (msg.method === "Target.getTargets") {
        return { result: { targetInfos: [{ targetId: "n20", type: "page", title: "Node20", url: "https://example.com" }] } };
      }
      return { result: {} };
    },
  });
  const okDir = makeTempProfile(okSrv.port, okSrv.wsPath);
  const globalWebSocket = globalThis.WebSocket;
  Reflect.deleteProperty(globalThis, "WebSocket");
  try {
    const plugin = createBrowserPlugin({ userDataDir: okDir });
    try {
      const listTabs = handlerOf(plugin, "list_tabs");
      const res = await listTabs({});
      assert.equal(res.isError, undefined);
      const data = JSON.parse(textOf(res)) as TabsJson;
      assert.equal(data.tabs[0].target_id, "n20");
    } finally {
      await plugin.close();
    }
  } finally {
    globalThis.WebSocket = globalWebSocket;
    await okSrv.close();
    fs.rmSync(okDir, { recursive: true, force: true });
  }
});

test("browser 全部 11 个工具通过假 CDP WebSocket 服务正常工作", async () => {
  const targets = [
    { targetId: "page-1", type: "page", title: "示例页面", url: "https://example.com" },
    { targetId: "sw-1", type: "service_worker", title: "sw", url: "https://example.com/sw.js" },
  ];
  const jpegBase64 = Buffer.from("fake-jpeg-bytes").toString("base64");

  const fakeCdp = await startFakeCdpServer({
    onCommand(msg, sendJson) {
      switch (msg.method) {
        case "Target.getTargets":
          return { result: { targetInfos: targets } };
        case "Target.createTarget":
          targets.push({ targetId: "page-2", type: "page", title: "", url: msg.params.url ?? "" });
          return { result: { targetId: "page-2" } };
        case "Target.closeTarget": {
          const idx = targets.findIndex((t) => t.targetId === msg.params.targetId);
          if (idx >= 0) targets.splice(idx, 1);
          return { result: { success: true } };
        }
        case "Target.attachToTarget":
          assert.equal(msg.params.flatten, true);
          return { result: { sessionId: `sess-${msg.params.targetId}` } };
        case "Page.enable":
        case "DOM.enable":
        case "Accessibility.enable":
          return { result: {} };
        case "Runtime.enable":
          setTimeout(() => {
            sendJson({
              sessionId: msg.sessionId,
              method: "Runtime.consoleAPICalled",
              params: {
                type: "warning",
                timestamp: 1700000000000,
                args: [{ type: "string", value: "deprecation notice" }],
              },
            });
            sendJson({
              sessionId: msg.sessionId,
              method: "Runtime.exceptionThrown",
              params: {
                timestamp: 1700000001000,
                exceptionDetails: { text: "Uncaught Error", exception: { description: "Error: boom" } },
              },
            });
          }, 10);
          return { result: {} };
        case "Page.navigate":
          setTimeout(() => {
            sendJson({ sessionId: msg.sessionId, method: "Page.loadEventFired", params: { timestamp: 1 } });
          }, 5);
          return { result: { frameId: "frame-1" } };
        case "Accessibility.getFullAXTree":
          return {
            result: {
              nodes: [
                { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "示例页面" }, childIds: ["2", "3", "4"] },
                { nodeId: "2", ignored: true, role: { value: "none" } },
                {
                  nodeId: "3",
                  role: { value: "textbox" },
                  name: { value: "搜索框" },
                  value: { value: "" },
                  backendDOMNodeId: 101,
                },
                {
                  nodeId: "4",
                  role: { value: "button" },
                  name: { value: "提交" },
                  backendDOMNodeId: 102,
                },
              ],
            },
          };
        case "Page.captureScreenshot":
          return { result: { data: jpegBase64 } };
        case "DOM.resolveNode":
          return { result: { object: { objectId: `obj-${msg.params.backendNodeId}` } } };
        case "DOM.getBoxModel":
          return { result: { model: { content: [10, 20, 110, 20, 110, 60, 10, 60] } } };
        case "DOM.getDocument":
          return { result: { root: { nodeId: 1 } } };
        case "DOM.querySelector":
          return { result: { nodeId: 55 } };
        case "DOM.describeNode":
          return { result: { node: { backendNodeId: 102 } } };
        case "Runtime.callFunctionOn":
          return { result: { result: { type: "undefined" } } };
        case "Input.dispatchMouseEvent":
        case "Input.insertText":
        case "Input.dispatchKeyEvent":
          return { result: {} };
        case "Runtime.evaluate":
          if (msg.params.expression === "throwErr()") {
            return {
              result: {
                exceptionDetails: { text: "Uncaught", exception: { description: "ReferenceError: x is not defined" } },
              },
            };
          }
          return { result: { result: { type: "object", value: { ok: true, count: 3 } } } };
        default:
          return { result: {} };
      }
    },
  });

  const profileDir = makeTempProfile(fakeCdp.port, fakeCdp.wsPath);
  let plugin: ReturnType<typeof createBrowserPlugin> | undefined;
  try {
    plugin = createBrowserPlugin({ userDataDir: profileDir });
    const running = plugin;
    const call = (name: string, args: object) => handlerOf(running, name)({ ...args });
    const callJson = async <T>(name: string, args: object) => JSON.parse(textOf(await call(name, args))) as T;

    assert.equal(plugin.tools.length, 11);
    assert.equal(plugin.tools.some((t) => t.name === "network_requests"), false);

    const tabs = await callJson<TabsJson>("list_tabs", {});
    assert.equal(tabs.tabs.length, 1);
    assert.equal(tabs.tabs[0].target_id, "page-1");

    const opened = await callJson<{ target_id: string }>("open_tab", { url: "https://example.com/new" });
    assert.equal(opened.target_id, "page-2");
    assert.ok(fakeCdp.commands.some((c) => c.method === "Target.createTarget" && c.params.background === true));

    const nav = await callJson<{ target_id: string }>("navigate", { target_id: "page-1", url: "https://example.com/docs" });
    assert.equal(nav.target_id, "page-1");

    const snap = textOf(await call("snapshot", { target_id: "page-1" }));
    assert.match(snap, /\[e1\] textbox "搜索框"/);
    assert.match(snap, /\[e2\] button "提交"/);
    assert.match(snap, /网页内容|非.*指令/);

    const shot = await call("screenshot", { target_id: "page-1" });
    assert.equal(shot.isError, undefined);
    const imgBlock = shot.content.find((c) => c.type === "image");
    assert.ok(imgBlock);
    assert.equal(imgBlock.mimeType, "image/jpeg");
    assert.equal(imgBlock.data, jpegBase64);
    assert.ok(fakeCdp.commands.some((c) => c.method === "Page.captureScreenshot" && c.params.format === "jpeg"));

    const clicked = await call("click", { target_id: "page-1", ref: "e2" });
    assert.equal(clicked.isError, undefined);
    assert.ok(fakeCdp.commands.some((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed"));
    assert.ok(fakeCdp.commands.some((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased"));

    const typed = await call("type_text", {
      target_id: "page-1",
      ref: "e1",
      text: "你好世界",
      clear: true,
      submit: true,
    });
    assert.equal(typed.isError, undefined);
    assert.ok(fakeCdp.commands.some((c) => c.method === "Input.insertText" && c.params.text === "你好世界"));

    const pressed = await call("press_key", { target_id: "page-1", key: "Control+a" });
    assert.equal(pressed.isError, undefined);
    assert.ok(fakeCdp.commands.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.modifiers === 2));

    const evalOk = await callJson<{ value: unknown }>("evaluate", { target_id: "page-1", expression: "({ok:true,count:3})" });
    assert.deepEqual(evalOk.value, { ok: true, count: 3 });

    const evalErr = await call("evaluate", { target_id: "page-1", expression: "throwErr()" });
    assert.equal(evalErr.isError, true);
    assert.match(textOf(evalErr), /ReferenceError/);

    // 触发监听后稍等事件到达
    await call("console_messages", { target_id: "page-1" });
    await new Promise((r) => setTimeout(r, 40));

    const consoleRes = await callJson<{ messages: { text: string }[] }>("console_messages", { target_id: "page-1" });
    assert.equal(consoleRes.messages.length, 2);
    assert.equal(consoleRes.messages[0].text, "deprecation notice");

    const closed = await callJson<{ closed: boolean }>("close_tab", { target_id: "page-2" });
    assert.equal(closed.closed, true);

    assert.equal(fakeCdp.commands.some((c) => c.method.startsWith("Network.")), false);
  } finally {
    if (plugin) await plugin.close();
    await fakeCdp.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test("browser MCP stdio 端到端通过 CHROME_USER_DATA 连接假 CDP", async () => {
  const fakeCdp = await startFakeCdpServer({
    onCommand(msg) {
      if (msg.method === "Target.getTargets") {
        return {
          result: { targetInfos: [{ targetId: "t1", type: "page", title: "首页", url: "https://example.org" }] },
        };
      }
      return { result: {} };
    },
  });
  const profileDir = makeTempProfile(fakeCdp.port, fakeCdp.wsPath);
  const client = startMcp(path.join(PLUGIN_DIR, "dist/server.mjs"), { CHROME_USER_DATA: profileDir });

  try {
    const init = await client.initialize();
    assert.equal(init.result.serverInfo.name, "browser");
    client.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");

    const list = await client.listTools();
    assert.equal(list.result.tools.length, 11);

    const call = await client.callTool("list_tabs", {});
    assert.equal(call.result.isError, undefined);
    const data = JSON.parse(call.result.content[0].text) as TabsJson;
    assert.equal(data.tabs[0].title, "首页");
  } finally {
    await client.stop();
    await fakeCdp.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});
