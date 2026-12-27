import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
// lib/errors.ts
/** 读取捕获到的错误；不是对象时各项为空。 */
function errorInfo(err) {
	return err !== null && typeof err === "object" ? err : {};
}
// status-panel/src/store.ts
var BUCKET_MS = 3e5;
function emptyState() {
	return {
		version: 1,
		settings: { agentName: "" },
		targets: []
	};
}
function bucketStart(ms) {
	return Math.floor(ms / BUCKET_MS) * BUCKET_MS;
}
function normalizeUrl(raw) {
	const trimmed = String(raw || "").trim();
	let parsed;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error("请输入合法的 http:// 或 https:// 网址");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("仅支持 http:// 或 https:// 网址");
	return parsed.toString();
}
function sanitizeVisitorUrl(raw) {
	try {
		const parsed = new URL(raw);
		return `${parsed.origin}${parsed.pathname}`;
	} catch {
		return "";
	}
}
function pruneBuckets(history, nowMs) {
	if (!Array.isArray(history)) return [];
	const minSlot = bucketStart(nowMs) - 287 * BUCKET_MS;
	const bySlot = /* @__PURE__ */ new Map();
	for (const item of history) {
		if (!item || typeof item !== "object") continue;
		if (typeof item.at !== "number" || !Number.isFinite(item.at)) continue;
		if (typeof item.up !== "number" || !Number.isFinite(item.up) || item.up < 0) continue;
		if (typeof item.down !== "number" || !Number.isFinite(item.down) || item.down < 0) continue;
		const up = Math.trunc(item.up);
		const down = Math.trunc(item.down);
		const total = up + down;
		if (total <= 0) continue;
		const slot = bucketStart(item.at);
		if (slot < minSlot) continue;
		const latencyMs = typeof item.latencyMs === "number" && Number.isFinite(item.latencyMs) ? Math.max(0, Math.round(item.latencyMs)) : 0;
		const existing = bySlot.get(slot);
		if (!existing) bySlot.set(slot, {
			at: slot,
			up,
			down,
			latencyMs
		});
		else {
			const prevTotal = existing.up + existing.down;
			const nextTotal = prevTotal + total;
			existing.up += up;
			existing.down += down;
			existing.latencyMs = Math.round((existing.latencyMs * prevTotal + latencyMs * total) / nextTotal);
		}
	}
	const sorted = Array.from(bySlot.values()).sort((a, b) => a.at - b.at);
	if (sorted.length > 288) return sorted.slice(sorted.length - 288);
	return sorted;
}
function normalizeLastCheck(raw) {
	if (!raw || typeof raw !== "object") return null;
	if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
	return {
		at: raw.at,
		ok: Boolean(raw.ok),
		status: typeof raw.status === "number" && Number.isFinite(raw.status) ? raw.status : 0,
		latencyMs: typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs) ? Math.max(0, Math.round(raw.latencyMs)) : 0,
		error: typeof raw.error === "string" ? raw.error : ""
	};
}
/** 裁剪状态供接口返回；访客视图仅保留 origin + pathname，并剥离错误详情、agent 设置与排查结果。 */
function toPublicState(state, opts = {}) {
	const visitor = Boolean(opts.visitor);
	const targets = state.targets.map((t) => {
		const base = {
			id: t.id,
			name: t.name,
			url: visitor ? sanitizeVisitorUrl(t.url) : t.url,
			createdAt: t.createdAt,
			lastState: t.lastState,
			previousState: t.previousState,
			stateChangedAt: t.stateChangedAt,
			lastCheck: t.lastCheck ? visitor ? {
				at: t.lastCheck.at,
				ok: Boolean(t.lastCheck.ok),
				latencyMs: t.lastCheck.latencyMs
			} : { ...t.lastCheck } : null,
			history: t.history.map((h) => ({
				at: h.at,
				up: h.up,
				down: h.down,
				latencyMs: h.latencyMs
			}))
		};
		if (!visitor && t.investigation) base.investigation = {
			...t.investigation,
			messages: Array.isArray(t.investigation.messages) ? t.investigation.messages.map((m) => ({
				role: m.role,
				text: m.text
			})) : []
		};
		return base;
	});
	const out = {
		visitor,
		config: {
			checkIntervalSeconds: opts.intervalSeconds ?? 60,
			timeoutSeconds: opts.timeoutSeconds ?? 10
		},
		targets
	};
	if (!visitor) out.settings = { agentName: state.settings.agentName || "" };
	return out;
}
/** 创建基于 state.json 的原子持久化存储。 */
async function createStateStore(opts) {
	const dataDir = opts.dataDir;
	const now = opts.now || (() => Date.now());
	const statePath = path.join(dataDir, "state.json");
	await fs.mkdir(dataDir, { recursive: true });
	let state = emptyState();
	try {
		const raw = await fs.readFile(statePath, "utf8");
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch {
			parsed = null;
		}
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const nowMs = now();
			state = {
				version: 1,
				settings: { agentName: typeof parsed.settings?.agentName === "string" ? parsed.settings.agentName : "" },
				targets: Array.isArray(parsed.targets) ? parsed.targets.filter((t) => t && typeof t === "object").map((t) => ({
					id: String(t.id || crypto.randomUUID()),
					name: String(t.name || ""),
					url: String(t.url || ""),
					createdAt: typeof t.createdAt === "number" && Number.isFinite(t.createdAt) ? t.createdAt : nowMs,
					lastState: t.lastState === "up" || t.lastState === "down" ? t.lastState : "unknown",
					previousState: t.previousState === "up" || t.previousState === "down" ? t.previousState : null,
					stateChangedAt: typeof t.stateChangedAt === "number" && Number.isFinite(t.stateChangedAt) ? t.stateChangedAt : null,
					lastCheck: normalizeLastCheck(t.lastCheck),
					history: pruneBuckets(t.history, nowMs),
					investigation: t.investigation && typeof t.investigation === "object" ? t.investigation : null
				})) : []
			};
		} else {
			const badPath = path.join(dataDir, `state.json.bad-${now()}`);
			try {
				await fs.rename(statePath, badPath);
			} catch {}
			state = emptyState();
		}
	} catch (err) {
		if (errorInfo(err).code !== "ENOENT") state = emptyState();
	}
	let saveChain = Promise.resolve();
	function persist() {
		const snapshot = JSON.stringify(state, null, 2) + "\n";
		const writePromise = saveChain.catch(() => {}).then(async () => {
			const tmpPath = path.join(dataDir, `state.json.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
			try {
				await fs.writeFile(tmpPath, snapshot, "utf8");
				await fs.rename(tmpPath, statePath);
			} catch (err) {
				await fs.unlink(tmpPath).catch(() => {});
				throw err;
			}
		});
		saveChain = writePromise.catch(() => {});
		return writePromise;
	}
	return {
		getState() {
			return state;
		},
		getTarget(id) {
			return state.targets.find((t) => t.id === id) || null;
		},
		async addTarget({ name, url }) {
			const cleanUrl = normalizeUrl(url);
			const cleanName = String(name || "").trim() || new URL(cleanUrl).hostname;
			if (cleanName.length > 80) throw new Error("名称不能超过 80 个字符");
			const target = {
				id: crypto.randomUUID(),
				name: cleanName,
				url: cleanUrl,
				createdAt: now(),
				lastState: "unknown",
				previousState: null,
				stateChangedAt: null,
				lastCheck: null,
				history: [],
				investigation: null
			};
			state.targets.push(target);
			await persist();
			return target;
		},
		async removeTarget(id) {
			const idx = state.targets.findIndex((t) => t.id === id);
			if (idx < 0) return false;
			state.targets.splice(idx, 1);
			await persist();
			return true;
		},
		async recordCheck(id, entry) {
			const target = state.targets.find((t) => t.id === id);
			if (!target) return null;
			const at = typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : now();
			const record = {
				at,
				ok: Boolean(entry.ok),
				status: typeof entry.status === "number" && Number.isFinite(entry.status) ? entry.status : 0,
				latencyMs: typeof entry.latencyMs === "number" && Number.isFinite(entry.latencyMs) ? Math.max(0, Math.round(entry.latencyMs)) : 0,
				error: entry.error ? String(entry.error) : ""
			};
			const nextState = record.ok ? "up" : "down";
			if (target.lastState !== nextState) {
				target.previousState = target.lastState === "unknown" ? null : target.lastState;
				target.lastState = nextState;
				target.stateChangedAt = at;
			}
			target.lastCheck = record;
			const slot = bucketStart(at);
			const nextHistory = target.history.map((b) => ({ ...b }));
			const existing = nextHistory.find((b) => b.at === slot);
			if (existing) {
				const prevTotal = existing.up + existing.down;
				if (record.ok) existing.up += 1;
				else existing.down += 1;
				existing.latencyMs = Math.round((existing.latencyMs * prevTotal + record.latencyMs) / (prevTotal + 1));
			} else nextHistory.push({
				at: slot,
				up: record.ok ? 1 : 0,
				down: record.ok ? 0 : 1,
				latencyMs: record.latencyMs
			});
			target.history = pruneBuckets(nextHistory, at);
			await persist();
			return target;
		},
		async updateSettings({ agentName }) {
			const clean = String(agentName || "").trim();
			if (clean.length > 120) throw new Error("agent 名称不能超过 120 个字符");
			state.settings.agentName = clean;
			await persist();
			return { ...state.settings };
		},
		async updateInvestigation(id, patch) {
			const target = state.targets.find((t) => t.id === id);
			if (!target) return null;
			target.investigation = {
				...target.investigation || {
					conversationId: "",
					agentName: "",
					status: "idle",
					updatedAt: now(),
					lastError: "",
					lastResult: "",
					messages: []
				},
				...patch,
				updatedAt: now()
			};
			await persist();
			return target.investigation;
		},
		async flush() {
			await saveChain;
		}
	};
}
// status-panel/src/checker.ts
var TIMEOUT_CODES = /* @__PURE__ */ new Set([
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"ETIMEDOUT",
	"ABORT_ERR"
]);
var DNS_CODES = /* @__PURE__ */ new Set(["ENOTFOUND", "EAI_AGAIN"]);
var RESET_CODES = /* @__PURE__ */ new Set([
	"ECONNRESET",
	"EPIPE",
	"UND_ERR_SOCKET"
]);
var TLS_CODES = /* @__PURE__ */ new Set([
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"ERR_TLS_CERT_ALTNAME_INVALID"
]);
function collectErrorChain(root) {
	const nodes = [];
	const seen = /* @__PURE__ */ new Set();
	const queue = [root];
	while (queue.length > 0) {
		const cur = queue.shift();
		if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
		seen.add(cur);
		nodes.push(cur);
		if (cur.cause) queue.push(cur.cause);
		if (Array.isArray(cur.errors)) for (const sub of cur.errors) queue.push(sub);
	}
	return nodes;
}
/** 将 fetch / undici 异常（含 cause 链与 AggregateError.errors）映射为中文错误说明。 */
function describeFetchError(err) {
	const nodes = collectErrorChain(err);
	for (const node of nodes) {
		const code = typeof node.code === "string" ? node.code.toUpperCase() : "";
		if (TIMEOUT_CODES.has(code)) return "请求超时";
		if (DNS_CODES.has(code)) return "域名解析失败";
		if (code === "ECONNREFUSED") return "连接被拒绝";
		if (RESET_CODES.has(code)) return "连接被重置";
		if (code.startsWith("CERT_") || code.startsWith("ERR_TLS_") || TLS_CODES.has(code)) return "TLS 证书校验失败";
	}
	for (const node of nodes) {
		const name = String(node.name || "");
		const msg = String(node.message || "");
		if (name === "TimeoutError" || name === "AbortError" || /timeout|aborted/i.test(msg)) return "请求超时";
		if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return "域名解析失败";
		if (/ECONNREFUSED/i.test(msg)) return "连接被拒绝";
		if (/ECONNRESET|socket hang up/i.test(msg)) return "连接被重置";
		if (/CERT|TLS|SSL/i.test(msg)) return "TLS 证书校验失败";
	}
	return "网络请求失败";
}
/** 对单个目标执行一次 HTTP 探测。 */
async function checkTarget(target, opts = {}) {
	const timeoutMs = opts.timeoutMs ?? 1e4;
	const fetchImpl = opts.fetchImpl || globalThis.fetch;
	const now = opts.now || (() => Date.now());
	const start = now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	if (typeof timer.unref === "function") timer.unref();
	try {
		const res = await fetchImpl(target.url, {
			method: "GET",
			redirect: "follow",
			signal: controller.signal,
			headers: { "user-agent": "Agentre-Status-Panel/0.1" }
		});
		const latencyMs = Math.max(0, now() - start);
		const status = Number(res?.status || 0);
		try {
			await res?.body?.cancel?.();
		} catch {}
		const ok = status >= 200 && status < 400;
		return {
			at: now(),
			ok,
			status,
			latencyMs,
			error: ok ? "" : `HTTP ${status}`
		};
	} catch (err) {
		return {
			at: now(),
			ok: false,
			status: 0,
			latencyMs: Math.max(0, now() - start),
			error: describeFetchError(err)
		};
	} finally {
		clearTimeout(timer);
	}
}
/** 创建定时巡检调度器。 */
function createScheduler(opts) {
	const { store, intervalMs, timeoutMs, fetchImpl, now } = opts;
	let timer = null;
	let runningAll = false;
	async function checkOne(id) {
		const target = store.getTarget(id);
		if (!target) return null;
		const result = await checkTarget(target, {
			timeoutMs,
			fetchImpl,
			now
		});
		return store.recordCheck(id, result);
	}
	async function checkAll() {
		if (runningAll) return;
		runningAll = true;
		try {
			const ids = store.getState().targets.map((t) => t.id);
			await Promise.allSettled(ids.map((id) => checkOne(id)));
		} catch {} finally {
			runningAll = false;
		}
	}
	function start() {
		if (timer) return;
		checkAll();
		timer = setInterval(() => {
			checkAll();
		}, intervalMs);
		if (typeof timer.unref === "function") timer.unref();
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
		checkAll
	};
}
// status-panel/src/request-error.ts
/** 要连同 HTTP 状态码一起返回给页面的失败。 */
var RequestError = class extends Error {
	statusCode;
	constructor(message, statusCode) {
		super(message);
		this.statusCode = statusCode;
	}
};
// status-panel/src/agent.ts
var NOT_GRANTED_RE = /not_allowed|not_granted|not\s+allowed|not\s+granted|unauthorized|forbidden|permission\s+denied|未获允许|未授权|未开启|不允许/i;
var BUSY_RE = /\bbusy\b|too\s+many\s+concurrent|并发|同时最多|正忙/i;
var NOT_FOUND_RE = /not_found|not\s+found|no\s+such\s+agent|unknown\s+agent|找不到|不存在/i;
var OFFLINE_RE = /\boffline\b|unreachable|econnrefused|enoent|not\s+running|无法连接|未登录/i;
function defaultRunner(args, { signal, timeoutMs = 45e3 } = {}) {
	return new Promise((resolve) => {
		execFile("agrctl", args, {
			env: process.env,
			timeout: timeoutMs,
			maxBuffer: 4194304,
			signal
		}, (err, stdout, stderr) => {
			if (err) {
				const exitCode = typeof err.code === "number" ? err.code : 1;
				const errMsg = String(stderr || err.message || "").trim();
				resolve({
					stdout: String(stdout || ""),
					stderr: errMsg,
					exitCode
				});
				return;
			}
			resolve({
				stdout: String(stdout || ""),
				stderr: String(stderr || ""),
				exitCode: 0
			});
		});
	});
}
function parseJsonSafe(text) {
	const trimmed = String(text || "").trim();
	if (!trimmed) return null;
	try {
		return JSON.parse(trimmed);
	} catch {
		return null;
	}
}
function classifyAgrctlError(res) {
	const combined = `${res?.stderr || ""}\n${res?.stdout || ""}`;
	const parsed = parseJsonSafe(res?.stderr) || parseJsonSafe(res?.stdout);
	const code = String(parsed?.code || parsed?.error?.code || "").toLowerCase();
	if (code === "not_allowed" || code === "not_granted" || code === "agent_not_allowed" || NOT_GRANTED_RE.test(combined)) return "not_allowed";
	if (code === "busy" || BUSY_RE.test(combined)) return "busy";
	if (code === "not_found" || NOT_FOUND_RE.test(combined)) return "not_found";
	if (code === "offline" || OFFLINE_RE.test(combined)) return "offline";
	return "unknown";
}
/** 把 agrctl 退出错误翻译为面向用户的中文说明与下一步指引。 */
function formatAgrctlError(res, agentName = "") {
	const kind = classifyAgrctlError(res);
	if (kind === "not_allowed") return "尚未获得使用 agent 的权限。请在 Agentre「应用 → 状态面板 → 设置」中开启「允许使用 agent」并勾选可用的 agent 后重试。";
	if (kind === "busy") return "当前有过多排查任务正在运行（最多同时 3 个），请等待现有任务完成或停止后再试。";
	if (kind === "not_found") return `找不到${agentName ? `「${agentName}」` : "指定的"} agent，或该 agent 未授权给此应用。请核对上方设置中的 agent 名称，并在 Agentre 应用设置中确认已勾选。`;
	if (kind === "offline") return "无法连接到 Agentre 控制服务，请确认 Agentre 正在运行且已登录账号后重试。";
	return "调用 agent 失败，请检查 Agentre 应用设置中的 agent 授权与运行状态后重试。";
}
/** 基于 5 分钟分桶历史与最近一次探测结果构造默认排查提示词。 */
function buildDefaultPrompt(target) {
	const buckets = Array.isArray(target.history) ? target.history : [];
	let totalUp = 0;
	let totalDown = 0;
	for (const b of buckets) {
		totalUp += Number(b?.up || 0);
		totalDown += Number(b?.down || 0);
	}
	const totalChecks = totalUp + totalDown;
	const availability = totalChecks > 0 ? `${(totalUp / totalChecks * 100).toFixed(totalDown === 0 ? 0 : 1)}%` : "暂无数据";
	const recentBuckets = buckets.slice(-10).map((b) => {
		return `- ${new Date(b.at).toISOString()} 正常 ${b.up} 次，异常 ${b.down} 次，平均耗时 ${b.latencyMs}ms`;
	});
	const lines = [
		`请帮我排查监控目标「${target.name}」的当前状态：`,
		`- 地址：${target.url}`,
		`- 当前状态：${target.lastState === "down" ? "访问异常" : target.lastState === "up" ? "运行正常" : "未知"}`,
		`- 近 24 小时统计：可用率 ${availability}（正常 ${totalUp} 次，异常 ${totalDown} 次，共 ${buckets.length} 个 5 分钟桶）`
	];
	if (target.lastCheck) lines.push(`- 最近一次探测：HTTP ${target.lastCheck.status || "-"}，耗时 ${target.lastCheck.latencyMs}ms${target.lastCheck.error ? `，错误：${target.lastCheck.error}` : ""}`);
	if (recentBuckets.length > 0) lines.push("- 最近 5 分钟分桶记录：", ...recentBuckets);
	lines.push("请分析可能的原因并给出排查或恢复建议。用纯文本回答，先说结论，再列建议，300 字以内，不要用 Markdown 标题、表格或代码块。");
	return lines.join("\n");
}
function extractMessages(rawStdout) {
	const parsed = parseJsonSafe(rawStdout);
	return (Array.isArray(parsed?.messages) ? parsed.messages : []).filter((m) => m !== null && typeof m.text === "string" && m.text.trim() !== "").map((m) => ({
		role: m.role === "user" ? "user" : "assistant",
		text: m.text
	}));
}
function latestAssistantText(messages, fallback = "") {
	for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "assistant" && messages[i].text.trim()) return messages[i].text;
	return fallback;
}
function sleepAbortable(ms, signal) {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		if (typeof timer.unref === "function") timer.unref();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
/** 创建 agent 排查控制器。 */
function createAgentController(opts) {
	const store = opts.store;
	const runner = opts.runner || defaultRunner;
	const waitingPollMs = opts.waitingPollMs ?? 5e3;
	const initialBackoffMs = opts.initialBackoffMs ?? 5e3;
	const maxBackoffMs = opts.maxBackoffMs ?? 6e4;
	const activeLoops = /* @__PURE__ */ new Map();
	const startingTargets = /* @__PURE__ */ new Set();
	let disposed = false;
	function cancelLoop(targetId) {
		const ctrl = activeLoops.get(targetId);
		if (ctrl) {
			ctrl.abort();
			activeLoops.delete(targetId);
		}
	}
	async function safeUpdate(targetId, patch, signal) {
		if (disposed || signal?.aborted) return null;
		if (!store.getTarget(targetId)) return null;
		return store.updateInvestigation(targetId, patch);
	}
	async function fetchMessages(conversationId, signal) {
		if (disposed || signal?.aborted) return null;
		const res = await runner([
			"messages",
			conversationId,
			"--last",
			"20",
			"-o",
			"json"
		], {
			signal,
			timeoutMs: 15e3
		});
		if (res.exitCode !== 0) return null;
		return extractMessages(res.stdout);
	}
	function startFollowLoop(targetId, conversationId) {
		if (disposed || !conversationId) return;
		cancelLoop(targetId);
		const controller = new AbortController();
		activeLoops.set(targetId, controller);
		(async () => {
			let backoffMs = initialBackoffMs;
			try {
				while (!controller.signal.aborted && !disposed) {
					const target = store.getTarget(targetId);
					if (!target || target.investigation?.conversationId !== conversationId) return;
					const waitRes = await runner([
						"wait",
						conversationId,
						"--timeout",
						"30s",
						"-o",
						"json"
					], {
						signal: controller.signal,
						timeoutMs: 4e4
					});
					if (controller.signal.aborted || disposed) return;
					const parsed = parseJsonSafe(waitRes.stdout);
					const status = parsed?.status || "";
					if (waitRes.exitCode === 5 || status === "running") {
						backoffMs = initialBackoffMs;
						const partial = await fetchMessages(conversationId, controller.signal);
						if (partial && !controller.signal.aborted && !disposed) await safeUpdate(targetId, {
							status: "running",
							lastError: "",
							messages: partial,
							lastResult: latestAssistantText(partial, target.investigation?.lastResult || "")
						}, controller.signal);
						continue;
					}
					if (waitRes.exitCode === 4 || status === "waiting") {
						backoffMs = initialBackoffMs;
						const messages = await fetchMessages(conversationId, controller.signal) || target.investigation?.messages || [];
						await safeUpdate(targetId, {
							status: "waiting",
							lastError: "agent 正在等待你的确认或输入，请在 Agentre 对话列表中打开该会话处理后继续。",
							lastResult: latestAssistantText(messages, parsed?.text || target.investigation?.lastResult || ""),
							messages
						}, controller.signal);
						await sleepAbortable(waitingPollMs, controller.signal);
						continue;
					}
					if (waitRes.exitCode === 0 || status === "idle") {
						const messages = await fetchMessages(conversationId, controller.signal) || target.investigation?.messages || [];
						await safeUpdate(targetId, {
							status: "idle",
							lastError: "",
							lastResult: latestAssistantText(messages, parsed?.text || target.investigation?.lastResult || ""),
							messages
						}, controller.signal);
						return;
					}
					if (status === "stopped") {
						const messages = await fetchMessages(conversationId, controller.signal) || target.investigation?.messages || [];
						await safeUpdate(targetId, {
							status: "stopped",
							lastError: "",
							lastResult: latestAssistantText(messages, parsed?.text || target.investigation?.lastResult || ""),
							messages
						}, controller.signal);
						return;
					}
					if (status === "failed") {
						const messages = await fetchMessages(conversationId, controller.signal) || target.investigation?.messages || [];
						await safeUpdate(targetId, {
							status: "failed",
							lastError: parsed?.error ? `排查执行失败：${parsed.error}` : formatAgrctlError(waitRes, target.investigation?.agentName || ""),
							lastResult: latestAssistantText(messages, parsed?.text || target.investigation?.lastResult || ""),
							messages
						}, controller.signal);
						return;
					}
					const errKind = classifyAgrctlError(waitRes);
					if (errKind === "not_found" || errKind === "not_allowed") {
						await safeUpdate(targetId, {
							status: "failed",
							lastError: formatAgrctlError(waitRes, target.investigation?.agentName || "")
						}, controller.signal);
						return;
					}
					await sleepAbortable(backoffMs, controller.signal);
					backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
				}
			} catch {} finally {
				if (activeLoops.get(targetId) === controller) activeLoops.delete(targetId);
			}
		})();
	}
	return {
		resume() {
			if (disposed) return;
			for (const target of store.getState().targets) {
				const inv = target.investigation;
				if (inv && inv.conversationId && (inv.status === "running" || inv.status === "waiting")) startFollowLoop(target.id, inv.conversationId);
			}
		},
		cancel(targetId) {
			cancelLoop(targetId);
		},
		async investigate(targetId, { agentName, prompt } = {}) {
			const target = store.getTarget(targetId);
			if (!target) throw new RequestError("找不到对应的监控目标", 404);
			if (startingTargets.has(targetId) || target.investigation?.status === "running" || target.investigation?.status === "waiting") throw new RequestError("该目标当前已有正在进行的排查会话，请等待完成或先停止后再试。", 409);
			const chosenAgent = String(agentName || store.getState().settings.agentName || "").trim();
			if (!chosenAgent) throw new RequestError("请先在上方填写要使用的 agent 名称并保存，再发起排查。", 400);
			startingTargets.add(targetId);
			try {
				const text = String(prompt || "").trim() || buildDefaultPrompt(target);
				const res = await runner([
					"send",
					"--agent",
					chosenAgent,
					"-o",
					"json",
					"--",
					text
				], { timeoutMs: 3e4 });
				if (disposed) return null;
				if (res.exitCode !== 0) {
					const message = formatAgrctlError(res, chosenAgent);
					await safeUpdate(targetId, {
						agentName: chosenAgent,
						status: "failed",
						lastError: message
					});
					throw new RequestError(message, 400);
				}
				const parsed = parseJsonSafe(res.stdout) || {};
				const conversationId = String(parsed.session || parsed.conversationId || "").trim();
				if (!conversationId) {
					const message = "agent 未返回有效的会话标识，请检查 Agentre 状态后重试。";
					await safeUpdate(targetId, {
						agentName: chosenAgent,
						status: "failed",
						lastError: message
					});
					throw new RequestError(message, 502);
				}
				const inv = await safeUpdate(targetId, {
					conversationId,
					agentName: chosenAgent,
					status: "running",
					lastError: "",
					lastResult: "",
					messages: [{
						role: "user",
						text
					}]
				});
				if (inv) startFollowLoop(targetId, conversationId);
				return inv;
			} finally {
				startingTargets.delete(targetId);
			}
		},
		async followUp(targetId, { text } = {}) {
			const target = store.getTarget(targetId);
			if (!target) throw new RequestError("找不到对应的监控目标", 404);
			const conversationId = target.investigation?.conversationId;
			if (!conversationId) throw new RequestError("该目标尚未发起排查会话，请先点击「让 agent 排查」。", 400);
			const cleanText = String(text || "").trim();
			if (!cleanText) throw new RequestError("请输入追问内容", 400);
			const res = await runner([
				"send",
				"--session",
				conversationId,
				"-o",
				"json",
				"--",
				cleanText
			], { timeoutMs: 3e4 });
			if (disposed) return null;
			if (res.exitCode !== 0) throw new RequestError(formatAgrctlError(res, target.investigation?.agentName || ""), 400);
			const inv = await safeUpdate(targetId, {
				status: "running",
				lastError: "",
				messages: [...Array.isArray(target.investigation?.messages) ? target.investigation.messages : [], {
					role: "user",
					text: cleanText
				}]
			});
			if (inv) startFollowLoop(targetId, conversationId);
			return inv;
		},
		async stop(targetId) {
			const target = store.getTarget(targetId);
			if (!target) throw new RequestError("找不到对应的监控目标", 404);
			const conversationId = target.investigation?.conversationId;
			if (!conversationId) throw new RequestError("当前没有可停止的排查会话", 400);
			const following = activeLoops.has(targetId);
			cancelLoop(targetId);
			const res = await runner([
				"stop",
				conversationId,
				"-o",
				"json"
			], { timeoutMs: 15e3 });
			if (disposed) return null;
			if (res.exitCode !== 0) {
				if (following) startFollowLoop(targetId, conversationId);
				throw new RequestError(formatAgrctlError(res, target.investigation?.agentName || ""), 400);
			}
			const messages = await fetchMessages(conversationId) || target.investigation?.messages || [];
			return safeUpdate(targetId, {
				status: "stopped",
				lastError: "",
				lastResult: latestAssistantText(messages, target.investigation?.lastResult || ""),
				messages
			});
		},
		dispose() {
			disposed = true;
			for (const ctrl of activeLoops.values()) ctrl.abort();
			activeLoops.clear();
		}
	};
}
// status-panel/src/ui.ts
function escapeHtml(str) {
	return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function safeJsonForScript(value) {
	return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}
function formatIntervalText(seconds) {
	const s = Math.max(1, Math.round(Number(seconds) || 60));
	if (s % 3600 === 0) return `每 ${s / 3600} 小时检查一次`;
	if (s % 60 === 0) return `每 ${s / 60} 分钟检查一次`;
	return `每 ${s} 秒检查一次`;
}
function formatTimeHM(ms) {
	const d = new Date(ms);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function computeUptimeSlots(history, nowMs) {
	const HALF_HOUR_MS = 18e5;
	const SLOT_COUNT = 48;
	const firstSlot = Math.floor(nowMs / HALF_HOUR_MS) * HALF_HOUR_MS - 47 * HALF_HOUR_MS;
	const slots = [];
	for (let i = 0; i < SLOT_COUNT; i++) {
		const start = firstSlot + i * HALF_HOUR_MS;
		slots.push({
			start,
			end: start + HALF_HOUR_MS,
			up: 0,
			down: 0,
			status: "empty"
		});
	}
	const list = Array.isArray(history) ? history : [];
	for (let i = 0; i < list.length; i++) {
		const b = list[i];
		if (!b || typeof b.at !== "number") continue;
		const idx = Math.floor((b.at - firstSlot) / HALF_HOUR_MS);
		if (idx < 0 || idx >= SLOT_COUNT) continue;
		slots[idx].up += Number(b.up || 0);
		slots[idx].down += Number(b.down || 0);
	}
	for (let i = 0; i < SLOT_COUNT; i++) {
		const s = slots[i];
		if (s.up === 0 && s.down === 0) s.status = "empty";
		else if (s.down > 0 && s.up > 0) s.status = "partial";
		else if (s.down > 0) s.status = "down";
		else s.status = "up";
	}
	return slots;
}
function computeAvailabilityText(history) {
	const list = Array.isArray(history) ? history : [];
	let up = 0;
	let down = 0;
	for (let i = 0; i < list.length; i++) {
		up += Number(list[i]?.up || 0);
		down += Number(list[i]?.down || 0);
	}
	const total = up + down;
	if (total <= 0) return "—";
	const pct = up / total * 100;
	return down === 0 ? "100%" : `${pct.toFixed(1)}%`;
}
function renderUptimeSvg(history, nowMs) {
	const slots = computeUptimeSlots(history, nowMs);
	const barW = 3;
	const width = slots.length * 8 - 5;
	const height = 28;
	let rects = "";
	let totalUp = 0;
	let totalDown = 0;
	for (let i = 0; i < slots.length; i++) {
		const s = slots[i];
		totalUp += s.up;
		totalDown += s.down;
		const x = i * 8;
		const cls = s.status === "up" ? "bar-up" : s.status === "down" ? "bar-down" : s.status === "partial" ? "bar-partial" : "bar-empty";
		const range = `${formatTimeHM(s.start)}–${formatTimeHM(s.end)}`;
		const tip = s.status === "empty" ? `${range}：暂无数据` : `${range}：正常 ${s.up} 次，异常 ${s.down} 次`;
		rects += `<rect x="${x}" y="2" width="${barW}" height="24" rx="1" class="${cls}"><title>${escapeHtml(tip)}</title></rect>`;
	}
	const total = totalUp + totalDown;
	return `<svg class="uptime-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(total > 0 ? `近 24 小时共 ${total} 次探测，正常 ${totalUp} 次，异常 ${totalDown} 次` : "近 24 小时暂无历史记录")}" preserveAspectRatio="none">${rects}</svg><div class="uptime-axis"><span>24 小时前</span><span>现在</span></div>`;
}
function stateBadgeText(target, nowMs) {
	const isRecent = typeof target.stateChangedAt === "number" && nowMs - target.stateChangedAt >= 0 && nowMs - target.stateChangedAt < 6e5;
	if (target.lastState === "up") return isRecent && target.previousState === "down" ? "刚刚恢复" : "运行正常";
	if (target.lastState === "down") return isRecent && target.previousState === "up" ? "刚刚异常" : "访问异常";
	return "待检查";
}
function stateBadgeClass(target) {
	if (target.lastState === "up") return "badge-up";
	if (target.lastState === "down") return "badge-down";
	return "badge-unknown";
}
function invStatusLabel(st) {
	if (st === "running") return ["进行中", "badge-warn"];
	if (st === "waiting") return ["等待人工处理", "badge-warn"];
	if (st === "idle") return ["已完成", "badge-up"];
	if (st === "stopped") return ["已停止", "badge-unknown"];
	if (st === "failed") return ["排查失败", "badge-down"];
	return ["未开始", "badge-unknown"];
}
function renderOwnerExtras(target, confirmDeleteId) {
	const inv = target.investigation;
	const busy = Boolean(inv && (inv.status === "running" || inv.status === "waiting"));
	const deleteControls = confirmDeleteId === target.id ? `<button type="button" class="btn btn-danger" data-action="delete-confirm" data-id="${escapeHtml(target.id)}">确认删除</button><button type="button" class="btn" data-action="delete-cancel" data-id="${escapeHtml(target.id)}">取消</button>` : `<button type="button" class="btn btn-danger" data-action="delete-request" data-id="${escapeHtml(target.id)}">删除</button>`;
	const actions = `<div class="card-actions"><button type="button" class="btn" data-action="check" data-id="${escapeHtml(target.id)}">立即检查</button><button type="button" class="btn btn-primary" data-action="investigate" data-id="${escapeHtml(target.id)}"${busy ? " disabled" : ""}>让 agent 排查</button>` + deleteControls + "</div>";
	if (!inv) return actions;
	const [label, cls] = invStatusLabel(inv.status);
	const stopBtn = inv.status === "running" || inv.status === "waiting" ? `<button type="button" class="btn btn-danger" data-action="stop" data-id="${escapeHtml(target.id)}">停止</button>` : "";
	const errHtml = inv.lastError ? `<div class="inv-error">${escapeHtml(inv.lastError)}</div>` : "";
	const resultText = inv.lastResult || (inv.status === "running" ? "进行中" : "");
	const resultHtml = resultText ? `<div class="inv-result">${escapeHtml(resultText)}</div>` : "";
	const inputId = `followup-${escapeHtml(target.id)}`;
	const followForm = inv.conversationId ? `<form class="inline-form" data-action="followup" data-id="${escapeHtml(target.id)}"><div class="field field-grow"><label for="${inputId}">追问</label><input id="${inputId}" name="text" type="text" placeholder="继续追问这个排查会话…" autocomplete="off"></div><button type="submit" class="btn"${inv.status === "running" ? " disabled" : ""}>发送追问</button></form>` : "";
	return actions + `<div class="inv-box"><div class="inv-head"><span>agent 排查${inv.agentName ? `（${escapeHtml(inv.agentName)}）` : ""}</span><div><span class="badge ${cls}">${escapeHtml(label)}</span> ${stopBtn}</div></div>` + errHtml + resultHtml + followForm + "</div>";
}
function renderTargetCardHtml(target, opts) {
	const visitor = Boolean(opts?.visitor);
	const nowMs = typeof opts?.nowMs === "number" ? opts.nowMs : Date.now();
	const confirmDeleteId = String(opts?.confirmDeleteId || "");
	const latency = target.lastCheck ? `${target.lastCheck.latencyMs} ms` : "—";
	const rate = computeAvailabilityText(target.history);
	const detail = visitor ? target.lastState === "up" ? "运行正常" : target.lastState === "down" ? "访问异常" : "尚未探测" : target.lastCheck && (target.lastCheck.error || (target.lastCheck.status ? `HTTP ${target.lastCheck.status}` : "")) || "尚未探测";
	const extra = !visitor && typeof renderOwnerExtras === "function" ? renderOwnerExtras(target, confirmDeleteId) : "";
	return `<article class="card" data-target-id="${escapeHtml(target.id)}"><div class="card-head"><div class="card-title-wrap"><h2 class="card-title">${escapeHtml(target.name)}</h2><a class="card-url" href="${escapeHtml(target.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(target.url)}</a></div><span class="badge ${stateBadgeClass(target)}">${escapeHtml(stateBadgeText(target, nowMs))}</span></div><div class="card-meta"><span>状态：${escapeHtml(detail)}</span><span>耗时：${escapeHtml(latency)}</span><span>24 小时可用率：${escapeHtml(rate)}</span></div><div class="uptime-wrap">${renderUptimeSvg(target.history, nowMs)}</div>` + extra + "</article>";
}
function cardSignature(target, opts) {
	const HALF_HOUR_MS = 18e5;
	const nowMs = typeof opts?.nowMs === "number" ? opts.nowMs : Date.now();
	return JSON.stringify({
		id: target.id,
		name: target.name,
		url: target.url,
		lastState: target.lastState,
		badge: stateBadgeText(target, nowMs),
		lastCheck: target.lastCheck,
		history: target.history,
		slotAnchor: Math.floor(nowMs / HALF_HOUR_MS),
		confirmDelete: opts?.confirmDeleteId === target.id,
		investigation: opts?.visitor ? null : target.investigation || null
	});
}
function diffCardList(prevOrder, prevSigs, nextTargets, opts) {
	const nextOrder = nextTargets.map((t) => t.id);
	const nextSet = new Set(nextOrder);
	const prevSet = new Set(prevOrder);
	const nextSigs = {};
	const toInsert = [];
	const toUpdate = [];
	const toRemove = prevOrder.filter((id) => !nextSet.has(id));
	for (let i = 0; i < nextTargets.length; i++) {
		const t = nextTargets[i];
		const sig = cardSignature(t, opts);
		nextSigs[t.id] = sig;
		if (!prevSet.has(t.id)) toInsert.push(t.id);
		else if (prevSigs[t.id] !== sig) toUpdate.push(t.id);
	}
	const keptPrev = prevOrder.filter((id) => nextSet.has(id));
	const keptNext = nextOrder.filter((id) => prevSet.has(id));
	let orderChanged = keptPrev.length !== keptNext.length;
	if (!orderChanged) {
		for (let i = 0; i < keptPrev.length; i++) if (keptPrev[i] !== keptNext[i]) {
			orderChanged = true;
			break;
		}
	}
	return {
		nextOrder,
		nextSigs,
		toRemove,
		toInsert,
		toUpdate,
		orderChanged
	};
}
function shouldPoll(visibilityState, inFlight) {
	return visibilityState === "visible" && !inFlight;
}
function buildSharedClientFunctions(visitor) {
	const fns = [
		escapeHtml,
		formatTimeHM,
		computeUptimeSlots,
		computeAvailabilityText,
		renderUptimeSvg,
		stateBadgeText,
		stateBadgeClass,
		renderTargetCardHtml,
		cardSignature,
		diffCardList,
		shouldPoll
	];
	if (!visitor) fns.push(invStatusLabel, renderOwnerExtras);
	return fns.map((fn) => fn.toString()).join("\n");
}
/** 渲染状态面板首页 HTML；publicState 须已经过 toPublicState 过滤。 */
function renderPageHtml(publicState, opts = {}) {
	const visitor = Boolean(publicState.visitor);
	const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
	const initialJson = safeJsonForScript(publicState);
	const intervalLabel = formatIntervalText(publicState.config?.checkIntervalSeconds || 60);
	const initialCardsHtml = publicState.targets.length ? publicState.targets.map((t) => renderTargetCardHtml(t, {
		visitor,
		nowMs,
		confirmDeleteId: ""
	})).join("") : `<div class="empty-state">${visitor ? "当前暂无公开的监控目标。" : "还没有监控目标，在上方添加第一个网址开始巡检。"}</div>`;
	const ownerControls = visitor ? "" : `
    <section class="panel" aria-label="监控设置与新增目标">
      <form id="add-target-form" class="inline-form">
        <div class="field">
          <label for="target-name">名称</label>
          <input id="target-name" name="name" type="text" placeholder="例如：官网首页" maxlength="80" autocomplete="off">
        </div>
        <div class="field field-grow">
          <label for="target-url">监控网址</label>
          <input id="target-url" name="url" type="url" placeholder="https://example.com/health" required autocomplete="off">
        </div>
        <button type="submit" class="btn btn-primary">添加目标</button>
        <button type="button" id="check-all-btn" class="btn">全部检查</button>
      </form>
      <form id="agent-setting-form" class="inline-form setting-row">
        <div class="field field-grow">
          <label for="agent-name">排查使用的 agent 名称</label>
          <input id="agent-name" name="agentName" type="text" placeholder="输入已授权给此应用的 agent 名称（只需设置一次）" value="${escapeHtml(publicState.settings?.agentName || "")}" maxlength="120" autocomplete="off">
        </div>
        <button type="submit" class="btn">保存设置</button>
      </form>
    </section>
  `;
	return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>状态面板</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #f0f2f5;
      --border: #dcdfe6;
      --text: #181a1f;
      --muted: #5c6370;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --up: #16a34a;
      --up-bg: rgba(22, 163, 74, 0.12);
      --down: #dc2626;
      --down-bg: rgba(220, 38, 38, 0.12);
      --warn: #d97706;
      --warn-bg: rgba(217, 119, 6, 0.12);
      --bar-empty: #e2e6ee;
      --radius: 10px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f1115;
        --surface: #171a21;
        --surface-2: #1f2430;
        --border: #2c3240;
        --text: #eef1f6;
        --muted: #9aa3b2;
        --primary: #3b82f6;
        --primary-hover: #60a5fa;
        --up: #22c55e;
        --up-bg: rgba(34, 197, 94, 0.16);
        --down: #ef4444;
        --down-bg: rgba(239, 68, 68, 0.16);
        --warn: #f59e0b;
        --warn-bg: rgba(245, 158, 11, 0.16);
        --bar-empty: #2a303d;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 960px; margin: 0 auto; padding: 20px 16px 40px; }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 16px;
    }
    h1 { margin: 0; font-size: 22px; }
    .subtitle { color: var(--muted); font-size: 13px; }
    .notice {
      padding: 10px 14px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--surface);
      margin-bottom: 16px;
      font-size: 14px;
    }
    .notice-error { border-color: var(--down); background: var(--down-bg); }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      margin-bottom: 16px;
    }
    .inline-form {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: flex-end;
    }
    .setting-row {
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }
    .field { display: flex; flex-direction: column; gap: 4px; min-width: 160px; }
    .field-grow { flex: 1 1 240px; }
    label { font-size: 12px; color: var(--muted); }
    input[type="text"], input[type="url"] {
      height: 36px;
      padding: 0 10px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
    }
    input:focus-visible, button:focus-visible, a:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 2px;
    }
    .btn {
      height: 36px;
      padding: 0 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--surface-2);
      color: var(--text);
      font-size: 13px;
      cursor: pointer;
    }
    .btn:hover:not(:disabled) { filter: brightness(0.96); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary {
      background: var(--primary);
      border-color: var(--primary);
      color: #ffffff;
    }
    .btn-primary:hover:not(:disabled) { background: var(--primary-hover); }
    .btn-danger { color: var(--down); }
    .cards { display: grid; gap: 14px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
    }
    .card-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
    }
    .card-title-wrap { min-width: 0; }
    .card-title { margin: 0 0 2px; font-size: 16px; }
    .card-url {
      color: var(--muted);
      font-size: 13px;
      text-decoration: none;
      word-break: break-all;
    }
    .card-url:hover { text-decoration: underline; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }
    .badge-up { color: var(--up); background: var(--up-bg); }
    .badge-down { color: var(--down); background: var(--down-bg); }
    .badge-unknown { color: var(--muted); background: var(--surface-2); }
    .badge-warn { color: var(--warn); background: var(--warn-bg); }
    .card-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 14px;
      margin: 10px 0 8px;
      font-size: 13px;
      color: var(--muted);
    }
    .uptime-wrap { margin: 8px 0 12px; }
    .uptime-svg { width: 100%; height: 28px; display: block; }
    .uptime-axis {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      color: var(--muted);
      margin-top: 4px;
    }
    .bar-up { fill: var(--up); }
    .bar-down { fill: var(--down); }
    .bar-partial { fill: var(--warn); }
    .bar-empty { fill: var(--bar-empty); }
    .card-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .inv-box {
      margin-top: 14px;
      padding: 12px;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .inv-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
      font-size: 13px;
    }
    .inv-result {
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      margin: 8px 0;
      max-height: 280px;
      overflow: auto;
    }
    .inv-error {
      padding: 8px 10px;
      border-radius: 6px;
      background: var(--down-bg);
      color: var(--down);
      font-size: 13px;
      margin: 8px 0;
    }
    .empty-state {
      text-align: center;
      padding: 36px 16px;
      color: var(--muted);
      background: var(--surface);
      border: 1px dashed var(--border);
      border-radius: var(--radius);
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; animation: none !important; }
    }
  </style>
</head>
<body>
  <main class="container">
    <header>
      <h1>状态面板</h1>
      <span class="subtitle" id="meta-info">${escapeHtml(intervalLabel)} · 保留 24 小时历史</span>
    </header>
    <div id="global-notice" class="notice" role="status" aria-live="polite" hidden></div>
    ${ownerControls}
    <section id="targets-list" class="cards" aria-label="监控目标列表">
      ${initialCardsHtml}
    </section>
  </main>
  <script>
    (() => {
      ${buildSharedClientFunctions(visitor)}

      let state = ${initialJson};
      const isVisitor = Boolean(state.visitor);
      const listEl = document.getElementById('targets-list');
      const noticeEl = document.getElementById('global-notice');
      let confirmDeleteId = '';
      let refreshing = false;
      const initNow = ${nowMs};
      let prevOrder = state.targets.map((t) => t.id);
      let prevSigs = {};
      for (const t of state.targets) {
        prevSigs[t.id] = cardSignature(t, { visitor: isVisitor, nowMs: initNow, confirmDeleteId });
      }

      function showNotice(msg, isError = false) {
        if (!msg) {
          noticeEl.hidden = true;
          noticeEl.textContent = '';
          return;
        }
        noticeEl.hidden = false;
        noticeEl.className = isError ? 'notice notice-error' : 'notice';
        noticeEl.textContent = msg;
      }

      async function api(urlPath, opts = {}) {
        const headers = Object.assign({ 'x-requested-with': 'fetch' }, opts.headers || {});
        if (opts.body !== undefined) headers['content-type'] = 'application/json';
        const res = await fetch(urlPath, {
          method: opts.method || 'GET',
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || ('请求失败（HTTP ' + res.status + '）'));
        }
        return data;
      }

      function createCardElement(html) {
        const tpl = document.createElement('template');
        tpl.innerHTML = html.trim();
        return tpl.content.firstElementChild;
      }

      function captureCardUi(cardEl) {
        const active = document.activeElement;
        const input = cardEl.querySelector('input[name="text"]');
        const resultEl = cardEl.querySelector('.inv-result');
        const focusedBtn = active && cardEl.contains(active) && active.tagName === 'BUTTON'
          ? active.dataset.action || ''
          : '';
        return {
          inputValue: input ? input.value : null,
          inputFocused: Boolean(input && active === input),
          selStart: input && active === input ? input.selectionStart : null,
          selEnd: input && active === input ? input.selectionEnd : null,
          scrollTop: resultEl ? resultEl.scrollTop : null,
          scrollLeft: resultEl ? resultEl.scrollLeft : null,
          focusedBtn,
        };
      }

      function restoreCardUi(cardEl, snap) {
        if (!snap) return;
        const resultEl = cardEl.querySelector('.inv-result');
        if (resultEl && snap.scrollTop !== null) {
          resultEl.scrollTop = snap.scrollTop;
          resultEl.scrollLeft = snap.scrollLeft || 0;
        }
        const input = cardEl.querySelector('input[name="text"]');
        if (input && snap.inputValue !== null) {
          input.value = snap.inputValue;
          if (snap.inputFocused) {
            input.focus({ preventScroll: true });
            if (typeof snap.selStart === 'number' && typeof snap.selEnd === 'number') {
              try { input.setSelectionRange(snap.selStart, snap.selEnd); } catch {}
            }
          }
        } else if (snap.focusedBtn) {
          const btn = cardEl.querySelector('button[data-action="' + snap.focusedBtn + '"]');
          if (btn && !btn.disabled) btn.focus({ preventScroll: true });
        }
      }

      function render() {
        const nowMs = Date.now();
        const targets = state.targets || [];
        if (confirmDeleteId && !targets.some((t) => t.id === confirmDeleteId)) {
          confirmDeleteId = '';
        }
        if (!targets.length) {
          if (!listEl.querySelector('.empty-state')) {
            listEl.innerHTML = '<div class="empty-state">' + (isVisitor ? '当前暂无公开的监控目标。' : '还没有监控目标，在上方添加第一个网址开始巡检。') + '</div>';
          }
          prevOrder = [];
          prevSigs = {};
          return;
        }

        const emptyEl = listEl.querySelector('.empty-state');
        if (emptyEl) emptyEl.remove();

        const opts = { visitor: isVisitor, nowMs, confirmDeleteId };
        const diff = diffCardList(prevOrder, prevSigs, targets, opts);
        const byId = new Map(targets.map((t) => [t.id, t]));
        const domById = new Map();
        for (const el of listEl.querySelectorAll('article[data-target-id]')) {
          domById.set(el.dataset.targetId, el);
        }

        for (const id of diff.toRemove) {
          const el = domById.get(id);
          if (el) el.remove();
          domById.delete(id);
        }

        for (const id of diff.toUpdate) {
          const el = domById.get(id);
          const target = byId.get(id);
          if (!el || !target) continue;
          const snap = captureCardUi(el);
          const nextEl = createCardElement(renderTargetCardHtml(target, opts));
          el.replaceWith(nextEl);
          restoreCardUi(nextEl, snap);
          domById.set(id, nextEl);
        }

        for (const id of diff.toInsert) {
          const target = byId.get(id);
          if (!target) continue;
          const nextEl = createCardElement(renderTargetCardHtml(target, opts));
          listEl.appendChild(nextEl);
          domById.set(id, nextEl);
        }

        if (diff.orderChanged || diff.toInsert.length > 0) {
          for (let i = 0; i < diff.nextOrder.length; i++) {
            const el = domById.get(diff.nextOrder[i]);
            if (el && listEl.children[i] !== el) {
              listEl.insertBefore(el, listEl.children[i] || null);
            }
          }
        }

        prevOrder = diff.nextOrder;
        prevSigs = diff.nextSigs;
      }

      async function refresh() {
        if (refreshing) return;
        refreshing = true;
        try {
          state = await api('/api/state');
          render();
        } catch (err) {
          showNotice(err.message, true);
        } finally {
          refreshing = false;
        }
      }

      ${visitor ? "" : `
      const addForm = document.getElementById('add-target-form');
      addForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(addForm);
        try {
          await api('/api/targets', { method: 'POST', body: { name: fd.get('name'), url: fd.get('url') } });
          addForm.reset();
          showNotice('已添加监控目标');
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });

      const settingForm = document.getElementById('agent-setting-form');
      settingForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(settingForm);
        try {
          await api('/api/settings', { method: 'PUT', body: { agentName: fd.get('agentName') } });
          showNotice('已保存 agent 设置');
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });

      document.getElementById('check-all-btn')?.addEventListener('click', async () => {
        try {
          await api('/api/check', { method: 'POST' });
          showNotice('已完成全部巡检');
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });

      listEl.addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        if (action === 'delete-request') {
          confirmDeleteId = id;
          render();
          return;
        }
        if (action === 'delete-cancel') {
          confirmDeleteId = '';
          render();
          return;
        }
        try {
          if (action === 'check') {
            await api('/api/targets/' + encodeURIComponent(id) + '/check', { method: 'POST' });
            showNotice('已完成单次检查');
          } else if (action === 'delete-confirm') {
            confirmDeleteId = '';
            await api('/api/targets/' + encodeURIComponent(id), { method: 'DELETE' });
            showNotice('已删除监控目标');
          } else if (action === 'investigate') {
            await api('/api/targets/' + encodeURIComponent(id) + '/investigate', { method: 'POST', body: {} });
            showNotice('已发起 agent 排查，结果会自动更新');
          } else if (action === 'stop') {
            await api('/api/targets/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
            showNotice('已停止排查');
          }
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
          await refresh();
        }
      });

      listEl.addEventListener('submit', async (e) => {
        const form = e.target.closest('form[data-action="followup"]');
        if (!form) return;
        e.preventDefault();
        const id = form.dataset.id;
        const input = form.querySelector('input[name="text"]');
        const text = input ? input.value.trim() : '';
        if (!text) return;
        try {
          await api('/api/targets/' + encodeURIComponent(id) + '/followup', { method: 'POST', body: { text } });
          input.value = '';
          showNotice('已发送追问');
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });
      `}

      setInterval(() => {
        if (shouldPoll(document.visibilityState, refreshing)) {
          void refresh();
        }
      }, 4000);

      document.addEventListener('visibilitychange', () => {
        if (shouldPoll(document.visibilityState, refreshing)) {
          void refresh();
        }
      });
    })();
  <\/script>
</body>
</html>
`;
}
// status-panel/src/server.ts
var MAX_BODY_BYTES = 65536;
var STATE_CHANGING_METHODS = /* @__PURE__ */ new Set([
	"POST",
	"PUT",
	"PATCH",
	"DELETE"
]);
function parsePositiveNumber(raw, fallback, min, max) {
	const n = Number(raw);
	if (!Number.isFinite(n) || n < min) return fallback;
	return Math.min(n, max);
}
/**
* 判断请求是否来自 Agentre 分享转发的访客。
* 宿主始终注入 X-Agentre-Visitor 并剥离伪造头，因此只要该请求头存在即视为访客。
*/
function isVisitorRequest(req) {
	return Object.prototype.hasOwnProperty.call(req.headers, "x-agentre-visitor") && req.headers["x-agentre-visitor"] !== void 0;
}
/** 校验写请求的 CSRF 防护：必须带 X-Requested-With，且若带 Origin/Referer 须与 Host 同源。 */
function verifyCsrf(req) {
	const xrw = req.headers["x-requested-with"];
	if (!xrw || String(Array.isArray(xrw) ? xrw[0] : xrw).trim() === "") return "缺少 X-Requested-With 请求头，已拒绝操作";
	const host = String(req.headers.host || "").trim().toLowerCase();
	const origin = req.headers.origin ? String(req.headers.origin).trim() : "";
	const referer = req.headers.referer ? String(req.headers.referer).trim() : "";
	const sourceHeader = origin || referer;
	if (sourceHeader && host) {
		let parsed;
		try {
			parsed = new URL(sourceHeader);
		} catch {
			return "来源地址不合法，已拒绝跨源请求";
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:" || parsed.host.toLowerCase() !== host) return "检测到跨源请求，已拒绝操作";
	}
	return "";
}
function sendJson(res, statusCode, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(statusCode, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff"
	});
	res.end(body);
}
function sendHtml(res, statusCode, html) {
	res.writeHead(statusCode, {
		"content-type": "text/html; charset=utf-8",
		"content-length": Buffer.byteLength(html),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff"
	});
	res.end(html);
}
function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		req.on("data", (chunk) => {
			total += chunk.length;
			if (total > MAX_BODY_BYTES) {
				reject(new RequestError("请求体过大", 413));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8").trim();
			if (!raw) {
				resolve({});
				return;
			}
			try {
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					reject(new RequestError("请求体必须为 JSON 对象", 400));
					return;
				}
				resolve(parsed);
			} catch {
				reject(new RequestError("请求体不是合法的 JSON", 400));
			}
		});
		req.on("error", reject);
	});
}
/** 创建并启动状态面板服务。 */
async function createAppServer(opts = {}) {
	const host = opts.host || "127.0.0.1";
	const port = opts.port ?? Number(process.env.PORT || 3e3);
	const dataDir = opts.dataDir || process.env.AGENTRE_APP_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".data");
	const intervalSeconds = opts.checkIntervalMs ? Math.max(1, Math.round(opts.checkIntervalMs / 1e3)) : parsePositiveNumber(process.env.CHECK_INTERVAL_SECONDS, 60, 5, 3600);
	const timeoutSeconds = opts.timeoutMs ? Math.max(1, Math.round(opts.timeoutMs / 1e3)) : parsePositiveNumber(process.env.TIMEOUT_SECONDS, 10, 1, 60);
	const store = await createStateStore({
		dataDir,
		now: opts.now
	});
	const scheduler = createScheduler({
		store,
		intervalMs: opts.checkIntervalMs ?? intervalSeconds * 1e3,
		timeoutMs: opts.timeoutMs ?? timeoutSeconds * 1e3,
		fetchImpl: opts.fetchImpl,
		now: opts.now
	});
	const agent = createAgentController({
		store,
		runner: opts.agrctlRunner,
		waitingPollMs: opts.waitingPollMs,
		initialBackoffMs: opts.initialBackoffMs,
		maxBackoffMs: opts.maxBackoffMs
	});
	agent.resume();
	if (opts.autoStartTimer !== false) scheduler.start();
	function publicState(visitor) {
		return toPublicState(store.getState(), {
			visitor,
			intervalSeconds,
			timeoutSeconds
		});
	}
	const server = http.createServer(async (req, res) => {
		try {
			const method = (req.method || "GET").toUpperCase();
			const pathname = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`).pathname;
			const visitor = isVisitorRequest(req);
			if (STATE_CHANGING_METHODS.has(method)) {
				if (visitor) {
					sendJson(res, 403, { error: "访客模式下只读，无法执行修改操作" });
					return;
				}
				const csrfErr = verifyCsrf(req);
				if (csrfErr) {
					sendJson(res, 403, { error: csrfErr });
					return;
				}
			}
			if (method === "GET" && pathname === "/healthz") {
				sendJson(res, 200, { ok: true });
				return;
			}
			if (method === "GET" && pathname === "/") {
				const nowMs = opts.now ? opts.now() : Date.now();
				sendHtml(res, 200, renderPageHtml(publicState(visitor), { nowMs }));
				return;
			}
			if (method === "GET" && pathname === "/api/state") {
				sendJson(res, 200, publicState(visitor));
				return;
			}
			if (method === "POST" && pathname === "/api/targets") {
				const body = await readJsonBody(req);
				const created = await store.addTarget({
					name: body.name,
					url: body.url
				});
				sendJson(res, 201, { target: await scheduler.checkOne(created.id) || created });
				return;
			}
			if (method === "POST" && pathname === "/api/check") {
				await scheduler.checkAll();
				sendJson(res, 200, publicState(false));
				return;
			}
			if (method === "PUT" && pathname === "/api/settings") {
				const body = await readJsonBody(req);
				sendJson(res, 200, { settings: await store.updateSettings({ agentName: body.agentName }) });
				return;
			}
			const targetMatch = pathname.match(/^\/api\/targets\/([^/]+)(?:\/(check|investigate|followup|stop))?$/);
			if (targetMatch) {
				const targetId = decodeURIComponent(targetMatch[1]);
				const sub = targetMatch[2] || "";
				if (method === "DELETE" && !sub) {
					agent.cancel(targetId);
					if (!await store.removeTarget(targetId)) {
						sendJson(res, 404, { error: "找不到对应的监控目标" });
						return;
					}
					sendJson(res, 200, { ok: true });
					return;
				}
				if (method === "POST" && sub === "check") {
					const updated = await scheduler.checkOne(targetId);
					if (!updated) {
						sendJson(res, 404, { error: "找不到对应的监控目标" });
						return;
					}
					sendJson(res, 200, { target: updated });
					return;
				}
				if (method === "POST" && sub === "investigate") {
					const body = await readJsonBody(req);
					sendJson(res, 202, { investigation: await agent.investigate(targetId, {
						agentName: body.agentName,
						prompt: body.prompt
					}) });
					return;
				}
				if (method === "POST" && sub === "followup") {
					const body = await readJsonBody(req);
					sendJson(res, 202, { investigation: await agent.followUp(targetId, { text: body.text }) });
					return;
				}
				if (method === "POST" && sub === "stop") {
					sendJson(res, 200, { investigation: await agent.stop(targetId) });
					return;
				}
			}
			sendJson(res, 404, { error: "未找到对应接口" });
		} catch (err) {
			sendJson(res, err instanceof RequestError ? err.statusCode : 400, { error: errorInfo(err).message || "服务内部错误" });
		}
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const addr = server.address();
	return {
		server,
		port: typeof addr === "object" && addr ? addr.port : port,
		store,
		scheduler,
		agent,
		async close() {
			scheduler.stop();
			agent.dispose();
			await store.flush();
			await new Promise((resolve) => server.close(() => resolve()));
		}
	};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const app = await createAppServer();
	const shutdown = async () => {
		await app.close();
		process.exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}
export { createAppServer, isVisitorRequest };
