import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
// lib/errors.ts
/** 读取捕获到的错误；不是对象时各项为空。 */
function errorInfo(err) {
	return err !== null && typeof err === "object" ? err : {};
}
/** 带 HTTP 状态的请求失败。 */
var HttpError = class extends Error {
	status;
	retryAfterMs;
	permanent;
	constructor(message, info = {}) {
		super(message);
		Object.assign(this, info);
	}
};
// lib/mcp-stdio.ts
var PROTOCOL_VERSION = "2025-11-25";
var SUPPORTED_VERSIONS = /* @__PURE__ */ new Set([
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05"
]);
function negotiateVersion(requested) {
	if (typeof requested !== "string" || !requested) return PROTOCOL_VERSION;
	if (SUPPORTED_VERSIONS.has(requested)) return requested;
	if (/^\d{4}-\d{2}-\d{2}$/.test(requested) && requested <= "2025-11-25") return requested;
	return PROTOCOL_VERSION;
}
function formatToolResult(value) {
	if (value && typeof value === "object" && "content" in value && Array.isArray(value.content)) return value;
	if (typeof value === "string") return { content: [{
		type: "text",
		text: value
	}] };
	if (value === void 0 || value === null) return { content: [{
		type: "text",
		text: ""
	}] };
	return { content: [{
		type: "text",
		text: JSON.stringify(value)
	}] };
}
function formatResourceContents(uri, mimeType, value) {
	if (value && typeof value === "object" && "contents" in value && Array.isArray(value.contents)) return { contents: value.contents };
	if (typeof value === "string") {
		const item = {
			uri,
			text: value
		};
		if (mimeType) item.mimeType = mimeType;
		return { contents: [item] };
	}
	if (value && typeof value === "object") {
		const item = {
			uri,
			...value
		};
		if (!item.mimeType && mimeType) item.mimeType = mimeType;
		return { contents: [item] };
	}
	const item = {
		uri,
		text: ""
	};
	if (mimeType) item.mimeType = mimeType;
	return { contents: [item] };
}
function serializeToolDef(tool) {
	const def = {
		name: tool.name,
		description: tool.description || "",
		inputSchema: tool.inputSchema || {
			type: "object",
			properties: {}
		}
	};
	if (tool.title !== void 0) def.title = tool.title;
	if (tool.annotations !== void 0) def.annotations = tool.annotations;
	if (tool._meta !== void 0) def._meta = tool._meta;
	return def;
}
function serializeResourceDef(res) {
	const def = {
		uri: res.uri,
		name: res.name || res.uri
	};
	if (res.description !== void 0) def.description = res.description;
	if (res.mimeType !== void 0) def.mimeType = res.mimeType;
	if (res._meta !== void 0) def._meta = res._meta;
	return def;
}
/** 启动基于 stdio 的 MCP 服务。 */
function serve(opts) {
	const { name, version, instructions, tools = [], resources = [], input = process.stdin, output = process.stdout, onClose } = opts;
	const toolMap = new Map(tools.map((t) => [t.name, t]));
	const resourceMap = new Map(resources.map((r) => [r.uri, r]));
	let closed = false;
	let buffer = "";
	function sendRaw(obj) {
		if (closed || output.destroyed || output.writableEnded) return;
		output.write(JSON.stringify(obj) + "\n");
	}
	function sendResult(id, result) {
		sendRaw({
			jsonrpc: "2.0",
			id,
			result
		});
	}
	function sendError(id, code, message) {
		sendRaw({
			jsonrpc: "2.0",
			id: id ?? null,
			error: {
				code,
				message
			}
		});
	}
	async function handleMessage(msg) {
		if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
			if (msg && msg.id !== void 0) sendError(msg.id, -32600, "无效的 JSON-RPC 请求");
			return;
		}
		const { id, method, params } = msg;
		const isNotification = id === void 0;
		if (typeof method !== "string") {
			if (!isNotification) sendError(id, -32600, "缺少 method 字段");
			return;
		}
		if (method === "notifications/initialized" || method.startsWith("notifications/")) return;
		if (isNotification) return;
		switch (method) {
			case "initialize": {
				const capabilities = {};
				if (tools.length > 0) capabilities.tools = {};
				if (resources.length > 0) capabilities.resources = {};
				const result = {
					protocolVersion: negotiateVersion(params?.protocolVersion),
					capabilities,
					serverInfo: {
						name: name || "agentre-plugin",
						version: version || "0.1.0"
					}
				};
				if (instructions) result.instructions = instructions;
				sendResult(id, result);
				return;
			}
			case "ping":
				sendResult(id, {});
				return;
			case "tools/list":
				sendResult(id, { tools: tools.map(serializeToolDef) });
				return;
			case "tools/call": {
				const toolName = params?.name;
				const tool = typeof toolName === "string" ? toolMap.get(toolName) : void 0;
				if (!tool) {
					sendError(id, -32602, `未知工具：${String(toolName || "")}`);
					return;
				}
				try {
					sendResult(id, formatToolResult(await tool.handler(params?.arguments || {})));
				} catch (err) {
					const { message } = errorInfo(err);
					sendResult(id, {
						isError: true,
						content: [{
							type: "text",
							text: typeof message === "string" && message.trim() ? message.trim() : "工具执行失败，请检查插件配置与日志后重试"
						}]
					});
				}
				return;
			}
			case "resources/list":
				sendResult(id, { resources: resources.map(serializeResourceDef) });
				return;
			case "resources/read": {
				const uri = params?.uri;
				const res = typeof uri === "string" ? resourceMap.get(uri) : void 0;
				if (typeof uri !== "string" || !res) {
					sendError(id, -32002, `未找到资源：${String(uri || "")}`);
					return;
				}
				try {
					const content = await res.read(uri);
					sendResult(id, formatResourceContents(uri, res.mimeType, content));
				} catch (err) {
					const { message } = errorInfo(err);
					sendError(id, -32603, typeof message === "string" && message.trim() ? message.trim() : "读取资源失败，请稍后重试");
				}
				return;
			}
			default: sendError(id, -32601, `不支持的方法：${method}`);
		}
	}
	function onData(chunk) {
		buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
		let newlineIndex;
		while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, newlineIndex).trim();
			buffer = buffer.slice(newlineIndex + 1);
			if (!line) continue;
			let parsed;
			try {
				parsed = JSON.parse(line);
			} catch {
				sendError(null, -32700, "JSON 解析失败");
				continue;
			}
			Promise.resolve(handleMessage(parsed)).catch(() => {
				if (parsed && parsed.id !== void 0) sendError(parsed.id, -32603, "内部错误");
			});
		}
	}
	function cleanup() {
		if (closed) return;
		closed = true;
		input.off("data", onData);
		input.off("end", cleanup);
		input.off("close", cleanup);
		if (typeof onClose === "function") try {
			onClose();
		} catch {}
	}
	input.on("data", onData);
	input.on("end", cleanup);
	input.on("close", cleanup);
	if (typeof input.resume === "function") input.resume();
	return { close: cleanup };
}
// lib/agrctl.ts
var ALREADY_HANDLED_RE = /already|handled|resolved|expired|not\s+found|已处理|已过期|不存在/i;
var NOT_BOUND_RE = /not_bound|not\s+bound|未绑定/i;
var AGENT_NOT_ALLOWED_RE = /agent_not_allowed|agent\s+not\s+allowed|未授权.*agent/i;
var NOT_ALLOWED_RE = /not_allowed|not\s+allowed|cannot\s+call|不允许|未开启/i;
var BUSY_RE = /\bbusy\b|too\s+many\s+concurrent|并发|同时最多/i;
var OFFLINE_RE = /\boffline\b|unreachable|not\s+running|离线|无法连接/i;
var KNOWN_CODES = /* @__PURE__ */ new Set([
	"not_bound",
	"not_allowed",
	"agent_not_allowed",
	"busy",
	"offline",
	"already_handled"
]);
function extractJsonCode(text) {
	const trimmed = String(text || "").trim();
	if (!trimmed || !trimmed.startsWith("{")) return "";
	try {
		const parsed = JSON.parse(trimmed);
		return (typeof parsed?.code === "string" ? parsed.code : typeof parsed?.error?.code === "string" ? parsed.error.code : "").trim().toLowerCase();
	} catch {
		return "";
	}
}
function classifyErrorCode(exitCode, stderr, stdout) {
	if (exitCode === 3) return "not_bound";
	const jsonCode = extractJsonCode(stderr) || extractJsonCode(stdout);
	if (jsonCode && KNOWN_CODES.has(jsonCode)) return jsonCode;
	if (jsonCode === "expired" || jsonCode === "not_found") return "already_handled";
	const text = String(stderr || "");
	if (NOT_BOUND_RE.test(text)) return "not_bound";
	if (AGENT_NOT_ALLOWED_RE.test(text)) return "agent_not_allowed";
	if (NOT_ALLOWED_RE.test(text)) return "not_allowed";
	if (BUSY_RE.test(text)) return "busy";
	if (OFFLINE_RE.test(text)) return "offline";
	if (ALREADY_HANDLED_RE.test(text)) return "already_handled";
	return "unknown";
}
var AgrctlError = class extends Error {
	exitCode;
	stderr;
	code;
	notBound;
	alreadyHandled;
	constructor(message, { exitCode = 1, stderr = "", stdout = "", code } = {}) {
		super(message);
		this.name = "AgrctlError";
		this.exitCode = exitCode;
		this.stderr = stderr;
		this.code = code || classifyErrorCode(exitCode, stderr, stdout);
		this.notBound = this.code === "not_bound";
		this.alreadyHandled = this.code === "already_handled";
	}
};
function parseMaybeJson(stdout) {
	const trimmed = (stdout || "").trim();
	if (!trimmed) return {};
	try {
		return JSON.parse(trimmed);
	} catch {
		return { raw: trimmed };
	}
}
/** 创建 agrctl 调用客户端。 */
function createAgrctl(opts = {}) {
	const bin = opts.bin || "agrctl";
	const timeoutMs = opts.timeoutMs ?? 3e4;
	function run(args) {
		return new Promise((resolve, reject) => {
			execFile(bin, args, {
				env: opts.env || process.env,
				timeout: timeoutMs,
				maxBuffer: 4194304
			}, (err, stdout, stderr) => {
				if (err) {
					const exitCode = typeof err.code === "number" ? err.code : 1;
					const errText = String(stderr || "").trim();
					const outText = String(stdout || "").trim();
					reject(new AgrctlError(errText || err.message || "agrctl 执行失败", {
						exitCode,
						stderr: errText,
						stdout: outText
					}));
					return;
				}
				resolve(String(stdout || ""));
			});
		});
	}
	return {
		/** 兑换 6 位绑定验证码。 */
		async bind({ code, as, name }) {
			return parseMaybeJson(await run([
				"bind",
				"--code",
				String(code),
				"--as",
				String(as),
				"--name",
				String(name || as)
			]));
		},
		/** 使用指定 agent 开启新会话。 */
		async sendNew({ agent, as, text, wait = false }) {
			const args = [
				"send",
				"--agent",
				String(agent),
				"--as",
				String(as),
				"-o",
				"json"
			];
			if (wait) args.push("--wait");
			args.push("--", String(text));
			const parsed = parseMaybeJson(await run(args));
			if (parsed.conversationId) return parsed;
			if (parsed.raw) return { conversationId: parsed.raw };
			return parsed;
		},
		/** 向已有会话发送消息。 */
		async sendSession({ session, as, text, steer = false }) {
			const args = [
				"send",
				"--session",
				String(session),
				"--as",
				String(as)
			];
			if (steer) args.push("--steer");
			args.push("-o", "json", "--", String(text));
			return parseMaybeJson(await run(args));
		},
		/** 查询会话当前等待中的审批或提问。 */
		async pending({ session, as }) {
			const args = [
				"pending",
				"--session",
				String(session)
			];
			if (as) args.push("--as", String(as));
			args.push("-o", "json");
			return parseMaybeJson(await run(args));
		},
		/** 回答等待中的审批或提问（专用身份一律按单次允许）。 */
		async answer({ session, requestId, as, allow = false, deny = false, text }) {
			const args = [
				"answer",
				String(session),
				String(requestId)
			];
			if (allow) args.push("--allow");
			else if (deny) args.push("--deny");
			else if (text !== void 0) args.push("--text", String(text));
			else throw new Error("answer 需要指定 allow、deny 或 text");
			args.push("--as", String(as));
			return parseMaybeJson(await run(args));
		},
		/** 停止正在运行的回合（专用身份仅允许停止本插件发起的会话）。 */
		async stop({ session, as }) {
			return parseMaybeJson(await run([
				"stop",
				String(session),
				"--as",
				String(as),
				"-o",
				"json"
			]));
		}
	};
}
// lib/bridge.ts
var MAX_SEEN_EVENTS = 1e3;
var MAX_MSG_MAP = 500;
var MAX_PENDING_MAP = 500;
var MAX_CHOICE_MAP = 500;
var MAX_OWNED_SESSIONS = 500;
var MAX_KNOWN_SESSIONS = 50;
var MAX_DELIVERY_QUEUE_PER_CHAT = 100;
var MAX_ENDED_TURNS = 500;
var DEFAULT_DELIVERY_MAX_AGE_MS = 18e5;
var DEFAULT_DELIVERY_BACKOFF_BASE_MS = 1e3;
var DEFAULT_DELIVERY_BACKOFF_MAX_MS = 6e4;
var UNBOUND_REPLY = "尚未绑定。请在 Agentre 插件设置中点击「绑定」，然后把 6 位验证码直接发给我。";
var UNSUPPORTED_CONTENT_REPLY = "暂不支持图片、语音、文件或贴纸，请直接发送文字消息。";
var CREATE_DISABLED_REPLY = "未开启「开新会话」权限。请在 Agentre 插件的「通知与回复」设置中打开「开新会话」并选择默认 Agent。";
var NO_DEFAULT_AGENT_REPLY = "尚未选择默认 Agent。请在 Agentre 插件的「通知与回复」设置中选择默认 Agent，或使用 /agents 选择。";
var HELP_TEXT = [
	"直接发送文字即可继续当前会话；尚无会话时会自动用默认 Agent 开启新对话。",
	"",
	"常用命令：",
	"/new [Agent 名称] [消息] — 开启新对话（不带消息则下一条消息开启）",
	"/agents — 通过按钮选择要使用的 Agent",
	"/sessions — 查看最近 10 个会话并切换",
	"/stop — 停止当前会话正在运行的回合",
	"/help — 查看本帮助",
	"",
	"提示：回复任意一条通知消息，会将内容发到对应会话并将其设为当前会话。"
].join("\n");
/** 创建带密钥遮盖的日志器（只输出到 stderr，防止污染 MCP stdio）。 */
function createLogger(opts = {}) {
	const prefix = opts.prefix ? `[${opts.prefix}] ` : "";
	const stream = opts.stream || process.stderr;
	const secretSet = new Set((opts.secrets || []).filter((s) => typeof s === "string" && s.length > 0));
	function redact(text) {
		let out = String(text ?? "");
		for (const secret of secretSet) if (secret && out.includes(secret)) out = out.split(secret).join("***");
		return out;
	}
	function write(level, msg) {
		try {
			stream.write(`${prefix}${level}: ${redact(msg)}\n`);
		} catch {}
	}
	return {
		addSecret(s) {
			if (typeof s === "string" && s.length > 0) secretSet.add(s);
		},
		redact,
		info: (msg) => write("INFO", msg),
		warn: (msg) => write("WARN", msg),
		error: (msg) => write("ERROR", msg)
	};
}
/** 按最大长度切分文本，尽量在换行或空格处断开，且不拆断 UTF-16 代理对。 */
function splitMessage(text, maxLen = 4096) {
	const str = String(text ?? "");
	if (str.length <= maxLen) return [str];
	const chunks = [];
	let offset = 0;
	while (offset < str.length) {
		if (offset + maxLen >= str.length) {
			chunks.push(str.slice(offset));
			break;
		}
		let end = offset + maxLen;
		const minBreak = offset + Math.floor(maxLen / 2);
		const nl = str.lastIndexOf("\n", end);
		if (nl > minBreak) end = nl + 1;
		else {
			const sp = str.lastIndexOf(" ", end);
			if (sp > minBreak) end = sp + 1;
		}
		const lastCode = str.charCodeAt(end - 1);
		if (lastCode >= 55296 && lastCode <= 56319 && end > offset + 1) end -= 1;
		chunks.push(str.slice(offset, end));
		offset = end;
	}
	return chunks;
}
/** 将非 owned 或带交互/状态的 Agentre Event 格式化为简短通知文本。 */
function formatEventText(event, opts = {}) {
	const kind = event?.kind || "";
	const pending = event?.pending;
	let heading = "通知";
	if (kind === "turn.ended") heading = "回合已完成";
	else if (kind === "session.waiting") heading = pending?.type === "question" ? "等待回答" : "等待审批";
	else if (kind === "session.failed") heading = "会话出错";
	else if (kind === "app.stopped") heading = "应用已停止";
	const titlePart = event?.title || event?.app?.name || "";
	const lines = [titlePart ? `【${heading}】${titlePart}` : `【${heading}】`];
	const meta = [];
	if (event?.agent?.name) meta.push(`Agent：${event.agent.name}`);
	if (event?.device?.name) meta.push(`设备：${event.device.name}`);
	if (meta.length > 0) lines.push(meta.join(" · "));
	if (pending) {
		if (pending.tool) lines.push(`工具：${pending.tool}`);
		if (pending.summary) lines.push(`内容：${pending.summary}`);
		if (!opts.resolved) {
			const canReply = Boolean(opts?.can?.reply);
			const canApprove = Boolean(opts?.can?.approve);
			if (pending.type === "question") {
				if (canReply) {
					if (Array.isArray(pending.options) && pending.options.length > 0) lines.push("请点击下方选项，或直接回复本条消息输入回答。");
					else lines.push("请直接回复本条消息输入回答。");
				} else lines.push("请在 Agentre 中处理此提问。");
			} else if (!canApprove) lines.push("请在 Agentre 中处理此审批。");
		}
	}
	if (event?.error) lines.push(`错误：${event.error}`);
	if (event?.body) lines.push("", String(event.body));
	if (event?.url) lines.push("", `链接：${event.url}`);
	return lines.join("\n");
}
/**
* 将 agrctl 错误码映射为清晰的中文提示（不透出原始英文 stderr）。
*/
function mapAgrctlError(err, action = "reply") {
	const { code } = errorInfo(err);
	if (code === "not_bound") return UNBOUND_REPLY;
	if (code === "already_handled") return "该请求已被处理或已过期。";
	if (code === "agent_not_allowed") return "该 Agent 未在允许列表中。请在 Agentre 插件的「通知与回复」设置中勾选该 Agent，或使用 /agents 选择其他 Agent。";
	if (code === "busy") return "当前同时运行的会话已达上限（最多 3 个），请等待现有会话完成或使用 /stop 停止后再试。";
	if (code === "offline") return "目标设备当前离线，暂时无法处理请求，请待设备上线后重试。";
	if (code === "not_allowed") {
		if (action === "create") return CREATE_DISABLED_REPLY;
		if (action === "approve") return "未开启「审批」权限。请在 Agentre 插件的「通知与回复」设置中打开「允许一次或拒绝」。";
		if (action === "stop") return "当前无法停止该会话（仅支持停止由此插件发起的会话）。";
		return "未开启「回复会话」权限。请在 Agentre 插件的「通知与回复」设置中打开「回复会话、回答提问」。";
	}
	if (action === "bind") return "绑定失败：验证码无效或已过期，请在 Agentre 重新获取 6 位验证码。";
	if (action === "create") return "开启新会话失败，请稍后重试。";
	if (action === "stop") return "停止回合失败，请稍后重试。";
	if (action === "approve") return "操作失败，请稍后重试。";
	return "发送消息失败，请稍后重试。";
}
function pruneObjectEntries(obj, maxKeys) {
	const keys = Object.keys(obj);
	if (keys.length <= maxKeys) return;
	const excess = keys.length - maxKeys;
	for (let i = 0; i < excess; i++) delete obj[keys[i]];
}
function normalizeContext(ctx) {
	if (!ctx || typeof ctx !== "object") return null;
	const people = Array.isArray(ctx.people) ? ctx.people.filter((p) => p != null).filter((p) => p.externalId !== void 0 && p.externalId !== null && String(p.externalId) !== "").map((p) => ({
		externalId: String(p.externalId),
		name: String(p.name || p.externalId)
	})) : [];
	const agents = Array.isArray(ctx.agents) ? ctx.agents.filter((a) => a != null).filter((a) => a.syncId !== void 0 && a.syncId !== null && String(a.syncId) !== "").map((a) => ({
		syncId: String(a.syncId),
		name: String(a.name || a.syncId)
	})) : [];
	const defaultAgent = ctx.defaultAgent && typeof ctx.defaultAgent === "object" && ctx.defaultAgent.syncId ? {
		syncId: String(ctx.defaultAgent.syncId),
		name: String(ctx.defaultAgent.name || ctx.defaultAgent.syncId)
	} : null;
	const canObj = ctx.can && typeof ctx.can === "object" ? ctx.can : {};
	return {
		people,
		agents,
		defaultAgent,
		can: {
			reply: Boolean(canObj.reply),
			approve: Boolean(canObj.approve),
			create: Boolean(canObj.create)
		}
	};
}
/**
* 创建持久化到 PLUGIN_DATA 的轻量状态仓库。
* 接收者名单完全以最新 envelope 的 context.people 为准；peers 仅用于记录 externalId → chatId 的寻址映射。
*/
function createStateStore(dataDir = "") {
	const filePath = dataDir ? path.join(dataDir, "state.json") : "";
	const state = {
		seenEventIds: [],
		context: null,
		peers: {},
		currentSessionByChat: {},
		pendingAgentByChat: {},
		ownedSessions: {},
		knownSessions: [],
		msgToSession: {},
		msgToQuestion: {},
		pendingMap: {},
		choiceMap: {},
		deliveryQueue: {},
		meta: {}
	};
	if (filePath) try {
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed.seenEventIds)) state.seenEventIds = parsed.seenEventIds.slice(-1e3);
		if (parsed.context && typeof parsed.context === "object") state.context = normalizeContext(parsed.context);
		if (parsed.peers && typeof parsed.peers === "object") state.peers = parsed.peers;
		if (parsed.currentSessionByChat && typeof parsed.currentSessionByChat === "object") state.currentSessionByChat = parsed.currentSessionByChat;
		if (parsed.pendingAgentByChat && typeof parsed.pendingAgentByChat === "object") state.pendingAgentByChat = parsed.pendingAgentByChat;
		if (parsed.ownedSessions && typeof parsed.ownedSessions === "object") state.ownedSessions = parsed.ownedSessions;
		if (Array.isArray(parsed.knownSessions)) state.knownSessions = parsed.knownSessions.slice(0, MAX_KNOWN_SESSIONS);
		if (parsed.msgToSession && typeof parsed.msgToSession === "object") state.msgToSession = parsed.msgToSession;
		if (parsed.msgToQuestion && typeof parsed.msgToQuestion === "object") state.msgToQuestion = parsed.msgToQuestion;
		if (parsed.pendingMap && typeof parsed.pendingMap === "object") state.pendingMap = parsed.pendingMap;
		if (parsed.choiceMap && typeof parsed.choiceMap === "object") state.choiceMap = parsed.choiceMap;
		if (parsed.deliveryQueue && typeof parsed.deliveryQueue === "object") {
			for (const [cid, list] of Object.entries(parsed.deliveryQueue)) if (Array.isArray(list) && list.length > 0) state.deliveryQueue[cid] = list.slice(-100);
		}
		if (parsed.meta && typeof parsed.meta === "object") state.meta = parsed.meta;
	} catch {}
	const seenSet = new Set(state.seenEventIds);
	function save() {
		if (!filePath) return;
		try {
			fs.mkdirSync(dataDir, { recursive: true });
			const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(state), { mode: 384 });
			fs.renameSync(tmp, filePath);
		} catch {}
	}
	function upsertKnownSession({ conversationId, title, agentName }) {
		if (!conversationId) return;
		const id = String(conversationId);
		const existingIdx = state.knownSessions.findIndex((s) => s.conversationId === id);
		const prev = existingIdx >= 0 ? state.knownSessions[existingIdx] : null;
		const updated = {
			conversationId: id,
			title: String(title || prev?.title || ""),
			agentName: String(agentName || prev?.agentName || ""),
			at: Date.now()
		};
		if (existingIdx >= 0) state.knownSessions.splice(existingIdx, 1);
		state.knownSessions.unshift(updated);
		if (state.knownSessions.length > MAX_KNOWN_SESSIONS) state.knownSessions.length = MAX_KNOWN_SESSIONS;
		if (updated.title) {
			for (const cur of Object.values(state.currentSessionByChat)) if (cur && cur.conversationId === id && !cur.title) cur.title = updated.title;
		}
	}
	return {
		hasSeenEvent(id) {
			return typeof id === "string" && id.length > 0 && seenSet.has(id);
		},
		markEventSeen(id) {
			if (typeof id !== "string" || !id || seenSet.has(id)) return;
			seenSet.add(id);
			state.seenEventIds.push(id);
			while (state.seenEventIds.length > MAX_SEEN_EVENTS) {
				const dropped = state.seenEventIds.shift();
				if (dropped !== void 0) seenSet.delete(dropped);
			}
			save();
		},
		setContext(ctx) {
			const normalized = normalizeContext(ctx);
			if (!normalized) return;
			state.context = normalized;
			save();
		},
		getContext() {
			return state.context;
		},
		isAuthorizedPerson(externalId) {
			if (!state.context || !Array.isArray(state.context.people)) return false;
			const ext = String(externalId);
			return state.context.people.some((p) => p.externalId === ext);
		},
		removeAuthorizedPerson(externalId) {
			if (!state.context || !Array.isArray(state.context.people)) return;
			const ext = String(externalId);
			const before = state.context.people.length;
			state.context.people = state.context.people.filter((p) => p.externalId !== ext);
			if (state.context.people.length !== before) save();
		},
		/**
		* 仅记录 externalId → chatId 寻址映射，绝不作为已绑定/可推送名单。
		*/
		rememberPeer(externalId, chatId, name = "") {
			const ext = String(externalId);
			const cid = String(chatId);
			if (!ext || !cid) return;
			state.peers[ext] = {
				externalId: ext,
				chatId: cid,
				name: String(name || ext),
				updatedAt: Date.now()
			};
			save();
		},
		forgetPeer(externalId) {
			const ext = String(externalId);
			if (ext in state.peers) {
				delete state.peers[ext];
				save();
			}
		},
		getPeer(externalId) {
			return state.peers[String(externalId)] || null;
		},
		/**
		* 仅返回最新 context.people 中且有已知 chatId 的接收者；首条 envelope 到来前返回空列表。
		*/
		listAuthorizedPeers() {
			if (!state.context || !Array.isArray(state.context.people)) return [];
			const out = [];
			for (const person of state.context.people) {
				const addr = state.peers[person.externalId];
				if (addr && addr.chatId) out.push({
					externalId: person.externalId,
					chatId: addr.chatId,
					name: person.name || addr.name || person.externalId
				});
			}
			return out;
		},
		getCurrentSession(chatId) {
			return state.currentSessionByChat[String(chatId)] || null;
		},
		setCurrentSession(chatId, { conversationId, title, agentName, agentSyncId }) {
			if (!conversationId) return;
			const info = {
				conversationId: String(conversationId),
				title: String(title || ""),
				agentName: String(agentName || ""),
				agentSyncId: String(agentSyncId || ""),
				at: Date.now()
			};
			state.currentSessionByChat[String(chatId)] = info;
			upsertKnownSession(info);
			save();
		},
		clearCurrentSession(chatId) {
			const cid = String(chatId);
			if (cid in state.currentSessionByChat) {
				delete state.currentSessionByChat[cid];
				save();
			}
		},
		getPendingAgent(chatId) {
			return state.pendingAgentByChat[String(chatId)] || null;
		},
		setPendingAgent(chatId, agent) {
			const cid = String(chatId);
			if (!agent || !agent.syncId) delete state.pendingAgentByChat[cid];
			else state.pendingAgentByChat[cid] = {
				syncId: String(agent.syncId),
				name: String(agent.name || agent.syncId)
			};
			save();
		},
		clearPendingAgent(chatId) {
			const cid = String(chatId);
			if (cid in state.pendingAgentByChat) {
				delete state.pendingAgentByChat[cid];
				save();
			}
		},
		recordOwnedSession(conversationId, { chatId, externalId, agentName }) {
			if (!conversationId || !chatId || !externalId) return;
			state.ownedSessions[String(conversationId)] = {
				conversationId: String(conversationId),
				chatId: String(chatId),
				externalId: String(externalId),
				agentName: String(agentName || ""),
				at: Date.now()
			};
			pruneObjectEntries(state.ownedSessions, MAX_OWNED_SESSIONS);
			save();
		},
		getOwnedSession(conversationId) {
			if (!conversationId) return null;
			return state.ownedSessions[String(conversationId)] || null;
		},
		recordKnownSession(info) {
			upsertKnownSession(info);
			save();
		},
		listKnownSessions(limit = 10) {
			return state.knownSessions.slice(0, limit);
		},
		findChatsForSession(conversationId) {
			const id = String(conversationId || "");
			if (!id) return [];
			const chats = /* @__PURE__ */ new Set();
			const owned = state.ownedSessions[id];
			if (owned?.chatId) chats.add(owned.chatId);
			for (const [cid, cur] of Object.entries(state.currentSessionByChat)) if (cur && cur.conversationId === id) chats.add(cid);
			return [...chats];
		},
		/**
		* 记录通知消息与会话/提问的映射，绝不覆盖聊天的当前会话。
		*/
		recordNotification({ messageId, conversationId, title, agentName, pending }) {
			if (!conversationId) return;
			const info = {
				conversationId: String(conversationId),
				title: String(title || ""),
				agentName: String(agentName || ""),
				at: Date.now()
			};
			upsertKnownSession(info);
			if (messageId !== void 0 && messageId !== null && String(messageId) !== "") {
				const mid = String(messageId);
				state.msgToSession[mid] = info;
				pruneObjectEntries(state.msgToSession, MAX_MSG_MAP);
				if (pending && pending.type === "question" && pending.requestId) {
					state.msgToQuestion[mid] = {
						conversationId: String(conversationId),
						requestId: String(pending.requestId),
						summary: String(pending.summary || ""),
						title: info.title,
						agentName: info.agentName
					};
					pruneObjectEntries(state.msgToQuestion, MAX_MSG_MAP);
				}
			}
			save();
		},
		mapMessageToSession(messageId, { conversationId, title, agentName }) {
			if (!messageId || !conversationId) return;
			state.msgToSession[String(messageId)] = {
				conversationId: String(conversationId),
				title: String(title || ""),
				agentName: String(agentName || ""),
				at: Date.now()
			};
			pruneObjectEntries(state.msgToSession, MAX_MSG_MAP);
			save();
		},
		getSessionForMessage(messageId) {
			if (messageId === void 0 || messageId === null) return null;
			return state.msgToSession[String(messageId)] || null;
		},
		getQuestionForMessage(messageId) {
			if (messageId === void 0 || messageId === null) return null;
			return state.msgToQuestion[String(messageId)] || null;
		},
		createPending({ conversationId, requestId, type, tool, summary, options, event }) {
			const shortId = crypto.randomBytes(6).toString("hex");
			state.pendingMap[shortId] = {
				shortId,
				conversationId: String(conversationId),
				requestId: String(requestId),
				type: type || "approval",
				tool: tool || "",
				summary: summary || "",
				options: Array.isArray(options) ? options.map(String) : [],
				event: event || null,
				chatId: "",
				messageId: "",
				resolved: false,
				resultText: "",
				createdAt: Date.now()
			};
			pruneObjectEntries(state.pendingMap, MAX_PENDING_MAP);
			save();
			return shortId;
		},
		attachPendingMessage(shortId, { chatId, messageId }) {
			const entry = state.pendingMap[shortId];
			if (!entry) return;
			entry.chatId = String(chatId || "");
			entry.messageId = String(messageId || "");
			save();
		},
		getPending(shortId) {
			return state.pendingMap[String(shortId)] || null;
		},
		markPendingResolved(shortId, resultText) {
			const entry = state.pendingMap[String(shortId)];
			if (!entry) return;
			entry.resolved = true;
			entry.resultText = String(resultText || "");
			save();
		},
		createChoice(payload) {
			const shortId = crypto.randomBytes(6).toString("hex");
			state.choiceMap[shortId] = {
				...payload,
				shortId,
				createdAt: Date.now()
			};
			pruneObjectEntries(state.choiceMap, MAX_CHOICE_MAP);
			save();
			return shortId;
		},
		getChoice(shortId) {
			return state.choiceMap[String(shortId)] || null;
		},
		getMeta(key) {
			return state.meta[String(key)];
		},
		setMeta(key, value) {
			state.meta[String(key)] = value;
			save();
		},
		enqueueDelivery(chatId, item) {
			const cid = String(chatId);
			if (!Array.isArray(state.deliveryQueue[cid])) state.deliveryQueue[cid] = [];
			state.deliveryQueue[cid].push(item);
			while (state.deliveryQueue[cid].length > MAX_DELIVERY_QUEUE_PER_CHAT) state.deliveryQueue[cid].shift();
			save();
		},
		peekDelivery(chatId) {
			const q = state.deliveryQueue[String(chatId)];
			return Array.isArray(q) && q.length > 0 ? q[0] : null;
		},
		shiftDelivery(chatId) {
			const cid = String(chatId);
			const q = state.deliveryQueue[cid];
			if (!Array.isArray(q) || q.length === 0) return null;
			const item = q.shift();
			if (q.length === 0) delete state.deliveryQueue[cid];
			save();
			return item;
		},
		updateHeadDelivery(chatId, patch) {
			const q = state.deliveryQueue[String(chatId)];
			if (!Array.isArray(q) || q.length === 0) return;
			Object.assign(q[0], patch);
			save();
		},
		listQueuedChats() {
			return Object.keys(state.deliveryQueue).filter((cid) => Array.isArray(state.deliveryQueue[cid]) && state.deliveryQueue[cid].length > 0);
		}
	};
}
/**
* 解析斜杠命令名（自动去掉 Telegram 群/私聊可能附带的 @botname）。
*/
function parseCommand(text) {
	const m = String(text || "").trim().match(/^\/([a-zA-Z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/);
	if (!m) return null;
	return {
		cmd: m[1].toLowerCase(),
		rest: (m[2] || "").trim()
	};
}
/**
* 从 context.agents 中按名称长度降序做最长前缀匹配（支持含空格的 Agent 名称）。
*/
function matchAgentPrefix(rest, agents) {
	const trimmed = String(rest || "").trim();
	if (!trimmed || !Array.isArray(agents) || agents.length === 0) return {
		agent: null,
		text: trimmed
	};
	const candidates = [];
	for (const ag of agents) {
		if (ag.name) candidates.push({
			key: ag.name,
			agent: ag
		});
		if (ag.syncId && ag.syncId !== ag.name) candidates.push({
			key: ag.syncId,
			agent: ag
		});
	}
	candidates.sort((a, b) => b.key.length - a.key.length);
	const lowerRest = trimmed.toLowerCase();
	for (const { key, agent } of candidates) {
		const lowerKey = key.toLowerCase();
		if (lowerRest === lowerKey) return {
			agent,
			text: ""
		};
		if (lowerRest.startsWith(lowerKey)) {
			const nextCh = trimmed[key.length];
			if (nextCh && /\s/.test(nextCh)) return {
				agent,
				text: trimmed.slice(key.length).trim()
			};
		}
	}
	return {
		agent: null,
		text: trimmed
	};
}
var isNotBound = (err) => err instanceof AgrctlError && err.notBound;
var isAlreadyHandled = (err) => err instanceof AgrctlError && err.alreadyHandled;
/** 创建消息桥接器（Telegram / 飞书共用）。 */
function createBridge(opts) {
	const { agrctl, store, logger, adapter } = opts;
	const deliveryBackoffBaseMs = opts.deliveryBackoffBaseMs ?? DEFAULT_DELIVERY_BACKOFF_BASE_MS;
	const deliveryBackoffMaxMs = opts.deliveryBackoffMaxMs ?? DEFAULT_DELIVERY_BACKOFF_MAX_MS;
	const deliveryMaxAgeMs = opts.deliveryMaxAgeMs ?? DEFAULT_DELIVERY_MAX_AGE_MS;
	const chatQueues = /* @__PURE__ */ new Map();
	const drainingChats = /* @__PURE__ */ new Set();
	const deliveryTimers = /* @__PURE__ */ new Map();
	const endedTurnSeq = /* @__PURE__ */ new Map();
	let turnSeq = 0;
	let stopped = false;
	function markTurnEnded(conversationId) {
		if (!conversationId) return;
		turnSeq += 1;
		const key = String(conversationId);
		endedTurnSeq.delete(key);
		endedTurnSeq.set(key, turnSeq);
		if (endedTurnSeq.size > MAX_ENDED_TURNS) {
			const oldest = endedTurnSeq.keys().next().value;
			if (oldest !== void 0) endedTurnSeq.delete(oldest);
		}
	}
	function isPermanent4xx(err) {
		const { permanent, status } = errorInfo(err);
		if (permanent === true) return true;
		const st = Number(status);
		return Number.isFinite(st) && st >= 400 && st < 500 && st !== 429;
	}
	function resolveOwnedTarget(ev) {
		const startedBy = typeof ev.startedBy === "string" ? ev.startedBy.trim() : "";
		if (startedBy) {
			if (!store.isAuthorizedPerson(startedBy)) return null;
			const peerAddr = store.getPeer(startedBy);
			const owner = store.getOwnedSession(ev.conversationId);
			const chatId = peerAddr?.chatId || (owner?.externalId === startedBy ? owner.chatId : "");
			if (!chatId) return null;
			return {
				externalId: startedBy,
				chatId: String(chatId),
				name: peerAddr?.name || startedBy
			};
		}
		const owner = store.getOwnedSession(ev.conversationId);
		if (!owner || !store.isAuthorizedPerson(owner.externalId)) return null;
		const peerAddr = store.getPeer(owner.externalId);
		const chatId = owner.chatId || peerAddr?.chatId || "";
		if (!chatId) return null;
		return {
			externalId: owner.externalId,
			chatId: String(chatId),
			name: peerAddr?.name || owner.externalId
		};
	}
	function enqueueChat(chatId, fn) {
		const key = String(chatId);
		const next = (chatQueues.get(key) || Promise.resolve()).then(fn, fn);
		const cleanup = next.finally(() => {
			if (chatQueues.get(key) === cleanup) chatQueues.delete(key);
		});
		chatQueues.set(key, cleanup);
		return next;
	}
	async function safeSendText(chatId, text, replyToMessageId) {
		try {
			return await adapter.sendText(String(chatId), text, replyToMessageId);
		} catch (err) {
			logger.error(`发送回复失败（chat=${chatId}）：${errorInfo(err).message || err}`);
			return null;
		}
	}
	function startTyping(chatId, conversationId, userMessageId) {
		if (typeof adapter.startTyping !== "function") return;
		try {
			adapter.startTyping({
				chatId: String(chatId),
				conversationId: conversationId || "",
				userMessageId
			});
		} catch {}
	}
	function stopTyping({ chatId, conversationId }) {
		if (typeof adapter.stopTyping !== "function") return;
		try {
			adapter.stopTyping({
				chatId: chatId ? String(chatId) : "",
				conversationId: conversationId || ""
			});
		} catch {}
	}
	async function deliverOne(item) {
		const peer = {
			externalId: item.externalId,
			chatId: item.chatId,
			name: item.name
		};
		const ev = item.event;
		if (ev.owned === true && ev.kind === "turn.ended") {
			const sent = typeof adapter.sendAnswer === "function" ? await adapter.sendAnswer(peer, ev) : await adapter.sendText(peer.chatId, ev.body ? String(ev.body) : "（本轮无文本输出）");
			if (sent?.messageId !== void 0 && sent?.messageId !== null && ev.conversationId) store.recordNotification({
				messageId: sent.messageId,
				conversationId: ev.conversationId,
				title: ev.title,
				agentName: ev.agent?.name
			});
			return;
		}
		const can = store.getContext()?.can || {
			reply: false,
			approve: false,
			create: false
		};
		let shortId = null;
		if (ev.kind === "session.waiting" && ev.pending && ev.pending.requestId && ev.conversationId) {
			if (ev.pending.type === "question" ? Boolean(can.reply) : Boolean(can.approve)) {
				shortId = item.shortId || store.createPending({
					conversationId: ev.conversationId,
					requestId: ev.pending.requestId,
					type: ev.pending.type || "approval",
					tool: ev.pending.tool,
					summary: ev.pending.summary,
					options: ev.pending.options,
					event: ev
				});
				if (!item.shortId) {
					item.shortId = shortId;
					store.updateHeadDelivery(item.chatId, { shortId });
				}
			}
		}
		const messageId = (await adapter.sendNotification(peer, ev, shortId, { can }))?.messageId;
		if (shortId && messageId !== void 0 && messageId !== null) store.attachPendingMessage(shortId, {
			chatId: peer.chatId,
			messageId
		});
		if (ev.conversationId) store.recordNotification({
			messageId,
			conversationId: ev.conversationId,
			title: ev.title,
			agentName: ev.agent?.name,
			pending: ev.pending?.type === "question" && !can.reply ? null : ev.pending
		});
	}
	function scheduleChatDrain(chatId, delayMs = 0) {
		if (stopped) return;
		const cid = String(chatId);
		if (drainingChats.has(cid)) return;
		const existingTimer = deliveryTimers.get(cid);
		if (existingTimer) {
			clearTimeout(existingTimer);
			deliveryTimers.delete(cid);
		}
		if (delayMs <= 0) {
			queueMicrotask(() => {
				if (!stopped) drainChat(cid);
			});
			return;
		}
		const timer = setTimeout(() => {
			deliveryTimers.delete(cid);
			if (!stopped) drainChat(cid);
		}, delayMs);
		if (typeof timer.unref === "function") timer.unref();
		deliveryTimers.set(cid, timer);
	}
	async function drainChat(chatId) {
		const cid = String(chatId);
		if (stopped || drainingChats.has(cid)) return;
		drainingChats.add(cid);
		let scheduleLaterMs = null;
		try {
			while (!stopped) {
				const item = store.peekDelivery(cid);
				if (!item) break;
				if (Date.now() - (item.enqueuedAt || 0) > deliveryMaxAgeMs) {
					logger.warn(`事件投递超时（超过 30 分钟），已丢弃（event=${item.event?.id || ""}）`);
					store.shiftDelivery(cid);
					continue;
				}
				if (!store.isAuthorizedPerson(item.externalId)) {
					store.shiftDelivery(cid);
					continue;
				}
				const waitMs = (item.nextAttemptAt || 0) - Date.now();
				if (waitMs > 0) {
					scheduleLaterMs = waitMs;
					break;
				}
				try {
					await deliverOne(item);
					store.shiftDelivery(cid);
				} catch (err) {
					const { status, message, retryAfterMs } = errorInfo(err);
					if (isPermanent4xx(err)) {
						logger.warn(`推送失败（永久错误 ${status ?? "4xx"}，已丢弃，event=${item.event?.id || ""}）：${message || err}`);
						store.shiftDelivery(cid);
						continue;
					}
					const attempts = (item.attempts || 0) + 1;
					const expDelay = Math.min(deliveryBackoffBaseMs * 2 ** (attempts - 1), deliveryBackoffMaxMs);
					const retryDelay = status === 429 && typeof retryAfterMs === "number" ? Math.min(Math.max(retryAfterMs, deliveryBackoffBaseMs), deliveryBackoffMaxMs) : expDelay;
					store.updateHeadDelivery(cid, {
						attempts,
						nextAttemptAt: Date.now() + retryDelay
					});
					logger.warn(`推送失败，将在 ${retryDelay}ms 后第 ${attempts} 次重试（event=${item.event?.id || ""}）：${message || err}`);
					scheduleLaterMs = retryDelay;
					break;
				}
			}
		} finally {
			drainingChats.delete(cid);
		}
		if (!stopped && scheduleLaterMs !== null) scheduleChatDrain(cid, scheduleLaterMs);
	}
	for (const cid of store.listQueuedChats()) {
		const head = store.peekDelivery(cid);
		scheduleChatDrain(cid, head ? Math.max(0, (head.nextAttemptAt || 0) - Date.now()) : 0);
	}
	async function startNewSession({ cid, ext, agent, text, userMessageId }) {
		const ctx = store.getContext();
		if (ctx && !ctx.can?.create) {
			await safeSendText(cid, CREATE_DISABLED_REPLY);
			return;
		}
		if (!agent || !agent.syncId) {
			await safeSendText(cid, NO_DEFAULT_AGENT_REPLY);
			return;
		}
		const sendSeq = ++turnSeq;
		startTyping(cid, "", userMessageId);
		try {
			const convId = (await agrctl.sendNew({
				agent: agent.syncId,
				as: ext,
				text
			}))?.conversationId || "";
			if (convId) {
				const sessionInfo = {
					conversationId: convId,
					title: "",
					agentName: agent.name || agent.syncId,
					agentSyncId: agent.syncId
				};
				store.setCurrentSession(cid, sessionInfo);
				store.recordOwnedSession(convId, {
					chatId: cid,
					externalId: ext,
					agentName: agent.name
				});
				store.clearPendingAgent(cid);
				if ((endedTurnSeq.get(String(convId)) || 0) > sendSeq) stopTyping({
					chatId: cid,
					conversationId: convId
				});
				else startTyping(cid, convId, userMessageId);
			}
		} catch (err) {
			stopTyping({ chatId: cid });
			if (isNotBound(err)) store.removeAuthorizedPerson(ext);
			else logger.error(`开启新会话失败（agent=${agent.syncId}）：${errorInfo(err).message || err}`);
			await safeSendText(cid, mapAgrctlError(err, "create"));
		}
	}
	async function sendToExistingSession({ cid, ext, session, text, userMessageId, makeCurrent }) {
		startTyping(cid, session.conversationId, userMessageId);
		try {
			await agrctl.sendSession({
				session: session.conversationId,
				as: ext,
				text
			});
			if (makeCurrent) {
				store.setCurrentSession(cid, session);
				store.clearPendingAgent(cid);
			}
		} catch (err) {
			stopTyping({
				chatId: cid,
				conversationId: session.conversationId
			});
			if (isNotBound(err)) store.removeAuthorizedPerson(ext);
			else logger.error(`发送消息到会话失败（session=${session.conversationId}）：${errorInfo(err).message || err}`);
			await safeSendText(cid, mapAgrctlError(err, "reply"));
		}
	}
	async function handleCommand({ cid, ext, cmd, rest, userMessageId }) {
		const ctx = store.getContext();
		if (cmd === "start" || cmd === "help") {
			await safeSendText(cid, HELP_TEXT);
			return;
		}
		if (cmd === "stop") {
			const cur = store.getCurrentSession(cid);
			if (!cur) {
				await safeSendText(cid, "当前没有正在进行的会话。");
				return;
			}
			try {
				const res = await agrctl.stop({
					session: cur.conversationId,
					as: ext
				});
				stopTyping({
					chatId: cid,
					conversationId: cur.conversationId
				});
				if (res && res.stopped === false && res.running === false) await safeSendText(cid, "当前会话没有正在运行的回合。");
				else await safeSendText(cid, "已停止当前回合。");
			} catch (err) {
				stopTyping({
					chatId: cid,
					conversationId: cur.conversationId
				});
				if (isNotBound(err)) store.removeAuthorizedPerson(ext);
				else logger.error(`停止会话失败（session=${cur.conversationId}）：${errorInfo(err).message || err}`);
				await safeSendText(cid, mapAgrctlError(err, "stop"));
			}
			return;
		}
		if (cmd === "agents") {
			if (ctx && !ctx.can?.create) {
				await safeSendText(cid, CREATE_DISABLED_REPLY);
				return;
			}
			const agents = ctx?.agents || [];
			if (agents.length === 0) {
				await safeSendText(cid, "当前没有可用的 Agent，请在 Agentre 插件的「通知与回复」设置中勾选允许使用的 Agent。");
				return;
			}
			const pending = store.getPendingAgent(cid);
			const defaultId = ctx?.defaultAgent?.syncId || "";
			const choices = agents.map((ag) => {
				const isCurrent = pending ? pending.syncId === ag.syncId : ag.syncId === defaultId;
				return {
					shortId: store.createChoice({
						kind: "agent",
						syncId: ag.syncId,
						name: ag.name
					}),
					id: ag.syncId,
					label: isCurrent ? `✓ ${ag.name}` : ag.name,
					marked: isCurrent
				};
			});
			if (typeof adapter.sendChoices === "function") await adapter.sendChoices(cid, {
				kind: "agents",
				title: "选择 Agent",
				prompt: "请选择要用于新对话的 Agent：",
				choices
			});
			else await safeSendText(cid, `可用 Agent：\n${choices.map((c) => `- ${c.label}`).join("\n")}\n使用 /new <Agent名称> 切换。`);
			return;
		}
		if (cmd === "sessions") {
			const list = store.listKnownSessions(10);
			if (list.length === 0) {
				await safeSendText(cid, "暂无已知会话，直接发送消息即可开启新对话。");
				return;
			}
			const curId = store.getCurrentSession(cid)?.conversationId || "";
			const choices = list.map((s) => {
				const isCurrent = s.conversationId === curId;
				const display = s.title || s.agentName || s.conversationId;
				return {
					shortId: store.createChoice({
						kind: "session",
						conversationId: s.conversationId,
						title: s.title,
						agentName: s.agentName
					}),
					id: s.conversationId,
					label: isCurrent ? `✓ ${display}` : display,
					marked: isCurrent
				};
			});
			if (typeof adapter.sendChoices === "function") await adapter.sendChoices(cid, {
				kind: "sessions",
				title: "最近会话",
				prompt: "点击下方按钮切换当前会话（✓ 为当前会话）：",
				choices
			});
			else await safeSendText(cid, `最近会话：\n${choices.map((c) => `- ${c.label}`).join("\n")}`);
			return;
		}
		if (cmd === "new") {
			if (ctx && !ctx.can?.create) {
				await safeSendText(cid, CREATE_DISABLED_REPLY);
				return;
			}
			const agents = ctx?.agents || [];
			if (!rest) {
				store.clearCurrentSession(cid);
				store.clearPendingAgent(cid);
				const defName = ctx?.defaultAgent?.name;
				await safeSendText(cid, defName ? `已准备开启新对话（默认 Agent：${defName}），请直接发送消息。` : "已清空当前会话，请先使用 /agents 选择 Agent 或在设置中指定默认 Agent。");
				return;
			}
			const matched = matchAgentPrefix(rest, agents);
			if (matched.agent) {
				if (!matched.text) {
					store.clearCurrentSession(cid);
					store.setPendingAgent(cid, matched.agent);
					await safeSendText(cid, `已选择 Agent「${matched.agent.name}」，请直接发送消息开启新对话。`);
					return;
				}
				await startNewSession({
					cid,
					ext,
					agent: matched.agent,
					text: matched.text,
					userMessageId
				});
				return;
			}
			if (ctx?.defaultAgent) {
				await startNewSession({
					cid,
					ext,
					agent: ctx.defaultAgent,
					text: rest,
					userMessageId
				});
				return;
			}
			await safeSendText(cid, "未找到该 Agent，请使用 /agents 查看可用的 Agent。");
			return;
		}
		await safeSendText(cid, `未知命令 /${cmd}。发送 /help 查看支持的命令。`);
	}
	return {
		/**
		* 处理来自 Agentre 的事件推送与上下文快照（去重、持久化 context 并按权限投递）。
		* 支持 handleEvents(events, context) 与 handleEvents({ events, context }) 两种调用方式。
		*/
		async handleEvents(eventsOrPayload, maybeContext) {
			let events;
			let context;
			if (eventsOrPayload && !Array.isArray(eventsOrPayload) && typeof eventsOrPayload === "object") {
				const payload = eventsOrPayload;
				events = payload.events;
				context = payload.context;
			} else {
				events = eventsOrPayload;
				context = maybeContext;
			}
			if (context && typeof context === "object") store.setContext(context);
			const list = Array.isArray(events) ? events : [];
			const accepted = [];
			const skipped = [];
			const toDeliver = [];
			for (const ev of list) {
				if (!ev || typeof ev !== "object") continue;
				const id = typeof ev.id === "string" ? ev.id : "";
				if (id && store.hasSeenEvent(id)) {
					skipped.push(id);
					continue;
				}
				if (id) {
					store.markEventSeen(id);
					accepted.push(id);
				}
				toDeliver.push(ev);
			}
			if (toDeliver.length === 0) return {
				accepted,
				skipped
			};
			const authorizedPeers = store.listAuthorizedPeers();
			const touchedChats = /* @__PURE__ */ new Set();
			const now = Date.now();
			for (const ev of toDeliver) {
				const ownedTarget = ev.owned === true ? resolveOwnedTarget(ev) : null;
				if (ev.conversationId) {
					store.recordKnownSession({
						conversationId: ev.conversationId,
						title: ev.title,
						agentName: ev.agent?.name
					});
					if (ev.kind === "turn.ended" || ev.kind === "session.waiting" || ev.kind === "session.failed") {
						markTurnEnded(ev.conversationId);
						const chats = new Set(store.findChatsForSession(ev.conversationId));
						if (ownedTarget?.chatId) chats.add(ownedTarget.chatId);
						for (const cid of chats) stopTyping({
							chatId: cid,
							conversationId: ev.conversationId
						});
						if (chats.size === 0) stopTyping({ conversationId: ev.conversationId });
					}
				}
				if (ev.owned === true) {
					if (ownedTarget) {
						store.enqueueDelivery(ownedTarget.chatId, {
							externalId: ownedTarget.externalId,
							chatId: ownedTarget.chatId,
							name: ownedTarget.name,
							event: ev,
							shortId: null,
							enqueuedAt: now,
							attempts: 0,
							nextAttemptAt: 0
						});
						touchedChats.add(ownedTarget.chatId);
					}
					continue;
				}
				for (const peer of authorizedPeers) {
					store.enqueueDelivery(peer.chatId, {
						externalId: peer.externalId,
						chatId: peer.chatId,
						name: peer.name,
						event: ev,
						shortId: null,
						enqueuedAt: now,
						attempts: 0,
						nextAttemptAt: 0
					});
					touchedChats.add(peer.chatId);
				}
			}
			for (const cid of touchedChats) scheduleChatDrain(cid, 0);
			return {
				accepted,
				skipped
			};
		},
		stop() {
			stopped = true;
			for (const timer of deliveryTimers.values()) clearTimeout(timer);
			deliveryTimers.clear();
		},
		/**
		* 处理收到的私聊文本消息（按 chatId 串行执行，避免无会话时连发消息开启两个会话）。
		*/
		async handleIncomingMessage({ chatId, externalId, displayName, text, replyToMessageId, messageId, isPrivate }) {
			if (!isPrivate) return;
			const body = String(text || "").trim();
			if (!body) return;
			const ext = String(externalId);
			const cid = String(chatId);
			const name = String(displayName || ext);
			return enqueueChat(cid, async () => {
				if (!store.isAuthorizedPerson(ext)) {
					if (/^\d{6}$/.test(body)) {
						try {
							await agrctl.bind({
								code: body,
								as: ext,
								name
							});
							store.rememberPeer(ext, cid, name);
							await safeSendText(cid, "已提交绑定申请，请在 Agentre 插件设置中点击「是我」确认。");
						} catch (err) {
							logger.warn(`绑定码校验未通过（status=${err instanceof AgrctlError ? err.exitCode : "err"}）`);
							await safeSendText(cid, mapAgrctlError(err, "bind"));
						}
						return;
					}
					await safeSendText(cid, UNBOUND_REPLY);
					return;
				}
				store.rememberPeer(ext, cid, name);
				const parsedCmd = parseCommand(body);
				if (parsedCmd) {
					await handleCommand({
						cid,
						ext,
						cmd: parsedCmd.cmd,
						rest: parsedCmd.rest,
						userMessageId: messageId
					});
					return;
				}
				if (replyToMessageId !== void 0 && replyToMessageId !== null) {
					const question = store.getQuestionForMessage(replyToMessageId);
					if (question) {
						startTyping(cid, question.conversationId, messageId);
						try {
							await agrctl.answer({
								session: question.conversationId,
								requestId: question.requestId,
								as: ext,
								text: body
							});
							store.setCurrentSession(cid, {
								conversationId: question.conversationId,
								title: question.title,
								agentName: question.agentName
							});
						} catch (err) {
							stopTyping({
								chatId: cid,
								conversationId: question.conversationId
							});
							if (isNotBound(err)) store.removeAuthorizedPerson(ext);
							else logger.error(`提交提问回答失败：${errorInfo(err).message || err}`);
							await safeSendText(cid, mapAgrctlError(err, "reply"));
						}
						return;
					}
					const target = store.getSessionForMessage(replyToMessageId);
					if (target) {
						await sendToExistingSession({
							cid,
							ext,
							session: target,
							text: body,
							userMessageId: messageId,
							makeCurrent: true
						});
						return;
					}
				}
				const current = store.getCurrentSession(cid);
				if (current) {
					await sendToExistingSession({
						cid,
						ext,
						session: current,
						text: body,
						userMessageId: messageId,
						makeCurrent: false
					});
					return;
				}
				const ctx = store.getContext();
				const chosenAgent = store.getPendingAgent(cid) || ctx?.defaultAgent || null;
				await startNewSession({
					cid,
					ext,
					agent: chosenAgent,
					text: body,
					userMessageId: messageId
				});
			});
		},
		/**
		* 处理不支持的非文字消息（图片、语音、文件、贴纸等）。
		*/
		async handleUnsupportedContent({ chatId, externalId, isPrivate }) {
			if (!isPrivate) return;
			const ext = String(externalId);
			const cid = String(chatId);
			if (!store.isAuthorizedPerson(ext)) {
				await safeSendText(cid, UNBOUND_REPLY);
				return;
			}
			await safeSendText(cid, UNSUPPORTED_CONTENT_REPLY);
		},
		/**
		* 处理按钮点击（审批允许一次 / 拒绝、提问选项、/agents 与 /sessions 选择）。
		*/
		async handleAction({ chatId, externalId, displayName, shortId, action, optionIndex }) {
			const ext = String(externalId);
			const cid = String(chatId || "");
			const name = String(displayName || ext);
			if (!store.isAuthorizedPerson(ext)) return {
				ok: false,
				notBound: true,
				statusText: "尚未绑定，请先在私聊发送 6 位绑定码"
			};
			if (cid) store.rememberPeer(ext, cid, name);
			if (action === "select_agent") {
				const choice = store.getChoice(shortId);
				if (!choice || choice.kind !== "agent") return {
					ok: false,
					statusText: "该选项已过期，请重新发送 /agents"
				};
				store.clearCurrentSession(cid);
				store.setPendingAgent(cid, {
					syncId: choice.syncId,
					name: choice.name
				});
				return {
					ok: true,
					statusText: `已选择 Agent「${choice.name}」，下一条消息将开启新对话`
				};
			}
			if (action === "select_session") {
				const choice = store.getChoice(shortId);
				if (!choice || choice.kind !== "session") return {
					ok: false,
					statusText: "该选项已过期，请重新发送 /sessions"
				};
				store.setCurrentSession(cid, {
					conversationId: choice.conversationId,
					title: choice.title,
					agentName: choice.agentName
				});
				store.clearPendingAgent(cid);
				return {
					ok: true,
					statusText: `已切换到会话「${choice.title || choice.agentName || choice.conversationId}」`
				};
			}
			const pending = store.getPending(shortId);
			if (!pending) return {
				ok: false,
				alreadyHandled: true,
				statusText: "该请求已过期或已被处理"
			};
			const noun = pending.type === "question" ? "问题" : "审批";
			if (pending.resolved) return {
				ok: false,
				alreadyHandled: true,
				statusText: `该${noun}已被处理`,
				pending
			};
			let label = "";
			const answerParams = {
				session: pending.conversationId,
				requestId: pending.requestId,
				as: ext
			};
			if (action === "allow") {
				answerParams.allow = true;
				label = "已允许一次";
			} else if (action === "deny") {
				answerParams.deny = true;
				label = "已拒绝";
			} else if (action === "option") {
				const idx = Number(optionIndex);
				const opt = Array.isArray(pending.options) ? pending.options[idx] : void 0;
				if (opt === void 0) return {
					ok: false,
					statusText: "无效的选项",
					pending
				};
				answerParams.text = opt;
				label = `已选择：${opt}`;
			} else return {
				ok: false,
				statusText: "不支持的操作",
				pending
			};
			const actionSeq = ++turnSeq;
			try {
				await agrctl.answer(answerParams);
				store.markPendingResolved(shortId, label);
				const updated = store.getPending(shortId);
				if (cid && action !== "deny" && (endedTurnSeq.get(String(pending.conversationId)) || 0) <= actionSeq) startTyping(cid, pending.conversationId, void 0);
				if (typeof adapter.updatePendingMessage === "function") try {
					await adapter.updatePendingMessage(updated, label);
				} catch (err) {
					logger.warn(`更新审批消息状态失败：${errorInfo(err).message || err}`);
				}
				return {
					ok: true,
					statusText: label,
					pending: updated
				};
			} catch (err) {
				if (isNotBound(err)) {
					store.removeAuthorizedPerson(ext);
					return {
						ok: false,
						notBound: true,
						statusText: "尚未绑定，请先在私聊发送 6 位绑定码",
						pending
					};
				}
				if (isAlreadyHandled(err)) {
					const handledText = `该${noun}已被处理`;
					store.markPendingResolved(shortId, handledText);
					const updated = store.getPending(shortId);
					if (typeof adapter.updatePendingMessage === "function") try {
						await adapter.updatePendingMessage(updated, handledText);
					} catch {}
					return {
						ok: false,
						alreadyHandled: true,
						statusText: handledText,
						pending: updated
					};
				}
				logger.error(`处理${noun}操作失败：${errorInfo(err).message || err}`);
				return {
					ok: false,
					statusText: mapAgrctlError(err, "approve"),
					pending
				};
			}
		}
	};
}
// lib/markdown.ts
function parseAttr(attrStr, name) {
	const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
	const m = attrStr.match(re);
	return m ? m[1] ?? m[2] ?? "" : "";
}
/**
* 将单个 <card>...</card> 块转为可读纯文本（保留标题、字段标签、默认值与按钮文字）。
*/
function renderCardBlock(attrs, inner) {
	const lines = [];
	const cardTitle = parseAttr(attrs, "title");
	if (cardTitle) lines.push(`[卡片] ${cardTitle}`);
	const rawLines = String(inner || "").split("\n");
	for (const raw of rawLines) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const tagMatch = trimmed.match(/^<([a-zA-Z0-9_-]+)([^>]*)>([\s\S]*?)<\/\1>$/) || trimmed.match(/^<([a-zA-Z0-9_-]+)([^>]*)\/?>$/);
		if (tagMatch) {
			const tag = tagMatch[1].toLowerCase();
			const elAttrs = tagMatch[2] || "";
			const body = (tagMatch[3] || "").replace(/<[^>]+>/g, "").trim();
			const label = parseAttr(elAttrs, "label") || parseAttr(elAttrs, "title");
			const defVal = parseAttr(elAttrs, "default") || parseAttr(elAttrs, "value");
			const unit = parseAttr(elAttrs, "unit");
			if (tag === "button") {
				if (body) lines.push(`• [${body}]`);
				continue;
			}
			if (label) {
				const valPart = defVal ? `：${defVal}${unit}` : "";
				const extra = body && body !== label ? ` ${body}` : "";
				lines.push(`• ${label}${valPart}${extra}`.trim());
				continue;
			}
			if (body) lines.push(body);
			continue;
		}
		const stripped = trimmed.replace(/<[^>]+>/g, "").trim();
		if (stripped) lines.push(stripped);
	}
	return lines.join("\n");
}
/**
* 将非围栏代码块中的 <card>...</card> 替换为可读文本。
*/
function stripCardBlocks(md) {
	return String(md ?? "").split(/(```[\s\S]*?```)/g).map((part, idx) => {
		if (idx % 2 === 1) return part;
		return part.replace(/<card\b([^>]*)>([\s\S]*?)<\/card>/gi, (_, attrs, inner) => renderCardBlock(attrs, inner));
	}).join("");
}
/**
* 将 Markdown 文本预处理为适合飞书卡片 markdown 元素渲染的内容（去除 <card> 块）。
*/
function markdownToFeishuCard(md) {
	return stripCardBlocks(md).replace(/\r\n/g, "\n");
}
// feishu/src/pbbp2.ts
var textEncoder$1 = new TextEncoder();
var textDecoder$1 = new TextDecoder("utf-8");
function writeVarint(out, value) {
	let v = BigInt.asUintN(64, typeof value === "bigint" ? value : BigInt(value || 0));
	while (v >= 128n) {
		out.push(Number(v & 127n | 128n));
		v >>= 7n;
	}
	out.push(Number(v));
}
function writeTag(out, fieldNum, wireType) {
	writeVarint(out, BigInt(fieldNum << 3 | wireType));
}
function writeBytesField(out, fieldNum, bytes) {
	writeTag(out, fieldNum, 2);
	writeVarint(out, BigInt(bytes.length));
	for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
}
function writeStringField(out, fieldNum, str) {
	writeBytesField(out, fieldNum, textEncoder$1.encode(str));
}
function readVarint(buf, state) {
	let result = 0n;
	let shift = 0n;
	while (state.pos < state.end) {
		const byte = buf[state.pos++];
		result |= BigInt(byte & 127) << shift;
		if ((byte & 128) === 0) return result;
		shift += 7n;
		if (shift > 63n) throw new Error("protobuf varint 溢出");
	}
	throw new Error("protobuf varint 意外截断");
}
function readLengthDelimited(buf, state) {
	const len = Number(readVarint(buf, state));
	if (!Number.isSafeInteger(len) || len < 0 || state.pos + len > state.end) throw new Error("protobuf 长度字段越界");
	const slice = buf.subarray(state.pos, state.pos + len);
	state.pos += len;
	return slice;
}
function skipField(buf, state, wireType) {
	switch (wireType) {
		case 0:
			readVarint(buf, state);
			return;
		case 1:
			if (state.pos + 8 > state.end) throw new Error("protobuf fixed64 截断");
			state.pos += 8;
			return;
		case 2:
			readLengthDelimited(buf, state);
			return;
		case 5:
			if (state.pos + 4 > state.end) throw new Error("protobuf fixed32 截断");
			state.pos += 4;
			return;
		default: throw new Error(`不支持的 protobuf wireType: ${wireType}`);
	}
}
function decodeHeader(buf) {
	const state = {
		pos: 0,
		end: buf.length
	};
	let key = "";
	let value = "";
	while (state.pos < state.end) {
		const tag = Number(readVarint(buf, state));
		const fieldNum = tag >>> 3;
		const wireType = tag & 7;
		if (fieldNum === 1 && wireType === 2) key = textDecoder$1.decode(readLengthDelimited(buf, state));
		else if (fieldNum === 2 && wireType === 2) value = textDecoder$1.decode(readLengthDelimited(buf, state));
		else skipField(buf, state, wireType);
	}
	return {
		key,
		value
	};
}
function encodeHeader(header) {
	const out = [];
	writeStringField(out, 1, String(header?.key ?? ""));
	writeStringField(out, 2, String(header?.value ?? ""));
	return new Uint8Array(out);
}
/** 编码 pbbp2 Frame。 */
function encodeFrame(frame) {
	const out = [];
	writeTag(out, 1, 0);
	writeVarint(out, frame.SeqID ?? 0n);
	writeTag(out, 2, 0);
	writeVarint(out, frame.LogID ?? 0n);
	writeTag(out, 3, 0);
	writeVarint(out, frame.service ?? 0);
	writeTag(out, 4, 0);
	writeVarint(out, frame.method ?? 0);
	if (Array.isArray(frame.headers)) for (const h of frame.headers) writeBytesField(out, 5, encodeHeader(h));
	if (frame.payload_encoding !== void 0 && frame.payload_encoding !== "") writeStringField(out, 6, String(frame.payload_encoding));
	if (frame.payload_type !== void 0 && frame.payload_type !== "") writeStringField(out, 7, String(frame.payload_type));
	if (frame.payload !== void 0 && frame.payload !== null) writeBytesField(out, 8, frame.payload instanceof Uint8Array ? frame.payload : new Uint8Array(frame.payload));
	if (frame.LogIDNew !== void 0 && frame.LogIDNew !== "") writeStringField(out, 9, String(frame.LogIDNew));
	return new Uint8Array(out);
}
/** 解码 pbbp2 Frame。 */
function decodeFrame(input) {
	const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
	const state = {
		pos: 0,
		end: buf.length
	};
	const frame = {
		SeqID: 0n,
		LogID: 0n,
		service: 0,
		method: 0,
		headers: [],
		payload_encoding: "",
		payload_type: "",
		payload: /* @__PURE__ */ new Uint8Array(0),
		LogIDNew: ""
	};
	while (state.pos < state.end) {
		const tag = Number(readVarint(buf, state));
		const fieldNum = tag >>> 3;
		const wireType = tag & 7;
		switch (fieldNum) {
			case 1:
				if (wireType === 0) frame.SeqID = readVarint(buf, state);
				else skipField(buf, state, wireType);
				break;
			case 2:
				if (wireType === 0) frame.LogID = readVarint(buf, state);
				else skipField(buf, state, wireType);
				break;
			case 3:
				if (wireType === 0) frame.service = Number(BigInt.asIntN(32, readVarint(buf, state)));
				else skipField(buf, state, wireType);
				break;
			case 4:
				if (wireType === 0) frame.method = Number(BigInt.asIntN(32, readVarint(buf, state)));
				else skipField(buf, state, wireType);
				break;
			case 5:
				if (wireType === 2) frame.headers.push(decodeHeader(readLengthDelimited(buf, state)));
				else skipField(buf, state, wireType);
				break;
			case 6:
				if (wireType === 2) frame.payload_encoding = textDecoder$1.decode(readLengthDelimited(buf, state));
				else skipField(buf, state, wireType);
				break;
			case 7:
				if (wireType === 2) frame.payload_type = textDecoder$1.decode(readLengthDelimited(buf, state));
				else skipField(buf, state, wireType);
				break;
			case 8:
				if (wireType === 2) frame.payload = new Uint8Array(readLengthDelimited(buf, state));
				else skipField(buf, state, wireType);
				break;
			case 9:
				if (wireType === 2) frame.LogIDNew = textDecoder$1.decode(readLengthDelimited(buf, state));
				else skipField(buf, state, wireType);
				break;
			default: skipField(buf, state, wireType);
		}
	}
	return frame;
}
/** 读取 headers 列表为键值对象。 */
function headersToMap(headers) {
	const map = {};
	if (Array.isArray(headers)) {
		for (const h of headers) if (h && typeof h.key === "string") map[h.key] = String(h.value ?? "");
	}
	return map;
}
/** 飞书数据帧拆包重组器（按 message_id / sum / seq 拼接完整字节流）。 */
function createFragmentAssembler(opts = {}) {
	const expireMs = opts.expireMs ?? 1e4;
	const cache = /* @__PURE__ */ new Map();
	function sweepExpired(now) {
		for (const [key, entry] of cache.entries()) if (now - entry.createdAt > expireMs) cache.delete(key);
	}
	return {
		push({ messageId, sum, seq, data }) {
			const total = Number(sum);
			const index = Number(seq);
			if (!Number.isInteger(total) || total <= 0 || !Number.isInteger(index) || index < 0 || index >= total) throw new Error(`非法分片元信息（sum=${sum}, seq=${seq}）`);
			const chunk = data instanceof Uint8Array ? data : new Uint8Array(data || 0);
			if (total === 1) return chunk;
			const key = String(messageId || "");
			const now = Date.now();
			sweepExpired(now);
			let entry = cache.get(key);
			if (!entry) {
				entry = {
					parts: new Array(total).fill(null),
					received: 0,
					createdAt: now
				};
				cache.set(key, entry);
			} else if (entry.parts.length !== total) throw new Error(`分片总数不一致（expected=${entry.parts.length}, got=${total}）`);
			if (entry.parts[index] === null) entry.received += 1;
			entry.parts[index] = chunk;
			if (entry.received < total) return null;
			cache.delete(key);
			const parts = entry.parts;
			const totalLen = parts.reduce((acc, p) => acc + p.length, 0);
			const merged = new Uint8Array(totalLen);
			let offset = 0;
			for (const p of parts) {
				merged.set(p, offset);
				offset += p.length;
			}
			return merged;
		},
		clear() {
			cache.clear();
		}
	};
}
// feishu/src/feishu-client.ts
var DEFAULT_API_BASE = "https://open.feishu.cn";
var FEISHU_TEXT_MAX_LEN = 4e3;
var FEISHU_CARD_MD_MAX_LEN = 8e3;
var CARD_ACK_BUDGET_MS = 2500;
var DEFAULT_REACTION_MAX_MS = 6e5;
var TOKEN_EXPIRED_CODES = /* @__PURE__ */ new Set([
	99991663,
	99991664,
	99991668
]);
var textEncoder = new TextEncoder();
var textDecoder = new TextDecoder("utf-8");
/** 获取长连接地址失败。 */
var WsEndpointError = class extends Error {
	retryable;
	constructor(message, retryable) {
		super(message);
		this.retryable = retryable;
	}
};
function isRetryable(err) {
	return !(err instanceof WsEndpointError) || err.retryable;
}
function buildInteractiveCard(event, shortId, resolvedStatus = "") {
	const pending = event?.pending;
	const isQuestion = pending?.type === "question";
	const titleText = isQuestion ? "等待回答" : "等待审批";
	const template = resolvedStatus ? "grey" : isQuestion ? "blue" : "orange";
	const lines = [];
	if (event?.title) lines.push(`**会话**：${event.title}`);
	const meta = [];
	if (event?.agent?.name) meta.push(`Agent：${event.agent.name}`);
	if (event?.device?.name) meta.push(`设备：${event.device.name}`);
	if (meta.length > 0) lines.push(meta.join(" · "));
	if (pending?.tool) lines.push(`**工具**：${pending.tool}`);
	if (pending?.summary) lines.push(`**内容**：${pending.summary}`);
	if (event?.url) lines.push(`[打开会话](${event.url})`);
	const elements = [{
		tag: "div",
		text: {
			tag: "lark_md",
			content: lines.join("\n") || formatEventText(event || {})
		}
	}];
	if (resolvedStatus) elements.push({
		tag: "note",
		elements: [{
			tag: "plain_text",
			content: `状态：${resolvedStatus}`
		}]
	});
	else if (shortId) {
		if (isQuestion && Array.isArray(pending?.options) && pending.options.length > 0) elements.push({
			tag: "action",
			actions: pending.options.map((opt, idx) => ({
				tag: "button",
				text: {
					tag: "plain_text",
					content: String(opt).slice(0, 40)
				},
				type: idx === 0 ? "primary" : "default",
				value: {
					kind: "q",
					sid: shortId,
					idx
				}
			}))
		});
		else if (!isQuestion) elements.push({
			tag: "action",
			actions: [{
				tag: "button",
				text: {
					tag: "plain_text",
					content: "允许一次"
				},
				type: "primary",
				value: {
					kind: "a",
					sid: shortId,
					act: "y"
				}
			}, {
				tag: "button",
				text: {
					tag: "plain_text",
					content: "拒绝"
				},
				type: "danger",
				value: {
					kind: "a",
					sid: shortId,
					act: "n"
				}
			}]
		});
	}
	return {
		config: { wide_screen_mode: true },
		header: {
			template,
			title: {
				tag: "plain_text",
				content: resolvedStatus ? `${titleText}（${resolvedStatus}）` : titleText
			}
		},
		elements
	};
}
function parseRetryAfterMs(headerVal) {
	if (!headerVal) return 1e3;
	const sec = Number(headerVal);
	if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1e3, 3e4);
	return 1e3;
}
function buildAnswerCard(markdownBody) {
	return {
		config: { wide_screen_mode: true },
		elements: [{
			tag: "markdown",
			content: markdownToFeishuCard(markdownBody || "").trim() || "（本轮无文本输出）"
		}]
	};
}
function buildChoicesCard(title, prompt, kind, choices, selectedText = "") {
	const valueKind = kind === "agents" ? "ag" : "ss";
	const elements = [{
		tag: "div",
		text: {
			tag: "lark_md",
			content: selectedText || prompt
		}
	}];
	if (!selectedText && Array.isArray(choices) && choices.length > 0) elements.push({
		tag: "action",
		actions: choices.map((c) => ({
			tag: "button",
			text: {
				tag: "plain_text",
				content: String(c.label).slice(0, 40)
			},
			type: c.marked ? "primary" : "default",
			value: {
				kind: valueKind,
				sid: c.shortId
			}
		}))
	});
	return {
		config: { wide_screen_mode: true },
		header: {
			template: selectedText ? "grey" : "blue",
			title: {
				tag: "plain_text",
				content: title || "请选择"
			}
		},
		elements
	};
}
function parseActionValue(val) {
	if (!val || typeof val !== "object") return null;
	const sid = typeof val.sid === "string" ? val.sid : "";
	if (!sid) return null;
	if (val.kind === "ag") return {
		shortId: sid,
		action: "select_agent"
	};
	if (val.kind === "ss") return {
		shortId: sid,
		action: "select_session"
	};
	if (val.kind === "a") {
		if (val.act === "y") return {
			shortId: sid,
			action: "allow"
		};
		if (val.act === "n") return {
			shortId: sid,
			action: "deny"
		};
		return null;
	}
	if (val.kind === "q") {
		const idx = Number(val.idx);
		if (!Number.isInteger(idx) || idx < 0) return null;
		return {
			shortId: sid,
			action: "option",
			optionIndex: idx
		};
	}
	return null;
}
/**
* 创建飞书插件运行时。
*/
function createFeishuRuntime(opts) {
	const nodeMajor = opts.nodeMajor ?? Number(process.versions.node.split(".")[0]);
	const WebSocketImpl = "WebSocketImpl" in opts ? opts.WebSocketImpl : globalThis.WebSocket;
	if (nodeMajor < 22 || typeof WebSocketImpl !== "function") throw new Error("飞书长连接插件需要 Node.js 22 或更高版本（内置 WebSocket 支持）。");
	const WebSocketCtor = WebSocketImpl;
	const appId = String(opts.appId || "").trim();
	const appSecret = String(opts.appSecret || "").trim();
	const apiBase = String(opts.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
	const dataDir = opts.dataDir || "";
	const logger = createLogger({
		prefix: "feishu",
		secrets: [appSecret],
		stream: opts.stderr || process.stderr
	});
	const store = createStateStore(dataDir);
	const agrctl = opts.agrctl || createAgrctl({ env: opts.agrctlEnv || process.env });
	const assembler = createFragmentAssembler();
	let tenantToken = "";
	let tokenExpiresAt = 0;
	let stopped = false;
	let ws = null;
	let serviceId = 0;
	let pingTimer = null;
	let reconnectTimer = null;
	let reconnectAttempts = 0;
	let wsConfig = {
		pingIntervalMs: 12e4,
		reconnectIntervalMs: 12e4,
		reconnectNonceMs: 3e4,
		reconnectCount: -1
	};
	const ackedCardShortIds = /* @__PURE__ */ new Set();
	const reactionsByChat = /* @__PURE__ */ new Map();
	const reactionMaxMs = opts.reactionMaxMs ?? DEFAULT_REACTION_MAX_MS;
	function applyClientConfig(cfg) {
		if (!cfg || typeof cfg !== "object") return;
		if (typeof cfg.PingInterval === "number" && cfg.PingInterval > 0) wsConfig.pingIntervalMs = Math.max(20, cfg.PingInterval * 1e3);
		if (typeof cfg.ReconnectInterval === "number" && cfg.ReconnectInterval > 0) wsConfig.reconnectIntervalMs = Math.max(20, cfg.ReconnectInterval * 1e3);
		if (typeof cfg.ReconnectNonce === "number" && cfg.ReconnectNonce >= 0) wsConfig.reconnectNonceMs = cfg.ReconnectNonce * 1e3;
		if (typeof cfg.ReconnectCount === "number") wsConfig.reconnectCount = cfg.ReconnectCount;
	}
	async function fetchTenantAccessToken(forceRefresh = false) {
		if (!forceRefresh && tenantToken && Date.now() < tokenExpiresAt - 6e4) return tenantToken;
		const res = await fetch(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
			method: "POST",
			headers: { "Content-Type": "application/json; charset=utf-8" },
			body: JSON.stringify({
				app_id: appId,
				app_secret: appSecret
			})
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
			const msg = logger.redact(data.msg || `HTTP ${res.status}`);
			throw new Error(`获取飞书 tenant_access_token 失败（code=${data.code ?? res.status}）：${msg}`);
		}
		tenantToken = String(data.tenant_access_token);
		logger.addSecret(tenantToken);
		const expireSec = Number(data.expire || 7200);
		tokenExpiresAt = Date.now() + expireSec * 1e3;
		return tenantToken;
	}
	async function callOpenApi(method, apiPath, body) {
		for (let attempt = 0; attempt < 3; attempt++) {
			const token = await fetchTenantAccessToken(attempt > 0 && tenantToken === "");
			const res = await fetch(`${apiBase}${apiPath}`, {
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json; charset=utf-8"
				},
				body: body !== void 0 ? JSON.stringify(body) : void 0
			});
			if (res.status === 429) {
				const waitMs = parseRetryAfterMs(res.headers.get("retry-after"));
				if (attempt < 2) {
					logger.warn(`飞书 API ${apiPath} 触发 429 限流，等待 ${waitMs}ms 后重试`);
					await new Promise((r) => setTimeout(r, waitMs));
					continue;
				}
				throw new HttpError(`飞书 API ${apiPath} 限流（429）`, {
					status: 429,
					retryAfterMs: waitMs
				});
			}
			const data = await res.json().catch(() => ({}));
			if ((res.status === 401 || TOKEN_EXPIRED_CODES.has(data.code)) && attempt < 2) {
				tenantToken = "";
				tokenExpiresAt = 0;
				continue;
			}
			if (!res.ok || data.code !== void 0 && data.code !== 0) {
				const msg = logger.redact(data.msg || `HTTP ${res.status}`);
				const err = new HttpError(`飞书 API ${apiPath} 失败（code=${data.code ?? res.status}）：${msg}`, { status: res.status });
				if (res.ok && data.code !== void 0 && data.code !== 0) err.permanent = true;
				throw err;
			}
			return data.data || {};
		}
		throw new Error(`飞书 API ${apiPath} 重试次数耗尽`);
	}
	async function sendTextMessage(chatId, text, sessionForChunks = null) {
		const chunks = splitMessage(text, FEISHU_TEXT_MAX_LEN);
		let lastMsgId = null;
		for (const chunk of chunks) {
			const data = await callOpenApi("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
				receive_id: String(chatId),
				msg_type: "text",
				content: JSON.stringify({ text: chunk })
			});
			if (data.message_id) {
				lastMsgId = data.message_id;
				if (sessionForChunks) store.mapMessageToSession(data.message_id, sessionForChunks);
			}
		}
		return lastMsgId ? { messageId: lastMsgId } : null;
	}
	async function sendCardMessage(chatId, card, sessionForChunks = null) {
		const data = await callOpenApi("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
			receive_id: String(chatId),
			msg_type: "interactive",
			content: JSON.stringify(card)
		});
		if (data.message_id && sessionForChunks) store.mapMessageToSession(data.message_id, sessionForChunks);
		return data.message_id ? { messageId: data.message_id } : null;
	}
	function removeReactionEntry(chatKey) {
		const entry = reactionsByChat.get(chatKey);
		if (!entry) return;
		reactionsByChat.delete(chatKey);
		clearTimeout(entry.maxTimer);
		entry.removed = true;
		entry.addPromise.then((reactionId) => {
			if (!reactionId) return;
			return callOpenApi("DELETE", `/open-apis/im/v1/messages/${encodeURIComponent(entry.userMessageId)}/reactions/${encodeURIComponent(reactionId)}`).catch((err) => {
				logger.warn(`移除飞书消息反应失败：${errorInfo(err).message || err}`);
			});
		}).catch(() => {});
	}
	function startTyping({ chatId, conversationId, userMessageId }) {
		if (!chatId || stopped) return;
		const key = String(chatId);
		const existing = reactionsByChat.get(key);
		if (existing) {
			if (conversationId) existing.conversationId = conversationId;
			if (!userMessageId || existing.userMessageId === String(userMessageId)) return;
			removeReactionEntry(key);
		}
		if (!userMessageId) return;
		const msgId = String(userMessageId);
		const addPromise = callOpenApi("POST", `/open-apis/im/v1/messages/${encodeURIComponent(msgId)}/reactions`, { reaction_type: { emoji_type: "Typing" } }).then((data) => data?.reaction_id || "").catch((err) => {
			logger.warn(`添加飞书消息反应失败：${errorInfo(err).message || err}`);
			return "";
		});
		const maxTimer = setTimeout(() => {
			removeReactionEntry(key);
		}, reactionMaxMs);
		if (typeof maxTimer.unref === "function") maxTimer.unref();
		reactionsByChat.set(key, {
			conversationId: conversationId || "",
			userMessageId: msgId,
			addPromise,
			maxTimer,
			removed: false
		});
	}
	function stopTyping({ chatId, conversationId }) {
		if (chatId) removeReactionEntry(String(chatId));
		if (conversationId) {
			for (const [key, entry] of [...reactionsByChat.entries()]) if (entry.conversationId === conversationId) removeReactionEntry(key);
		}
	}
	function stopAllReactions() {
		for (const key of [...reactionsByChat.keys()]) {
			const entry = reactionsByChat.get(key);
			if (entry) clearTimeout(entry.maxTimer);
			reactionsByChat.delete(key);
		}
	}
	const bridge = createBridge({
		agrctl,
		store,
		logger,
		deliveryBackoffBaseMs: opts.deliveryBackoffBaseMs,
		deliveryBackoffMaxMs: opts.deliveryBackoffMaxMs,
		deliveryMaxAgeMs: opts.deliveryMaxAgeMs,
		adapter: {
			async sendNotification(peer, event, shortId, meta) {
				const isCardEvent = event.kind === "session.waiting" && event.pending && (event.pending.type !== "question" || Array.isArray(event.pending.options) && event.pending.options.length > 0);
				const sessionForChunks = event.conversationId ? {
					conversationId: event.conversationId,
					title: event.title,
					agentName: event.agent?.name
				} : null;
				if (isCardEvent && shortId) {
					const card = buildInteractiveCard(event, shortId);
					return sendCardMessage(peer.chatId, card, sessionForChunks);
				}
				return sendTextMessage(peer.chatId, formatEventText(event, { can: meta?.can }), sessionForChunks);
			},
			async sendAnswer(peer, event) {
				const sessionForChunks = event.conversationId ? {
					conversationId: event.conversationId,
					title: event.title,
					agentName: event.agent?.name
				} : null;
				const chunks = splitMessage(String(event.body || "").trim() || "（本轮无文本输出）", FEISHU_CARD_MD_MAX_LEN);
				let lastSent = null;
				for (const chunk of chunks) lastSent = await sendCardMessage(peer.chatId, buildAnswerCard(chunk), sessionForChunks);
				return lastSent;
			},
			async sendText(chatId, text) {
				return sendTextMessage(chatId, text);
			},
			async sendChoices(chatId, { kind, title, prompt, choices }) {
				return sendCardMessage(chatId, buildChoicesCard(title, prompt, kind, choices));
			},
			async updatePendingMessage(pending, statusText) {
				if (!pending?.messageId) return;
				if (ackedCardShortIds.has(pending.shortId)) return;
				const card = buildInteractiveCard(pending.event, pending.shortId, statusText);
				await callOpenApi("PATCH", `/open-apis/im/v1/messages/${encodeURIComponent(pending.messageId)}`, { content: JSON.stringify(card) });
			},
			startTyping,
			stopTyping
		}
	});
	function sendWsFrame(frame) {
		if (!ws || ws.readyState !== WebSocketCtor.OPEN) return;
		try {
			ws.send(encodeFrame(frame));
		} catch (err) {
			logger.warn(`发送飞书 WS 帧失败：${errorInfo(err).message || err}`);
		}
	}
	function sendDataAck(origFrame, statusCode, respDataObj, startMs) {
		const payloadObj = { code: statusCode };
		if (respDataObj !== void 0 && respDataObj !== null) payloadObj.data = Buffer.from(JSON.stringify(respDataObj), "utf8").toString("base64");
		const bizRt = String(Math.max(0, Date.now() - startMs));
		sendWsFrame({
			SeqID: origFrame.SeqID,
			LogID: origFrame.LogID,
			service: origFrame.service,
			method: origFrame.method,
			headers: [...origFrame.headers, {
				key: "biz_rt",
				value: bizRt
			}],
			payload_encoding: origFrame.payload_encoding,
			payload_type: origFrame.payload_type,
			payload: textEncoder.encode(JSON.stringify(payloadObj)),
			LogIDNew: origFrame.LogIDNew
		});
	}
	function schedulePing() {
		if (pingTimer) clearTimeout(pingTimer);
		if (stopped) return;
		pingTimer = setTimeout(() => {
			pingTimer = null;
			if (stopped) return;
			if (ws && ws.readyState === WebSocketCtor.OPEN) sendWsFrame({
				SeqID: 0n,
				LogID: 0n,
				service: serviceId,
				method: 0,
				headers: [{
					key: "type",
					value: "ping"
				}]
			});
			schedulePing();
		}, wsConfig.pingIntervalMs);
		if (typeof pingTimer.unref === "function") pingTimer.unref();
	}
	function handleControlFrame(frame) {
		if (headersToMap(frame.headers).type === "pong" && frame.payload && frame.payload.length > 0) try {
			applyClientConfig(JSON.parse(textDecoder.decode(frame.payload)));
		} catch (err) {
			logger.warn(`解析飞书 pong 配置失败：${errorInfo(err).message || err}`);
		}
	}
	async function handleIncomingImMessage(envelope) {
		const ev = envelope.event;
		const msg = ev?.message;
		const sender = ev?.sender;
		if (!msg || !sender) return;
		if (sender.sender_type && sender.sender_type !== "user") return;
		if (msg.chat_type !== "p2p") return;
		const openId = sender.sender_id?.open_id || sender.sender_id?.user_id || "";
		if (!openId) return;
		const chatId = String(msg.chat_id || "");
		if (msg.message_type !== "text") {
			await bridge.handleUnsupportedContent({
				chatId,
				externalId: String(openId),
				displayName: String(sender.sender_id?.user_id || openId),
				isPrivate: true
			});
			return;
		}
		let text = "";
		try {
			const parsed = JSON.parse(msg.content || "{}");
			text = typeof parsed.text === "string" ? parsed.text : "";
		} catch {
			return;
		}
		await bridge.handleIncomingMessage({
			chatId,
			externalId: String(openId),
			displayName: String(sender.sender_id?.user_id || openId),
			text,
			replyToMessageId: msg.parent_id || msg.root_id || void 0,
			messageId: msg.message_id || void 0,
			isPrivate: true
		});
	}
	async function handleCardTrigger(origFrame, envelope, startMs) {
		const ev = envelope.event || {};
		const openId = ev.operator?.open_id || ev.operator?.user_id || "";
		const chatId = ev.context?.open_chat_id || "";
		const parsed = parseActionValue(ev.action?.value);
		if (!openId || !parsed) {
			sendDataAck(origFrame, 200, { toast: {
				type: "warning",
				content: "无法识别的按钮操作"
			} }, startMs);
			return;
		}
		let acked = false;
		ackedCardShortIds.add(parsed.shortId);
		const actionPromise = bridge.handleAction({
			chatId,
			externalId: openId,
			displayName: openId,
			shortId: parsed.shortId,
			action: parsed.action,
			optionIndex: parsed.optionIndex
		});
		let timer;
		const budgetPromise = new Promise((resolve) => {
			timer = setTimeout(() => resolve({ timedOut: true }), CARD_ACK_BUDGET_MS);
			if (typeof timer.unref === "function") timer.unref();
		});
		const outcome = await Promise.race([actionPromise, budgetPromise]);
		clearTimeout(timer);
		if (outcome && "timedOut" in outcome) {
			acked = true;
			ackedCardShortIds.delete(parsed.shortId);
			sendDataAck(origFrame, 200, { toast: {
				type: "info",
				content: "正在处理，请稍候…"
			} }, startMs);
			actionPromise.then(async (res) => {
				if (res?.pending?.messageId) {
					const card = buildInteractiveCard(res.pending.event, res.pending.shortId, res.statusText);
					await callOpenApi("PATCH", `/open-apis/im/v1/messages/${encodeURIComponent(res.pending.messageId)}`, { content: JSON.stringify(card) }).catch(() => {});
				}
			}).catch(() => {});
			return;
		}
		if (!acked) {
			const resp = { toast: {
				type: outcome.ok ? "success" : "info",
				content: outcome.statusText || (outcome.ok ? "已处理" : "操作失败")
			} };
			if (outcome.pending && (outcome.ok || outcome.alreadyHandled)) {
				const statusLabel = outcome.pending.resultText || outcome.statusText;
				resp.card = {
					type: "raw",
					data: buildInteractiveCard(outcome.pending.event, outcome.pending.shortId, statusLabel)
				};
			} else if (outcome.ok && (parsed.action === "select_agent" || parsed.action === "select_session")) resp.card = {
				type: "raw",
				data: buildChoicesCard(parsed.action === "select_agent" ? "选择 Agent" : "最近会话", "", parsed.action === "select_agent" ? "agents" : "sessions", [], outcome.statusText)
			};
			sendDataAck(origFrame, 200, resp, startMs);
			ackedCardShortIds.delete(parsed.shortId);
		}
	}
	async function handleDataFrame(frame) {
		const startMs = Date.now();
		const headers = headersToMap(frame.headers);
		const msgType = headers.type || "";
		if (msgType !== "event" && msgType !== "card") return;
		let merged;
		try {
			merged = assembler.push({
				messageId: headers.message_id || String(frame.SeqID),
				sum: headers.sum ? Number(headers.sum) : 1,
				seq: headers.seq ? Number(headers.seq) : 0,
				data: frame.payload
			});
		} catch (err) {
			logger.warn(`飞书分片重组失败：${errorInfo(err).message || err}`);
			return;
		}
		if (!merged) return;
		let envelope;
		try {
			envelope = JSON.parse(textDecoder.decode(merged));
		} catch (err) {
			logger.warn(`解析飞书事件 JSON 失败：${errorInfo(err).message || err}`);
			sendDataAck(frame, 500, null, startMs);
			return;
		}
		const eventType = envelope?.header?.event_type || "";
		if (eventType === "card.action.trigger") {
			await handleCardTrigger(frame, envelope, startMs);
			return;
		}
		sendDataAck(frame, 200, null, startMs);
		if (eventType === "im.message.receive_v1") handleIncomingImMessage(envelope).catch((err) => {
			logger.error(`处理飞书消息失败：${errorInfo(err).message || err}`);
		});
	}
	async function fetchWsEndpoint() {
		const res = await fetch(`${apiBase}/callback/ws/endpoint`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				locale: "zh"
			},
			body: JSON.stringify({
				AppID: appId,
				AppSecret: appSecret
			})
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok || data.code !== 0 || !data.data?.URL) {
			const msg = logger.redact(data.msg || `HTTP ${res.status}`);
			throw new WsEndpointError(`获取飞书长连接地址失败（code=${data.code ?? res.status}）：${msg}`, data.code !== 403 && data.code !== 514);
		}
		return data.data;
	}
	function scheduleReconnect() {
		if (stopped) return;
		if (reconnectTimer) return;
		if (wsConfig.reconnectCount >= 0 && reconnectAttempts >= wsConfig.reconnectCount) {
			logger.error(`飞书长连接重连次数已耗尽（${reconnectAttempts}）`);
			return;
		}
		const baseDelay = reconnectAttempts === 0 ? Math.floor(Math.random() * wsConfig.reconnectNonceMs) : wsConfig.reconnectIntervalMs;
		const delayMs = Math.max(20, baseDelay);
		reconnectAttempts += 1;
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			connectOnce().catch((err) => {
				logger.warn(`飞书长连接重连失败：${errorInfo(err).message || err}`);
				if (isRetryable(err)) scheduleReconnect();
			});
		}, delayMs);
		if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
	}
	async function connectOnce() {
		if (stopped) return;
		const endpoint = await fetchWsEndpoint();
		if (stopped) return;
		applyClientConfig(endpoint.ClientConfig);
		try {
			const parsedUrl = new URL(endpoint.URL);
			serviceId = Number(parsedUrl.searchParams.get("service_id") || 0) || 0;
		} catch {
			serviceId = 0;
		}
		const socket = new WebSocketCtor(endpoint.URL);
		socket.binaryType = "arraybuffer";
		ws = socket;
		await new Promise((resolve, reject) => {
			let settled = false;
			const done = (fn, arg) => {
				if (settled) return;
				settled = true;
				fn(arg);
			};
			socket.addEventListener("open", () => {
				if (stopped) {
					try {
						socket.close();
					} catch {}
					done(resolve);
					return;
				}
				reconnectAttempts = 0;
				schedulePing();
				done(resolve);
			});
			socket.addEventListener("message", async (ev) => {
				try {
					let bytes;
					if (ev.data instanceof ArrayBuffer) bytes = new Uint8Array(ev.data);
					else if (ArrayBuffer.isView(ev.data)) bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
					else if (ev.data && typeof ev.data.arrayBuffer === "function") bytes = new Uint8Array(await ev.data.arrayBuffer());
					else return;
					const frame = decodeFrame(bytes);
					if (frame.method === 0) handleControlFrame(frame);
					else if (frame.method === 1) await handleDataFrame(frame);
				} catch (err) {
					logger.warn(`处理飞书 WS 帧异常：${errorInfo(err).message || err}`);
				}
			});
			socket.addEventListener("error", () => {
				if (!settled) done(reject, /* @__PURE__ */ new Error("飞书 WebSocket 握手失败"));
			});
			socket.addEventListener("close", () => {
				if (pingTimer) {
					clearTimeout(pingTimer);
					pingTimer = null;
				}
				if (ws === socket) ws = null;
				if (!settled) done(reject, /* @__PURE__ */ new Error("飞书 WebSocket 连接关闭"));
				if (!stopped) scheduleReconnect();
			});
		});
	}
	return {
		async start() {
			stopped = false;
			try {
				await connectOnce();
			} catch (err) {
				logger.warn(`飞书长连接首次建连失败：${errorInfo(err).message || err}`);
				if (isRetryable(err)) scheduleReconnect();
			}
		},
		stop() {
			stopped = true;
			bridge.stop();
			stopAllReactions();
			if (pingTimer) {
				clearTimeout(pingTimer);
				pingTimer = null;
			}
			if (reconnectTimer) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
			assembler.clear();
			if (ws) {
				try {
					ws.close();
				} catch {}
				ws = null;
			}
		},
		handleEvents: (events, context) => bridge.handleEvents(events, context),
		store
	};
}
// feishu/src/server.ts
var appId = (process.env.FEISHU_APP_ID || "").trim();
var appSecret = (process.env.FEISHU_APP_SECRET || "").trim();
var apiBase = (process.env.FEISHU_API_BASE || "").trim() || void 0;
var dataDir = (process.env.PLUGIN_DATA || "").trim();
var runtime = null;
var startupError = "";
if (appId && appSecret) try {
	runtime = createFeishuRuntime({
		appId,
		appSecret,
		apiBase,
		dataDir
	});
	runtime.start();
} catch (err) {
	startupError = errorInfo(err).message || "初始化飞书插件失败";
	process.stderr.write(`[feishu] ERROR: ${startupError}\n`);
}
serve({
	name: "feishu",
	version: "0.1.0",
	tools: [{
		name: "agentre_events",
		title: "接收 Agentre 事件",
		description: "向已绑定的飞书单聊推送通知与交互审批卡片",
		inputSchema: {
			type: "object",
			properties: {
				events: {
					type: "array",
					items: { type: "object" }
				},
				context: { type: "object" }
			},
			required: ["events"]
		},
		_meta: { ui: { visibility: [] } },
		handler: async ({ events, context }) => {
			if (startupError) throw new Error(startupError);
			if (!runtime) throw new Error("未配置 FEISHU_APP_ID 或 FEISHU_APP_SECRET，请在插件设置中补全后重试。");
			return runtime.handleEvents(events, context);
		}
	}],
	onClose: () => {
		runtime?.stop();
	}
});
export {};
