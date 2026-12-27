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
// ntfy/src/ntfy-client.ts
var MAX_SEEN = 1e3;
var MAX_QUEUE = 100;
var DEFAULT_MAX_AGE_MS = 18e5;
var DEFAULT_BACKOFF_BASE_MS = 1e3;
var DEFAULT_BACKOFF_MAX_MS = 6e4;
function loadState(filePath, legacySeenFile) {
	const empty = {
		seenEventIds: [],
		deliveryQueue: []
	};
	if (!filePath) return empty;
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
		if (parsed && typeof parsed === "object") return {
			seenEventIds: Array.isArray(parsed.seenEventIds) ? parsed.seenEventIds.slice(-1e3) : [],
			deliveryQueue: Array.isArray(parsed.deliveryQueue) ? parsed.deliveryQueue.slice(-100) : []
		};
	} catch {
		if (legacySeenFile) try {
			const legacy = JSON.parse(fs.readFileSync(legacySeenFile, "utf8"));
			if (Array.isArray(legacy)) return {
				seenEventIds: legacy.slice(-1e3),
				deliveryQueue: []
			};
		} catch {}
	}
	return empty;
}
function saveState(dataDir, filePath, state) {
	if (!filePath) return;
	try {
		fs.mkdirSync(dataDir, { recursive: true });
		const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(state), { mode: 384 });
		fs.renameSync(tmp, filePath);
	} catch {}
}
function redact(msg, secret) {
	const s = String(msg ?? "");
	return secret ? s.split(secret).join("***") : s;
}
function buildPayload(topic, event) {
	const kind = event?.kind || "";
	const pending = event?.pending;
	let label = "通知";
	let priority = 3;
	const tags = [];
	if (kind === "turn.ended") {
		label = "回合已完成";
		priority = 3;
		tags.push("white_check_mark");
	} else if (kind === "session.waiting") {
		label = pending?.type === "question" ? "等待回答" : "等待审批";
		priority = 4;
		tags.push("bell");
	} else if (kind === "session.failed") {
		label = "会话出错";
		priority = 4;
		tags.push("warning");
	} else if (kind === "app.stopped") {
		label = "应用已停止";
		priority = 4;
		tags.push("octagonal_sign");
	}
	const subject = event?.title || event?.app?.name || event?.conversationId || "";
	const title = subject ? `${label} · ${subject}` : label;
	const lines = [];
	const meta = [];
	if (event?.agent?.name) meta.push(`Agent：${event.agent.name}`);
	if (event?.device?.name) meta.push(`设备：${event.device.name}`);
	if (meta.length > 0) lines.push(meta.join(" · "));
	if (pending?.tool) lines.push(`工具：${pending.tool}`);
	if (pending?.summary) lines.push(`内容：${pending.summary}`);
	if (event?.error) lines.push(`错误：${event.error}`);
	if (event?.body) lines.push(String(event.body));
	const payload = {
		topic,
		title,
		message: lines.join("\n") || title,
		priority,
		tags
	};
	if (event?.url) payload.click = String(event.url);
	return payload;
}
function parseRetryAfterMs(headerVal) {
	if (!headerVal) return 1e3;
	const secs = Number(headerVal);
	if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1e3, 3e4);
	const ts = Date.parse(headerVal);
	if (Number.isFinite(ts)) return Math.min(Math.max(0, ts - Date.now()), 3e4);
	return 1e3;
}
/** 创建 ntfy 事件发布器。 */
function createNtfyPublisher(opts) {
	const serverUrl = String(opts.serverUrl || "https://ntfy.sh").replace(/\/+$/, "");
	const topic = String(opts.topic || "").trim();
	const token = String(opts.token || "").trim();
	const dataDir = opts.dataDir || "";
	const stderr = opts.stderr || process.stderr;
	const timeoutMs = opts.timeoutMs ?? 8e3;
	const backoffBaseMs = opts.deliveryBackoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
	const backoffMaxMs = opts.deliveryBackoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
	const maxAgeMs = opts.deliveryMaxAgeMs ?? DEFAULT_MAX_AGE_MS;
	const stateFile = dataDir ? path.join(dataDir, "state.json") : "";
	const state = loadState(stateFile, dataDir ? path.join(dataDir, "seen.json") : "");
	const seenSet = new Set(state.seenEventIds);
	let stopped = false;
	let draining = false;
	let retryTimer = null;
	function persist() {
		saveState(dataDir, stateFile, state);
	}
	function logWarn(msg) {
		try {
			stderr.write(`[ntfy] WARN: ${redact(msg, token)}\n`);
		} catch {}
	}
	function markSeen(id) {
		if (!id || seenSet.has(id)) return;
		seenSet.add(id);
		state.seenEventIds.push(id);
		while (state.seenEventIds.length > MAX_SEEN) {
			const dropped = state.seenEventIds.shift();
			if (dropped !== void 0) seenSet.delete(dropped);
		}
		persist();
	}
	async function publishOnce(event) {
		const payload = buildPayload(topic, event);
		const headers = { "Content-Type": "application/json; charset=utf-8" };
		if (token) headers.Authorization = `Bearer ${token}`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		try {
			const res = await fetch(`${serverUrl}/`, {
				method: "POST",
				headers,
				body: JSON.stringify(payload),
				signal: controller.signal
			});
			if (res.status === 429) throw new HttpError("ntfy 限流（429）", {
				status: 429,
				retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after"))
			});
			if (!res.ok) throw new HttpError(`HTTP ${res.status}`, { status: res.status });
		} finally {
			clearTimeout(timer);
		}
	}
	function isPermanent4xx(status) {
		const st = Number(status);
		return Number.isFinite(st) && st >= 400 && st < 500 && st !== 429;
	}
	function scheduleDrain(delayMs = 0) {
		if (stopped || draining) return;
		if (retryTimer) {
			clearTimeout(retryTimer);
			retryTimer = null;
		}
		if (delayMs <= 0) {
			queueMicrotask(() => {
				if (!stopped) drain();
			});
			return;
		}
		retryTimer = setTimeout(() => {
			retryTimer = null;
			if (!stopped) drain();
		}, delayMs);
		if (typeof retryTimer.unref === "function") retryTimer.unref();
	}
	async function drain() {
		if (stopped || draining) return;
		draining = true;
		let scheduleLaterMs = null;
		try {
			while (!stopped && state.deliveryQueue.length > 0) {
				const item = state.deliveryQueue[0];
				if (Date.now() - (item.enqueuedAt || 0) > maxAgeMs) {
					logWarn(`事件投递超时（超过 30 分钟），已丢弃（event=${item.event?.id || ""}）`);
					state.deliveryQueue.shift();
					persist();
					continue;
				}
				const waitMs = (item.nextAttemptAt || 0) - Date.now();
				if (waitMs > 0) {
					scheduleLaterMs = waitMs;
					break;
				}
				try {
					await publishOnce(item.event);
					state.deliveryQueue.shift();
					persist();
				} catch (err) {
					const { status, message, retryAfterMs } = errorInfo(err);
					if (isPermanent4xx(status)) {
						logWarn(`推送失败（HTTP ${status}，永久错误，已丢弃，event=${item.event?.id || ""}）`);
						state.deliveryQueue.shift();
						persist();
						continue;
					}
					const attempts = (item.attempts || 0) + 1;
					const expDelay = Math.min(backoffBaseMs * 2 ** (attempts - 1), backoffMaxMs);
					const retryDelay = status === 429 && typeof retryAfterMs === "number" ? Math.min(Math.max(retryAfterMs, 0), backoffMaxMs) : expDelay;
					item.attempts = attempts;
					item.nextAttemptAt = Date.now() + retryDelay;
					persist();
					logWarn(`推送失败，将在 ${retryDelay}ms 后第 ${attempts} 次重试（event=${item.event?.id || ""}）：${message || err}`);
					scheduleLaterMs = retryDelay;
					break;
				}
			}
		} finally {
			draining = false;
		}
		if (!stopped && scheduleLaterMs !== null) scheduleDrain(scheduleLaterMs);
	}
	if (state.deliveryQueue.length > 0) {
		const head = state.deliveryQueue[0];
		scheduleDrain(Math.max(0, (head.nextAttemptAt || 0) - Date.now()));
	}
	return {
		async handleEvents(events) {
			const list = Array.isArray(events) ? events : [];
			const accepted = [];
			const skipped = [];
			const now = Date.now();
			for (const ev of list) {
				if (!ev || typeof ev !== "object") continue;
				const id = typeof ev.id === "string" ? ev.id : "";
				if (id && seenSet.has(id)) {
					skipped.push(id);
					continue;
				}
				if (id) {
					markSeen(id);
					accepted.push(id);
				}
				state.deliveryQueue.push({
					event: ev,
					enqueuedAt: now,
					attempts: 0,
					nextAttemptAt: 0
				});
				while (state.deliveryQueue.length > MAX_QUEUE) state.deliveryQueue.shift();
			}
			if (state.deliveryQueue.length > 0) {
				persist();
				scheduleDrain(0);
			}
			return {
				accepted,
				skipped
			};
		},
		stop() {
			stopped = true;
			if (retryTimer) {
				clearTimeout(retryTimer);
				retryTimer = null;
			}
		}
	};
}
// ntfy/src/server.ts
var serverUrl = (process.env.NTFY_SERVER_URL || "https://ntfy.sh").trim();
var topic = (process.env.NTFY_TOPIC || "").trim();
var token = (process.env.NTFY_TOKEN || "").trim();
var dataDir = (process.env.PLUGIN_DATA || "").trim();
var publisher = topic ? createNtfyPublisher({
	serverUrl,
	topic,
	token,
	dataDir
}) : null;
serve({
	name: "ntfy",
	version: "0.1.0",
	tools: [{
		name: "agentre_events",
		title: "接收 Agentre 事件",
		description: "将 Agentre 事件推送到 ntfy 主题",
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
		handler: async ({ events }) => {
			if (!publisher) throw new Error("未配置 NTFY_TOPIC，请在插件设置中填写 ntfy 主题后重试。");
			return publisher.handleEvents(events);
		}
	}],
	onClose: () => {
		publisher?.stop();
	}
});
export {};
