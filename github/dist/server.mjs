// lib/errors.ts
/** 读取捕获到的错误；不是对象时各项为空。 */
function errorInfo(err) {
	return err !== null && typeof err === "object" ? err : {};
}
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
// github/src/client.ts
var DEFAULT_API_BASE = "https://api.github.com";
var USER_AGENT = "agentre-plugin-github/0.1.0";
var API_VERSION = "2022-11-28";
var MAX_PATCH_CHARS = 4e3;
var MAX_FILE_CHARS = 2e5;
var READ_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true
};
var WRITE_ANNOTATIONS = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: true
};
var DESTRUCTIVE_ANNOTATIONS = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: false,
	openWorldHint: true
};
function okResult(data) {
	return { content: [{
		type: "text",
		text: JSON.stringify(data, null, 2)
	}] };
}
function errResult(text) {
	return {
		isError: true,
		content: [{
			type: "text",
			text
		}]
	};
}
function redact(text, secret) {
	let out = String(text ?? "");
	if (secret) out = out.split(secret).join("***");
	return out;
}
function clampPage(value, fallback = 1) {
	const n = Number(value);
	if (!Number.isFinite(n) || n < 1) return fallback;
	return Math.floor(n);
}
function clampPerPage(value, fallback = 20, max = 100) {
	const n = Number(value);
	if (!Number.isFinite(n) || n < 1) return fallback;
	return Math.min(max, Math.floor(n));
}
function parseNextPage(linkHeader) {
	if (!linkHeader) return null;
	for (const part of linkHeader.split(",")) {
		const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
		if (!match) continue;
		try {
			const u = new URL(match[1]);
			const p = Number(u.searchParams.get("page"));
			return Number.isFinite(p) && p > 0 ? p : null;
		} catch {
			return null;
		}
	}
	return null;
}
function encodePath(filePath) {
	return String(filePath || "").replace(/^\/+/, "").split("/").map((seg) => encodeURIComponent(seg)).join("/");
}
function truncateText(text, maxChars) {
	if (typeof text !== "string" || text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n...（已截断，原文共 ${text.length} 字符）`;
}
function requireRepo(args) {
	const owner = typeof args?.owner === "string" ? args.owner.trim() : "";
	const repo = typeof args?.repo === "string" ? args.repo.trim() : "";
	if (!owner || !repo) throw new Error("缺少必填参数 owner 或 repo，请提供仓库所有者和仓库名称。");
	return {
		owner: encodeURIComponent(owner),
		repo: encodeURIComponent(repo)
	};
}
function requireNumber(value, name) {
	const n = Number(value);
	if (!Number.isInteger(n) || n <= 0) throw new Error(`参数 ${name} 必须是正整数。`);
	return n;
}
function requireString(value, name) {
	const s = typeof value === "string" ? value.trim() : "";
	if (!s) throw new Error(`缺少必填参数 ${name}。`);
	return s;
}
function formatResetTime(resetHeader, retryAfterHeader) {
	if (retryAfterHeader) {
		const sec = Number(retryAfterHeader);
		if (Number.isFinite(sec) && sec > 0) return `约 ${Math.ceil(sec)} 秒后可重试`;
	}
	if (resetHeader) {
		const epochSec = Number(resetHeader);
		if (Number.isFinite(epochSec) && epochSec > 0) {
			const waitSec = Math.max(0, Math.ceil(epochSec - Date.now() / 1e3));
			const iso = (/* @__PURE__ */ new Date(epochSec * 1e3)).toISOString();
			return waitSec > 0 ? `预计约 ${waitSec} 秒后重置（${iso}）` : `重置时间：${iso}`;
		}
	}
	return "请稍后重试";
}
function explainHttpError(status, headers, body, secret) {
	const rawMsg = typeof body?.message === "string" ? redact(body.message, secret) : "";
	const remaining = headers.get("x-ratelimit-remaining");
	const reset = headers.get("x-ratelimit-reset");
	const retryAfter = headers.get("retry-after");
	if (status === 429 || status === 403 && (remaining === "0" || Boolean(retryAfter) || /rate limit/i.test(rawMsg))) return `触发 GitHub API 频率限制（HTTP ${status}），${formatResetTime(reset, retryAfter)}。请降低请求频率或稍后再试。`;
	if (status === 401) return `GitHub 认证失败（HTTP 401）：个人访问令牌无效或已过期。请在 Agentre 插件设置中重新填写有效的 TOKEN。${rawMsg ? `（详情：${rawMsg}）` : ""}`;
	if (status === 403) return `GitHub 权限不足（HTTP 403）：当前令牌缺少访问该资源或执行此操作的权限范围。请检查 TOKEN 的仓库与权限设置。${rawMsg ? `（详情：${rawMsg}）` : ""}`;
	if (status === 404) return `未找到目标资源（HTTP 404）：请确认仓库、路径或编号是否正确，或确认当前令牌有权限访问该私有仓库。${rawMsg ? `（详情：${rawMsg}）` : ""}`;
	if (status === 422) {
		const details = Array.isArray(body?.errors) ? body.errors.map((e) => redact(typeof e === "string" ? e : e?.message || [
			e?.resource,
			e?.field,
			e?.code
		].filter(Boolean).join("."), secret)).filter(Boolean).join("；") : "";
		return `GitHub 参数校验失败（HTTP 422）：${rawMsg || "请求参数不合法"}${details ? `（${details}）` : ""}。请检查参数后重试。`;
	}
	return `GitHub API 请求失败（HTTP ${status}）：${rawMsg || "上游服务返回错误"}。请稍后重试。`;
}
function compactRepo(r) {
	return {
		full_name: r.full_name,
		description: r.description ?? "",
		html_url: r.html_url,
		language: r.language ?? null,
		stargazers_count: r.stargazers_count ?? 0,
		forks_count: r.forks_count ?? 0,
		open_issues_count: r.open_issues_count ?? 0,
		default_branch: r.default_branch ?? null,
		private: Boolean(r.private),
		updated_at: r.updated_at ?? null
	};
}
function compactIssue(i) {
	return {
		number: i.number,
		title: i.title,
		state: i.state,
		user: i.user?.login ?? null,
		labels: Array.isArray(i.labels) ? i.labels.map((l) => typeof l === "string" ? l : l?.name).filter(Boolean) : [],
		assignees: Array.isArray(i.assignees) ? i.assignees.map((a) => a?.login).filter(Boolean) : [],
		comments: i.comments ?? 0,
		created_at: i.created_at ?? null,
		updated_at: i.updated_at ?? null,
		html_url: i.html_url
	};
}
function compactPull(p) {
	return {
		number: p.number,
		title: p.title,
		state: p.state,
		draft: Boolean(p.draft),
		user: p.user?.login ?? null,
		head: p.head?.ref ?? null,
		base: p.base?.ref ?? null,
		created_at: p.created_at ?? null,
		updated_at: p.updated_at ?? null,
		html_url: p.html_url
	};
}
/** 构建 GitHub 插件的全部 MCP 工具定义。 */
function createGitHubTools(options = {}) {
	const token = typeof options.token === "string" ? options.token.trim() : "";
	const apiBase = (typeof options.apiBase === "string" && options.apiBase.trim() ? options.apiBase.trim() : DEFAULT_API_BASE).replace(/\/+$/, "");
	const fetchImpl = options.fetchImpl || globalThis.fetch;
	/** T 是预期的回复形状；空回复时 data 为 null。 */
	async function apiRequest(method, apiPath, { query, body, accept } = {}) {
		if (!token) throw new Error("尚未配置 GitHub 个人访问令牌（TOKEN）。请在 Agentre 插件设置中填写 TOKEN 后重试。");
		const url = new URL(`${apiBase}${apiPath}`);
		if (query) {
			for (const [k, v] of Object.entries(query)) if (v !== void 0 && v !== null && v !== "") url.searchParams.set(k, String(v));
		}
		const headers = {
			Accept: accept || "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"User-Agent": USER_AGENT,
			"X-GitHub-Api-Version": API_VERSION
		};
		const init = {
			method,
			headers
		};
		if (body !== void 0) {
			headers["Content-Type"] = "application/json; charset=utf-8";
			init.body = JSON.stringify(body);
		}
		let res;
		try {
			res = await fetchImpl(url, init);
		} catch (err) {
			const msg = redact(errorInfo(err).message || "网络连接失败", token);
			throw new Error(`无法连接 GitHub API（${apiBase}）：${msg}。请检查网络或 API_BASE 配置。`);
		}
		const text = await res.text();
		let json = null;
		if (text) try {
			json = JSON.parse(text);
		} catch {
			json = { message: text.slice(0, 300) };
		}
		if (!res.ok) throw new Error(explainHttpError(res.status, res.headers, json, token));
		return {
			data: json,
			nextPage: parseNextPage(res.headers.get("link"))
		};
	}
	function wrap(fn) {
		return async (args) => {
			try {
				return okResult(await fn(args || {}));
			} catch (err) {
				return errResult(redact(errorInfo(err).message || "调用 GitHub API 失败，请稍后重试。", token));
			}
		};
	}
	return [
		{
			name: "search_repositories",
			title: "搜索仓库",
			description: "按关键词搜索 GitHub 仓库，返回精简的仓库摘要与分页信息。",
			annotations: READ_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					query: {
						type: "string",
						description: "GitHub 搜索表达式，例如 language:go stars:>100"
					},
					sort: {
						type: "string",
						enum: [
							"stars",
							"forks",
							"help-wanted-issues",
							"updated"
						]
					},
					order: {
						type: "string",
						enum: ["desc", "asc"]
					},
					page: {
						type: "integer",
						minimum: 1
					},
					per_page: {
						type: "integer",
						minimum: 1,
						maximum: 100
					}
				},
				required: ["query"]
			},
			handler: wrap(async (args) => {
				const q = requireString(args.query, "query");
				const page = clampPage(args.page);
				const perPage = clampPerPage(args.per_page);
				const { data, nextPage } = await apiRequest("GET", "/search/repositories", { query: {
					q,
					sort: args.sort,
					order: args.order,
					page,
					per_page: perPage
				} });
				return {
					total_count: data?.total_count ?? 0,
					page,
					per_page: perPage,
					has_next: nextPage !== null,
					next_page: nextPage,
					items: Array.isArray(data?.items) ? data.items.map(compactRepo) : []
				};
			})
		},
		{
			name: "get_file",
			title: "读取文件或目录",
			description: "读取仓库中指定路径的文件内容（自动解码 UTF-8）或目录条目列表。",
			annotations: READ_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: {
						type: "string",
						description: "仓库所有者"
					},
					repo: {
						type: "string",
						description: "仓库名称"
					},
					path: {
						type: "string",
						description: "文件或目录相对路径，根目录可传空字符串"
					},
					ref: {
						type: "string",
						description: "分支、标签或提交 SHA（可选）"
					}
				},
				required: [
					"owner",
					"repo",
					"path"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const rawPath = typeof args.path === "string" ? args.path.trim() : "";
				const { data } = await apiRequest("GET", `/repos/${owner}/${repo}/contents${rawPath ? `/${encodePath(rawPath)}` : ""}`, { query: { ref: args.ref } });
				if (Array.isArray(data)) return {
					type: "dir",
					path: rawPath || "/",
					entries: data.map((item) => ({
						name: item.name,
						path: item.path,
						type: item.type,
						size: item.size ?? 0,
						sha: item.sha
					}))
				};
				let content = "";
				if (data?.encoding === "base64" && typeof data.content === "string") content = Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8");
				else if (typeof data?.content === "string") content = data.content;
				return {
					type: data?.type || "file",
					name: data?.name,
					path: data?.path,
					sha: data?.sha,
					size: data?.size ?? 0,
					html_url: data?.html_url ?? null,
					content: truncateText(content, MAX_FILE_CHARS)
				};
			})
		},
		{
			name: "search_code",
			title: "搜索代码",
			description: "在 GitHub 中搜索代码片段，返回命中文件路径、仓库与分页信息。",
			annotations: READ_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					query: {
						type: "string",
						description: "代码搜索表达式，例如 repo:owner/name foo"
					},
					page: {
						type: "integer",
						minimum: 1
					},
					per_page: {
						type: "integer",
						minimum: 1,
						maximum: 100
					}
				},
				required: ["query"]
			},
			handler: wrap(async (args) => {
				const q = requireString(args.query, "query");
				const page = clampPage(args.page);
				const perPage = clampPerPage(args.per_page);
				const { data, nextPage } = await apiRequest("GET", "/search/code", {
					accept: "application/vnd.github.text-match+json",
					query: {
						q,
						page,
						per_page: perPage
					}
				});
				return {
					total_count: data?.total_count ?? 0,
					page,
					per_page: perPage,
					has_next: nextPage !== null,
					next_page: nextPage,
					items: Array.isArray(data?.items) ? data.items.map((item) => ({
						name: item.name,
						path: item.path,
						repository: item.repository?.full_name ?? null,
						sha: item.sha ?? null,
						html_url: item.html_url,
						...Array.isArray(item.text_matches) ? { fragments: item.text_matches.map((m) => m.fragment).filter(Boolean) } : {}
					})) : []
				};
			})
		},
		{
			name: "list_issues",
			title: "列出 Issue",
			description: "列出仓库的 Issue（自动排除 Pull Request），支持状态、标签与分页筛选。",
			annotations: READ_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					state: {
						type: "string",
						enum: [
							"open",
							"closed",
							"all"
						]
					},
					labels: {
						type: "string",
						description: "逗号分隔的标签名"
					},
					assignee: { type: "string" },
					sort: {
						type: "string",
						enum: [
							"created",
							"updated",
							"comments"
						]
					},
					direction: {
						type: "string",
						enum: ["desc", "asc"]
					},
					page: {
						type: "integer",
						minimum: 1
					},
					per_page: {
						type: "integer",
						minimum: 1,
						maximum: 100
					}
				},
				required: ["owner", "repo"]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const page = clampPage(args.page);
				const perPage = clampPerPage(args.per_page);
				const { data, nextPage } = await apiRequest("GET", `/repos/${owner}/${repo}/issues`, { query: {
					state: args.state || "open",
					labels: args.labels,
					assignee: args.assignee,
					sort: args.sort,
					direction: args.direction,
					page,
					per_page: perPage
				} });
				const issues = Array.isArray(data) ? data.filter((item) => !item.pull_request) : [];
				return {
					page,
					per_page: perPage,
					has_next: nextPage !== null,
					next_page: nextPage,
					items: issues.map(compactIssue)
				};
			})
		},
		{
			name: "get_issue",
			title: "查看 Issue 详情",
			description: "获取单个 Issue 的正文、标签、指派人及评论列表。",
			annotations: READ_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					issue_number: {
						type: "integer",
						minimum: 1
					},
					comments_page: {
						type: "integer",
						minimum: 1
					},
					comments_per_page: {
						type: "integer",
						minimum: 1,
						maximum: 100
					}
				},
				required: [
					"owner",
					"repo",
					"issue_number"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const issueNumber = requireNumber(args.issue_number, "issue_number");
				const commentsPage = clampPage(args.comments_page);
				const commentsPerPage = clampPerPage(args.comments_per_page, 30);
				const [issueRes, commentsRes] = await Promise.all([apiRequest("GET", `/repos/${owner}/${repo}/issues/${issueNumber}`), apiRequest("GET", `/repos/${owner}/${repo}/issues/${issueNumber}/comments`, { query: {
					page: commentsPage,
					per_page: commentsPerPage
				} })]);
				const i = issueRes.data;
				return {
					...compactIssue(i),
					body: i.body ?? "",
					milestone: i.milestone?.title ?? null,
					comments_has_next: commentsRes.nextPage !== null,
					comments: Array.isArray(commentsRes.data) ? commentsRes.data.map((c) => ({
						id: c.id,
						user: c.user?.login ?? null,
						body: c.body ?? "",
						created_at: c.created_at ?? null,
						updated_at: c.updated_at ?? null
					})) : []
				};
			})
		},
		{
			name: "list_pull_requests",
			title: "列出 Pull Request",
			description: "列出仓库的 Pull Request，支持状态、分支与分页筛选。",
			annotations: READ_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					state: {
						type: "string",
						enum: [
							"open",
							"closed",
							"all"
						]
					},
					head: { type: "string" },
					base: { type: "string" },
					sort: {
						type: "string",
						enum: [
							"created",
							"updated",
							"popularity",
							"long-running"
						]
					},
					direction: {
						type: "string",
						enum: ["desc", "asc"]
					},
					page: {
						type: "integer",
						minimum: 1
					},
					per_page: {
						type: "integer",
						minimum: 1,
						maximum: 100
					}
				},
				required: ["owner", "repo"]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const page = clampPage(args.page);
				const perPage = clampPerPage(args.per_page);
				const { data, nextPage } = await apiRequest("GET", `/repos/${owner}/${repo}/pulls`, { query: {
					state: args.state || "open",
					head: args.head,
					base: args.base,
					sort: args.sort,
					direction: args.direction,
					page,
					per_page: perPage
				} });
				return {
					page,
					per_page: perPage,
					has_next: nextPage !== null,
					next_page: nextPage,
					items: Array.isArray(data) ? data.map(compactPull) : []
				};
			})
		},
		{
			name: "get_pull_request",
			title: "查看 Pull Request 详情",
			description: "获取单个 Pull Request 的详情、改动文件列表与检查状态（Checks）。",
			annotations: READ_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					pull_number: {
						type: "integer",
						minimum: 1
					},
					files_page: {
						type: "integer",
						minimum: 1
					},
					files_per_page: {
						type: "integer",
						minimum: 1,
						maximum: 100
					}
				},
				required: [
					"owner",
					"repo",
					"pull_number"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const pullNumber = requireNumber(args.pull_number, "pull_number");
				const filesPage = clampPage(args.files_page);
				const filesPerPage = clampPerPage(args.files_per_page, 30);
				const [prRes, filesRes] = await Promise.all([apiRequest("GET", `/repos/${owner}/${repo}/pulls/${pullNumber}`), apiRequest("GET", `/repos/${owner}/${repo}/pulls/${pullNumber}/files`, { query: {
					page: filesPage,
					per_page: filesPerPage
				} })]);
				const p = prRes.data;
				let checks = [];
				let checksNote;
				if (p?.head?.sha) try {
					const checksRes = await apiRequest("GET", `/repos/${owner}/${repo}/commits/${encodeURIComponent(p.head.sha)}/check-runs`, { query: { per_page: 50 } });
					checks = Array.isArray(checksRes.data?.check_runs) ? checksRes.data.check_runs.map((c) => ({
						name: c.name,
						status: c.status,
						conclusion: c.conclusion ?? null,
						details_url: c.html_url ?? c.details_url ?? null
					})) : [];
				} catch (err) {
					checksNote = redact(errorInfo(err).message || "无法获取检查状态", token);
				}
				return {
					...compactPull(p),
					head_sha: p.head?.sha ?? null,
					merged: Boolean(p.merged),
					mergeable_state: p.mergeable_state ?? null,
					body: p.body ?? "",
					additions: p.additions ?? 0,
					deletions: p.deletions ?? 0,
					changed_files: p.changed_files ?? 0,
					commits: p.commits ?? 0,
					files_has_next: filesRes.nextPage !== null,
					files: Array.isArray(filesRes.data) ? filesRes.data.map((f) => ({
						filename: f.filename,
						status: f.status,
						additions: f.additions ?? 0,
						deletions: f.deletions ?? 0,
						changes: f.changes ?? 0,
						...f.patch ? { patch: truncateText(f.patch, MAX_PATCH_CHARS) } : {}
					})) : [],
					checks,
					...checksNote ? { checks_note: checksNote } : {}
				};
			})
		},
		{
			name: "list_notifications",
			title: "列出通知",
			description: "获取当前 GitHub 账号的通知列表（需令牌具备 notifications 权限）。",
			annotations: READ_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					all: {
						type: "boolean",
						description: "是否包含已读通知"
					},
					participating: {
						type: "boolean",
						description: "是否仅显示直接参与的通知"
					},
					since: {
						type: "string",
						description: "ISO 8601 起始时间"
					},
					page: {
						type: "integer",
						minimum: 1
					},
					per_page: {
						type: "integer",
						minimum: 1,
						maximum: 50
					}
				}
			},
			handler: wrap(async (args) => {
				const page = clampPage(args.page);
				const perPage = clampPerPage(args.per_page, 20, 50);
				const { data, nextPage } = await apiRequest("GET", "/notifications", { query: {
					all: args.all ? "true" : void 0,
					participating: args.participating ? "true" : void 0,
					since: args.since,
					page,
					per_page: perPage
				} });
				return {
					page,
					per_page: perPage,
					has_next: nextPage !== null,
					next_page: nextPage,
					items: Array.isArray(data) ? data.map((n) => ({
						id: n.id,
						unread: Boolean(n.unread),
						reason: n.reason,
						updated_at: n.updated_at ?? null,
						repository: n.repository?.full_name ?? null,
						subject: {
							title: n.subject?.title ?? "",
							type: n.subject?.type ?? null,
							url: n.subject?.url ?? null
						}
					})) : []
				};
			})
		},
		{
			name: "create_issue",
			title: "创建 Issue",
			description: "在指定仓库中创建一个新的 Issue。",
			annotations: WRITE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					title: { type: "string" },
					body: { type: "string" },
					labels: {
						type: "array",
						items: { type: "string" }
					},
					assignees: {
						type: "array",
						items: { type: "string" }
					}
				},
				required: [
					"owner",
					"repo",
					"title"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const payload = { title: requireString(args.title, "title") };
				if (args.body !== void 0) payload.body = String(args.body);
				if (Array.isArray(args.labels)) payload.labels = args.labels;
				if (Array.isArray(args.assignees)) payload.assignees = args.assignees;
				const { data } = await apiRequest("POST", `/repos/${owner}/${repo}/issues`, { body: payload });
				return compactIssue(data);
			})
		},
		{
			name: "comment_issue",
			title: "评论 Issue 或 PR",
			description: "向指定的 Issue 或 Pull Request 添加一条评论。",
			annotations: WRITE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					issue_number: {
						type: "integer",
						minimum: 1
					},
					body: { type: "string" }
				},
				required: [
					"owner",
					"repo",
					"issue_number",
					"body"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const issueNumber = requireNumber(args.issue_number, "issue_number");
				const body = requireString(args.body, "body");
				const { data } = await apiRequest("POST", `/repos/${owner}/${repo}/issues/${issueNumber}/comments`, { body: { body } });
				return {
					id: data.id,
					body: data.body,
					html_url: data.html_url,
					created_at: data.created_at ?? null
				};
			})
		},
		{
			name: "update_issue",
			title: "更新 Issue",
			description: "修改 Issue 的标题、正文、状态（open/closed）、标签或指派人。",
			annotations: DESTRUCTIVE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					issue_number: {
						type: "integer",
						minimum: 1
					},
					title: { type: "string" },
					body: { type: "string" },
					state: {
						type: "string",
						enum: ["open", "closed"]
					},
					state_reason: {
						type: "string",
						enum: [
							"completed",
							"not_planned",
							"reopened"
						]
					},
					labels: {
						type: "array",
						items: { type: "string" }
					},
					assignees: {
						type: "array",
						items: { type: "string" }
					}
				},
				required: [
					"owner",
					"repo",
					"issue_number"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const issueNumber = requireNumber(args.issue_number, "issue_number");
				const payload = {};
				if (args.title !== void 0) payload.title = String(args.title);
				if (args.body !== void 0) payload.body = String(args.body);
				if (args.state !== void 0) payload.state = args.state;
				if (args.state_reason !== void 0) payload.state_reason = args.state_reason;
				if (Array.isArray(args.labels)) payload.labels = args.labels;
				if (Array.isArray(args.assignees)) payload.assignees = args.assignees;
				if (Object.keys(payload).length === 0) throw new Error("请至少提供一个需要更新的字段（title、body、state、labels 或 assignees）。");
				const { data } = await apiRequest("PATCH", `/repos/${owner}/${repo}/issues/${issueNumber}`, { body: payload });
				return compactIssue(data);
			})
		},
		{
			name: "create_pull_request",
			title: "创建 Pull Request",
			description: "在指定仓库创建一个新的 Pull Request。",
			annotations: WRITE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					title: { type: "string" },
					head: {
						type: "string",
						description: "源分支名称（跨仓库可为 user:branch）"
					},
					base: {
						type: "string",
						description: "目标分支名称"
					},
					body: { type: "string" },
					draft: { type: "boolean" }
				},
				required: [
					"owner",
					"repo",
					"title",
					"head",
					"base"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const payload = {
					title: requireString(args.title, "title"),
					head: requireString(args.head, "head"),
					base: requireString(args.base, "base")
				};
				if (args.body !== void 0) payload.body = String(args.body);
				if (args.draft !== void 0) payload.draft = Boolean(args.draft);
				const { data } = await apiRequest("POST", `/repos/${owner}/${repo}/pulls`, { body: payload });
				return compactPull(data);
			})
		},
		{
			name: "review_pull_request",
			title: "评审 Pull Request",
			description: "对 Pull Request 提交评审结论（APPROVE、REQUEST_CHANGES 或 COMMENT）。",
			annotations: WRITE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					pull_number: {
						type: "integer",
						minimum: 1
					},
					event: {
						type: "string",
						enum: [
							"APPROVE",
							"REQUEST_CHANGES",
							"COMMENT"
						]
					},
					body: { type: "string" },
					commit_id: { type: "string" }
				},
				required: [
					"owner",
					"repo",
					"pull_number",
					"event"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const pullNumber = requireNumber(args.pull_number, "pull_number");
				const event = requireString(args.event, "event");
				if (![
					"APPROVE",
					"REQUEST_CHANGES",
					"COMMENT"
				].includes(event)) throw new Error("参数 event 必须为 APPROVE、REQUEST_CHANGES 或 COMMENT。");
				const payload = { event };
				if (args.body !== void 0) payload.body = String(args.body);
				if (args.commit_id) payload.commit_id = String(args.commit_id);
				const { data } = await apiRequest("POST", `/repos/${owner}/${repo}/pulls/${pullNumber}/reviews`, { body: payload });
				return {
					id: data.id,
					state: data.state,
					body: data.body ?? "",
					html_url: data.html_url ?? null
				};
			})
		},
		{
			name: "merge_pull_request",
			title: "合并 Pull Request",
			description: "将指定的 Pull Request 合并到目标分支。",
			annotations: DESTRUCTIVE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					owner: { type: "string" },
					repo: { type: "string" },
					pull_number: {
						type: "integer",
						minimum: 1
					},
					merge_method: {
						type: "string",
						enum: [
							"merge",
							"squash",
							"rebase"
						]
					},
					commit_title: { type: "string" },
					commit_message: { type: "string" },
					sha: {
						type: "string",
						description: "可选：校验 PR head 提交 SHA 防止并发误合并"
					}
				},
				required: [
					"owner",
					"repo",
					"pull_number"
				]
			},
			handler: wrap(async (args) => {
				const { owner, repo } = requireRepo(args);
				const pullNumber = requireNumber(args.pull_number, "pull_number");
				const payload = {};
				if (args.merge_method) payload.merge_method = args.merge_method;
				if (args.commit_title !== void 0) payload.commit_title = String(args.commit_title);
				if (args.commit_message !== void 0) payload.commit_message = String(args.commit_message);
				if (args.sha) payload.sha = String(args.sha);
				const { data } = await apiRequest("PUT", `/repos/${owner}/${repo}/pulls/${pullNumber}/merge`, { body: payload });
				return {
					merged: Boolean(data.merged),
					sha: data.sha ?? null,
					message: data.message ?? ""
				};
			})
		}
	];
}
// github/src/server.ts
serve({
	name: "github",
	version: "0.1.1",
	instructions: "通过 GitHub REST API 查询与管理仓库、代码、Issue、Pull Request 和通知。",
	tools: createGitHubTools({
		token: process.env.TOKEN || "",
		apiBase: process.env.API_BASE || "https://api.github.com"
	})
});
export {};
