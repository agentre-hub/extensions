// 本机浏览器插件的 11 个 MCP 工具定义与安全输出封装。

import { errorInfo } from "../../lib/errors.ts";
import type { Tool, ToolArgs } from "../../lib/mcp-stdio.ts";
import type { AXNode, CdpClient, TabState } from "./cdp.ts";
import {
  MAX_SCREENSHOT_BYTES,
  MAX_TEXT_BYTES,
  UNTRUSTED_PAGE_NOTICE,
  capUtf8Text,
  parseKeyChord,
  validateNavigationUrl,
} from "./profile.ts";

interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolResult {
  isError?: boolean;
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
}

export interface BrowserTool extends Tool {
  annotations: ToolAnnotations;
  handler(args?: ToolArgs): Promise<ToolResult>;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const schema = (properties: object, required?: string[]) => ({ type: "object", ...(required ? { required } : {}), properties });
const str = (description: string) => ({ type: "string", description });
const bool = (description: string) => ({ type: "boolean", description });
const num = (description: string) => ({ type: "number", description });
const errText = (msg: string): ToolResult => ({ isError: true, content: [{ type: "text", text: String(msg || "操作失败，请重试。") }] });

function okJson(obj: object): ToolResult {
  const raw = JSON.stringify(obj, null, 2);
  if (Buffer.byteLength(raw, "utf8") <= MAX_TEXT_BYTES) return { content: [{ type: "text", text: raw }] };
  const capped = capUtf8Text(raw, MAX_TEXT_BYTES - 256);
  return { content: [{ type: "text", text: JSON.stringify({ notice: UNTRUSTED_PAGE_NOTICE, truncated: true, preview: capped.text }, null, 2) }] };
}

function wrap(fn: (args: ToolArgs) => Promise<ToolResult>): BrowserTool["handler"] {
  return async (args = {}) => {
    try { return await fn(args); }
    catch (err) { return errText(errorInfo(err).message || "浏览器操作失败，请检查 Chrome 远程调试状态后重试。"); }
  };
}

function requireTargetId(args: ToolArgs): string {
  const id = typeof args?.target_id === "string" ? args.target_id.trim() : "";
  if (!id) throw new Error("缺少必填参数 target_id，请先调用 list_tabs 获取目标标签页 ID。");
  return id;
}

function buildSnapshotTree(nodes: AXNode[] | undefined, refs: Map<string, number>): string {
  refs.clear();
  const byId = new Map((nodes || []).map((n) => [n.nodeId, n]));
  const root = (nodes || [])[0];
  if (!root) return "";
  const lines: string[] = [];
  let seq = 0;
  function walk(nodeId: string, depth: number): void {
    const node = byId.get(nodeId);
    if (!node) return;
    const nextDepth = node.ignored ? depth : depth + 1;
    if (!node.ignored) {
      const role = node.role?.value || "";
      const name = typeof node.name?.value === "string" ? node.name.value : "";
      const val = typeof node.value?.value === "string" ? node.value.value : "";
      let prefix = "";
      if (node.backendDOMNodeId !== undefined && role !== "RootWebArea") {
        const ref = `e${++seq}`;
        refs.set(ref, node.backendDOMNodeId);
        prefix = `[${ref}] `;
      }
      if (prefix || name || val || role === "RootWebArea") {
        lines.push(`${"  ".repeat(depth)}${prefix}${role}${name ? ` ${JSON.stringify(name)}` : ""}${val ? ` value=${JSON.stringify(val)}` : ""}`);
      }
    }
    for (const childId of node.childIds || []) walk(childId, nextDepth);
  }
  walk(root.nodeId, 0);
  return lines.join("\n");
}

async function resolveBackendNodeId(cdp: CdpClient, state: TabState, { ref, selector }: ToolArgs): Promise<number> {
  if (typeof ref === "string" && ref.trim()) {
    const id = state.refs.get(ref.trim());
    if (!id) throw new Error(`未找到元素引用 ${ref}，请先对该标签页调用 snapshot 获取最新元素引用。`);
    return id;
  }
  if (typeof selector === "string" && selector.trim()) {
    await cdp.enableDomain(state, "DOM");
    const doc = await cdp.send("DOM.getDocument", { depth: 0 }, state.sessionId);
    const found = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: selector.trim() }, state.sessionId);
    if (!found.nodeId) throw new Error(`页面上未匹配到选择器：${selector}`);
    return (await cdp.send("DOM.describeNode", { nodeId: found.nodeId }, state.sessionId)).node.backendNodeId;
  }
  throw new Error("请提供元素引用 ref 或 CSS 选择器 selector。");
}

// 操作标签页的工具统一经 withTab 执行，弹窗归属靠它判断。
const tabTool = (
  cdp: CdpClient,
  name: string,
  description: string,
  annotations: ToolAnnotations,
  inputSchema: object,
  fn: (args: ToolArgs, state: TabState) => Promise<ToolResult>,
) =>
  tool(name, description, annotations, inputSchema, (args) => cdp.withTab(requireTargetId(args), (state) => fn(args, state)));

const tool = (
  name: string,
  description: string,
  annotations: ToolAnnotations,
  inputSchema: object,
  fn: (args: ToolArgs) => Promise<ToolResult>,
): BrowserTool => ({
  name,
  description,
  annotations,
  inputSchema,
  handler: wrap(fn),
});

/** 构建 11 个本机浏览器 MCP 工具。 */
export function createBrowserTools(cdp: CdpClient): BrowserTool[] {
  return [
    tool("list_tabs", "列出当前 Chrome 中已打开的页面标签。", READ, schema({}), async () => {
      const res = await cdp.send("Target.getTargets", {});
      const tabs = (res.targetInfos || [])
        .filter((t) => t.type === "page")
        .map((t) => ({ target_id: t.targetId, title: t.title || "", url: t.url || "" }));
      return okJson({ notice: UNTRUSTED_PAGE_NOTICE, tabs });
    }),
    tool("open_tab", "在后台新建 Chrome 标签页（仅允许 http/https/about:blank），不切换当前焦点。", WRITE, schema({ url: str("目标网址，默认 about:blank") }), async (args) => {
      const url = validateNavigationUrl(args.url || "about:blank");
      const res = await cdp.send("Target.createTarget", { url, background: true });
      return okJson({ target_id: res.targetId, url, background: true });
    }),
    tool("close_tab", "关闭指定 target_id 的 Chrome 标签页。", WRITE, schema({ target_id: str("目标标签页 ID") }, ["target_id"]), async (args) => {
      const targetId = requireTargetId(args);
      const res = await cdp.send("Target.closeTarget", { targetId });
      cdp.dropTarget(targetId);
      return okJson({ target_id: targetId, closed: Boolean(res.success ?? true) });
    }),
    tool("navigate", "将指定标签页导航到目标网址（仅允许 http/https/about:blank）。", WRITE, schema({ target_id: str("目标标签页 ID"), url: str("目标网址") }, ["target_id", "url"]), async (args) => {
      const targetId = requireTargetId(args);
      const url = validateNavigationUrl(args.url);
      return cdp.withTab(targetId, async (state) => {
        const loadWait = cdp.waitForEvent(state.sessionId, "Page.loadEventFired");
        const res = await cdp.send("Page.navigate", { url }, state.sessionId);
        if (res.errorText) { loadWait.cancel(); return errText(`导航失败：${res.errorText}`); }
        await loadWait.promise;
        state.refs.clear();
        return okJson({ target_id: targetId, url, frame_id: res.frameId || "" });
      });
    }),
    tabTool(cdp, "snapshot", "获取指定标签页的无障碍结构树快照并为元素分配引用编号（e1、e2…）。", READ, schema({ target_id: str("目标标签页 ID") }, ["target_id"]), async (args, state) => {
      await cdp.enableDomain(state, "Accessibility");
      const res = await cdp.send("Accessibility.getFullAXTree", {}, state.sessionId);
      const wrapped = `[${UNTRUSTED_PAGE_NOTICE}]\n<page_content>\n${buildSnapshotTree(res.nodes, state.refs)}\n</page_content>`;
      return { content: [{ type: "text", text: capUtf8Text(wrapped, MAX_TEXT_BYTES).text }] };
    }),
    tabTool(cdp, "screenshot", "截取指定标签页的 JPEG 图像（上限 2 MB）。", READ, schema({ target_id: str("目标标签页 ID"), full_page: bool("是否整页截图"), quality: num("JPEG 质量 10-95") }, ["target_id"]), async (args, state) => {
      const q = Number.isFinite(Number(args.quality)) ? Math.min(95, Math.max(10, Math.round(Number(args.quality)))) : 80;
      const params = { format: "jpeg", quality: q, captureBeyondViewport: Boolean(args.full_page) };
      let res = await cdp.send("Page.captureScreenshot", params, state.sessionId);
      let bytes = Buffer.from(res.data || "", "base64").length;
      if (bytes > MAX_SCREENSHOT_BYTES && q > 40) {
        res = await cdp.send("Page.captureScreenshot", { ...params, quality: 40 }, state.sessionId);
        bytes = Buffer.from(res.data || "", "base64").length;
      }
      if (bytes > MAX_SCREENSHOT_BYTES) return errText("截图体积超过 2 MB 上限，请关闭 full_page 或缩小窗口后重试。");
      return { content: [{ type: "text", text: UNTRUSTED_PAGE_NOTICE }, { type: "image", data: res.data || "", mimeType: "image/jpeg" }] };
    }),
    tabTool(cdp, "click", "在指定标签页中点击由 ref 或 CSS selector 定位的元素。", WRITE, schema({ target_id: str("目标标签页 ID"), ref: str("元素引用"), selector: str("CSS 选择器") }, ["target_id"]), async (args, state) => {
      const targetId = requireTargetId(args);
      const backendNodeId = await resolveBackendNodeId(cdp, state, args);
      const resolved = await cdp.send("DOM.resolveNode", { backendNodeId }, state.sessionId);
      if (resolved.object?.objectId) {
        await cdp.send("Runtime.callFunctionOn", { objectId: resolved.object.objectId, functionDeclaration: "function(){this.scrollIntoView?.({block:'center'});}" }, state.sessionId);
      }
      const q = (await cdp.send("DOM.getBoxModel", { backendNodeId }, state.sessionId)).model?.content;
      if (!Array.isArray(q) || q.length < 8) throw new Error("无法获取目标元素的可见坐标区域。");
      const x = (q[0] + q[2] + q[4] + q[6]) / 4;
      const y = (q[1] + q[3] + q[5] + q[7]) / 4;
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, state.sessionId);
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, state.sessionId);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, state.sessionId);
      return okJson({ clicked: true, target_id: targetId, x, y });
    }),
    tabTool(cdp, "type_text", "在指定标签页中输入文字，可选先聚焦、清空原内容并回车提交。", WRITE, schema({ target_id: str("目标标签页 ID"), text: str("要输入的文本"), ref: str("元素引用"), selector: str("CSS 选择器"), clear: bool("清空原值"), submit: bool("回车提交") }, ["target_id", "text"]), async (args, state) => {
      const targetId = requireTargetId(args);
      if (typeof args.text !== "string") throw new Error("缺少必填参数 text。");
      if (args.ref || args.selector) {
        const backendNodeId = await resolveBackendNodeId(cdp, state, args);
        const resolved = await cdp.send("DOM.resolveNode", { backendNodeId }, state.sessionId);
        if (resolved.object?.objectId) {
          const fn = args.clear ? "function(){this.focus?.();if('value' in this){this.value='';this.dispatchEvent(new Event('input',{bubbles:true}));}}" : "function(){this.focus?.();}";
          await cdp.send("Runtime.callFunctionOn", { objectId: resolved.object.objectId, functionDeclaration: fn }, state.sessionId);
        }
      }
      await cdp.send("Input.insertText", { text: args.text }, state.sessionId);
      if (args.submit) {
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, state.sessionId);
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, state.sessionId);
      }
      return okJson({ typed: true, target_id: targetId, length: args.text.length });
    }),
    tabTool(cdp, "press_key", "向指定标签页发送单个按键或组合键（如 Enter、Control+a）。", WRITE, schema({ target_id: str("目标标签页 ID"), key: str("按键或组合键") }, ["target_id", "key"]), async (args, state) => {
      const targetId = requireTargetId(args);
      const info = parseKeyChord(args.key);
      const base = { key: info.key, modifiers: info.modifiers, ...(info.code ? { code: info.code } : {}), ...(info.windowsVirtualKeyCode ? { windowsVirtualKeyCode: info.windowsVirtualKeyCode } : {}) };
      await cdp.send("Input.dispatchKeyEvent", { ...base, type: "keyDown", ...(info.text ? { text: info.text } : {}) }, state.sessionId);
      await cdp.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, state.sessionId);
      return okJson({ pressed: true, target_id: targetId, key: args.key });
    }),
    tabTool(cdp, "evaluate", "在指定标签页中执行 JavaScript 表达式并返回结果。", WRITE, schema({ target_id: str("目标标签页 ID"), expression: str("JS 表达式") }, ["target_id", "expression"]), async (args, state) => {
      const expression = typeof args.expression === "string" ? args.expression : "";
      if (!expression.trim()) throw new Error("缺少必填参数 expression。");
      const res = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, state.sessionId);
      if (res.exceptionDetails) return errText(`脚本执行出错：${res.exceptionDetails.exception?.description || res.exceptionDetails.text || "脚本执行异常"}`);
      const value = res.result?.value !== undefined ? res.result.value : res.result?.description ?? null;
      return okJson({ notice: UNTRUSTED_PAGE_NOTICE, value });
    }),
    tabTool(cdp, "console_messages", "查看指定标签页捕获到的控制台日志与未捕获异常。", READ, schema({ target_id: str("目标标签页 ID"), clear: bool("读取后清空缓存") }, ["target_id"]), async (args, state) => {
      const targetId = requireTargetId(args);
      await cdp.enableDomain(state, "Runtime");
      const messages = state.consoleLog.slice();
      if (args.clear) state.consoleLog.length = 0;
      return okJson({ notice: UNTRUSTED_PAGE_NOTICE, target_id: targetId, messages });
    }),
  ];
}
