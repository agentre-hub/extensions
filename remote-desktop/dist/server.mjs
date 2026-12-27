import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { Duplex } from "node:stream";
// remote-desktop/src/server/vnc.ts
var SECURITY_NONE = 1;
var SECURITY_VNC = 2;
var RESULT_FAILED = 1;
var KEEP_ALIVE_MS = 3e4;
var SECURITY_NAMES = {
	5: "RA2",
	6: "RA2ne",
	16: "Tight",
	17: "UltraVNC",
	18: "TLS",
	19: "VeNCrypt",
	20: "SASL",
	21: "MD5",
	22: "xvp",
	30: "Apple Remote Desktop",
	33: "Apple",
	35: "Apple",
	36: "Apple",
	113: "MS-Logon II",
	129: "RA2-256",
	130: "RA2ne-256"
};
/** methods 只在验证方式不支持时有。 */
var DesktopError = class extends Error {
	code;
	methods;
	constructor(code, { methods, cause } = {}) {
		super(code, { cause });
		this.code = code;
		this.methods = methods;
	}
};
/** 从流里取恰好 n 个字节，多到的留在流里；流提前结束时抛 disconnected。 */
function readBytes(stream, n) {
	return new Promise((resolve, reject) => {
		const settle = (done) => {
			stream.off("readable", pull);
			stream.off("end", ended);
			stream.off("close", ended);
			stream.off("error", failed);
			done();
		};
		const pull = () => {
			const bytes = stream.read(n);
			if (bytes?.length === n) settle(() => resolve(bytes));
			else if (bytes) ended();
		};
		const ended = () => settle(() => reject(new DesktopError("disconnected")));
		const failed = (err) => settle(() => reject(err instanceof DesktopError ? err : new DesktopError("disconnected", { cause: err })));
		if (stream.destroyed || stream.readableEnded) {
			ended();
			return;
		}
		stream.on("readable", pull);
		stream.on("end", ended);
		stream.on("close", ended);
		stream.on("error", failed);
		pull();
	});
}
/**
* VNC 的 DES：密钥每个字节的位序与标准相反。单 DES 在 OpenSSL 3 之后默认不可用，
* 三把相同密钥的 3DES 与它等价。
*/
function vncDes(key, data) {
	const k = Buffer.alloc(8);
	for (let i = 0; i < 8; i++) for (let bit = 0; bit < 8; bit++) if (key[i] & 1 << bit) k[i] |= 128 >> bit;
	const cipher = crypto.createCipheriv("des-ede3-ecb", Buffer.concat([
		k,
		k,
		k
	]), null).setAutoPadding(false);
	return Buffer.concat([cipher.update(data), cipher.final()]);
}
function answerChallenge(password, challenge) {
	const key = Buffer.alloc(8);
	Buffer.from(password, "utf8").copy(key);
	return vncDes(key, challenge);
}
function negotiateMinor(greeting) {
	const m = /^RFB (\d{3})\.(\d{3})\n$/.exec(greeting);
	if (!m) return 0;
	const major = Number(m[1]);
	const minor = Number(m[2]);
	if (major > 3 || major === 3 && minor >= 8) return 8;
	if (major < 3 || minor < 3) return 0;
	return minor === 7 ? 7 : 3;
}
function pickSecurity(offered, password) {
	if (offered.includes(SECURITY_NONE)) return SECURITY_NONE;
	if (!offered.includes(SECURITY_VNC)) throw new DesktopError("unsupported_security", { methods: [...new Set(offered.map((t) => SECURITY_NAMES[t] ?? String(t)))] });
	if (!password) throw new DesktopError("password_required");
	return SECURITY_VNC;
}
async function authenticate(socket, password) {
	const minor = negotiateMinor((await readBytes(socket, 12)).toString("latin1"));
	if (minor === 0) throw new DesktopError("protocol_error");
	socket.write(`RFB 003.00${minor}\n`);
	let offered;
	if (minor === 3) offered = [(await readBytes(socket, 4)).readUInt32BE(0)];
	else {
		const [count] = await readBytes(socket, 1);
		offered = count === 0 ? [0] : [...await readBytes(socket, count)];
	}
	if (offered[0] === 0) throw new DesktopError("rejected");
	const security = pickSecurity(offered, password);
	if (minor > 3) socket.write(Buffer.from([security]));
	if (security === SECURITY_VNC) socket.write(answerChallenge(password, await readBytes(socket, 16)));
	if (security === SECURITY_VNC || minor === 8) {
		const result = (await readBytes(socket, 4)).readUInt32BE(0);
		if (result !== 0) throw new DesktopError(security === SECURITY_VNC && result === RESULT_FAILED ? "auth_failed" : "rejected");
	}
}
/** 连接并完成验证，返回停在 ClientInit 之前的 socket；失败抛 DesktopError，socket 已销毁。 */
async function connectVnc({ host, port, password }, { timeoutMs, signal }) {
	const socket = net.connect({
		host,
		port,
		noDelay: true,
		keepAlive: true,
		keepAliveInitialDelay: KEEP_ALIVE_MS
	});
	socket.on("error", () => {});
	const abort = () => socket.destroy(new DesktopError("disconnected"));
	const timer = setTimeout(() => {
		socket.destroy(new DesktopError(socket.connecting ? "unreachable" : "protocol_error"));
	}, timeoutMs);
	signal.addEventListener("abort", abort, { once: true });
	try {
		if (signal.aborted) abort();
		await once(socket, "connect").catch((err) => {
			throw err instanceof DesktopError ? err : new DesktopError("unreachable", { cause: err });
		});
		await authenticate(socket, password);
		return socket;
	} catch (err) {
		socket.destroy();
		throw err;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
	}
}
// remote-desktop/src/server/websocket.ts
var WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
var OP_CONTINUATION = 0;
var OP_TEXT = 1;
var OP_BINARY = 2;
var OP_CLOSE = 8;
var OP_PING = 9;
var OP_PONG = 10;
var MAX_CONTROL_BYTES = 125;
var MAX_HEADER_BYTES = 14;
var PROTOCOL_ERROR$1 = 1002;
var UNSUPPORTED_DATA = 1003;
/** 请求是不是一次完整的 WebSocket 升级。 */
function isWebSocketRequest(req) {
	return req.method === "GET" && req.headers.upgrade?.toLowerCase() === "websocket" && req.headers["sec-websocket-version"] === "13" && /^[A-Za-z0-9+/]{22}==$/.test(req.headers["sec-websocket-key"] ?? "");
}
/** 回 101，并把连接交给一个 WebSocketStream。 */
function acceptWebSocket(req, socket, head) {
	const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + WS_GUID).digest("base64");
	socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	return new WebSocketStream(socket, head);
}
/**
* 有数据等着发，却连续 ms 毫秒（最多两倍）一点都没发出去时调用 fn。
* 不用 socket.setTimeout：它在空闲时触发过一次后，后面的写入不保证重新计时。
*/
function watchStall(socket, ms, fn) {
	let before = -1;
	const timer = setInterval(() => {
		const sent = socket.writableLength > 0 ? socket.bytesWritten - socket.writableLength : -1;
		if (sent !== -1 && sent === before) fn();
		before = sent;
	}, ms);
	socket.once("close", () => clearInterval(timer));
}
function frameHeader(opcode, length) {
	if (length < 126) return Buffer.from([128 | opcode, length]);
	if (length < 65536) return Buffer.from([
		128 | opcode,
		126,
		length >> 8,
		length & 255
	]);
	const header = Buffer.alloc(10);
	header[0] = 128 | opcode;
	header[1] = 127;
	header.writeBigUInt64BE(BigInt(length), 2);
	return header;
}
/**
* 可读端是对方消息里的字节，可写端每次写入成为一帧。可读端结束表示对方不会再发，可写端结束表示
* 我们已发出关闭帧；两者都到了就断开。
*
* 'leave' 在得知对方要走的当时触发，不等积压的数据被读完。
*/
var WebSocketStream = class extends Duplex {
	#socket;
	#header = Buffer.alloc(MAX_HEADER_BYTES);
	#headerBytes = 0;
	#headerNeeded = 2;
	#frame = null;
	#inMessage = false;
	#left = false;
	#closeFrame = Buffer.alloc(0);
	#latePong = null;
	constructor(socket, head) {
		super();
		this.#socket = socket;
		socket.setNoDelay(true);
		this.on("error", () => {});
		socket.on("error", () => {});
		socket.on("data", (chunk) => this.#receive(chunk));
		socket.on("drain", () => this.#pong(this.#latePong));
		socket.on("end", () => this.#leave());
		socket.on("close", () => {
			this.#leave();
			this.destroy();
		});
		if (head.length > 0) this.#receive(head);
	}
	/** 应用里还没交给系统的字节数。 */
	get bufferedBytes() {
		return this.readableLength + this.writableLength + this.#socket.readableLength + this.#socket.writableLength;
	}
	/** 见 watchStall。 */
	onStall(ms, fn) {
		watchStall(this.#socket, ms, fn);
	}
	/** 发完已写入的数据后关闭；reason 不超过 123 字节。 */
	close(code, reason = "") {
		if (this.writableEnded) return;
		const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
		payload.writeUInt16BE(code);
		payload.write(reason, 2);
		this.#closeFrame = payload;
		this.end();
	}
	_read() {
		this.#socket.resume();
	}
	_write(chunk, _encoding, done) {
		this.#send(OP_BINARY, chunk, done);
	}
	_final(done) {
		this.#send(OP_CLOSE, this.#closeFrame, done);
	}
	_destroy(err, done) {
		if (this.writableFinished) this.#socket.end(() => this.#socket.destroy());
		else this.#socket.destroy();
		done(err);
	}
	#send(opcode, payload, done) {
		this.#socket.cork();
		this.#socket.write(frameHeader(opcode, payload.length));
		this.#socket.write(payload, done);
		this.#socket.uncork();
	}
	#pong(payload) {
		if (!payload || this.writableEnded) return;
		if (this.#socket.writableNeedDrain) {
			this.#latePong = payload;
			return;
		}
		this.#latePong = null;
		this.#send(OP_PONG, payload);
	}
	#leave() {
		if (this.#left) return;
		this.#left = true;
		this.push(null);
		this.emit("leave");
	}
	#reject(code) {
		this.close(code);
		this.#leave();
	}
	#receive(chunk) {
		let hungry = true;
		let at = 0;
		while (at < chunk.length && !this.#left) {
			if (!this.#frame) {
				this.#header[this.#headerBytes++] = chunk[at++];
				this.#parseHeader();
				continue;
			}
			const frame = this.#frame;
			const piece = chunk.subarray(at, at + frame.left);
			at += piece.length;
			for (let i = 0; i < piece.length; i++) piece[i] ^= frame.mask[frame.at + i & 3];
			frame.at += piece.length;
			frame.left -= piece.length;
			if (frame.control) frame.control.push(piece);
			else hungry = this.push(piece);
			this.#finishFrame(frame);
		}
		if (!hungry) this.#socket.pause();
	}
	#parseHeader() {
		const h = this.#header;
		if (this.#headerBytes === 2) {
			const code = this.#checkHeader(h[0], h[1]);
			if (code) {
				this.#reject(code);
				return;
			}
			const size = h[1] & 127;
			this.#headerNeeded = 6 + (size === 126 ? 2 : size === 127 ? 8 : 0);
		}
		if (this.#headerBytes < this.#headerNeeded || this.#headerNeeded === 2) return;
		const size = h[1] & 127;
		const left = size === 126 ? h.readUInt16BE(2) : size === 127 ? Number(h.readBigUInt64BE(2)) : size;
		if (!Number.isSafeInteger(left)) {
			this.#reject(PROTOCOL_ERROR$1);
			return;
		}
		const opcode = h[0] & 15;
		const mask = Buffer.from(h.subarray(this.#headerNeeded - 4, this.#headerNeeded));
		if (opcode < OP_CLOSE) this.#inMessage = (h[0] & 128) === 0;
		const frame = {
			opcode,
			left,
			mask,
			at: 0,
			control: opcode >= OP_CLOSE ? [] : null
		};
		this.#frame = frame;
		this.#headerBytes = 0;
		this.#headerNeeded = 2;
		this.#finishFrame(frame);
	}
	/** 返回要用来关闭连接的代码；帧头没问题时返回 0。 */
	#checkHeader(first, second) {
		const fin = (first & 128) !== 0;
		const opcode = first & 15;
		if ((first & 112) !== 0 || (second & 128) === 0) return PROTOCOL_ERROR$1;
		switch (opcode) {
			case OP_TEXT: return UNSUPPORTED_DATA;
			case OP_BINARY: return this.#inMessage ? PROTOCOL_ERROR$1 : 0;
			case OP_CONTINUATION: return this.#inMessage ? 0 : PROTOCOL_ERROR$1;
			case OP_CLOSE:
			case OP_PING:
			case OP_PONG: return fin && (second & 127) <= MAX_CONTROL_BYTES ? 0 : PROTOCOL_ERROR$1;
			default: return PROTOCOL_ERROR$1;
		}
	}
	#finishFrame({ opcode, left, control }) {
		if (left > 0) return;
		this.#frame = null;
		if (opcode === OP_PING) this.#pong(Buffer.concat(control ?? []));
		if (opcode === OP_CLOSE) {
			if (!this.writableEnded) this.#closeFrame = Buffer.concat(control ?? []).subarray(0, 2);
			this.#leave();
		}
	}
};
// remote-desktop/src/server/session.ts
var GOING_AWAY = 1001;
var PROTOCOL_ERROR = 1002;
var MAX_REASON_BYTES = 123;
var CLOSE_CODES = {
	unreachable: 4001,
	auth_failed: 4002,
	unsupported_security: 4003,
	disconnected: 4004,
	password_required: 4005,
	protocol_error: 4006,
	rejected: 4007,
	busy: 4008
};
/** 把失败告诉页面；验证方式名称太多时留下放得进关闭帧的那些。 */
function closeWithError(ws, code, methods) {
	const left = methods && [...methods];
	let text = JSON.stringify({
		error: code,
		methods: left
	});
	while (left?.length && Buffer.byteLength(text) > MAX_REASON_BYTES) {
		left.pop();
		text = JSON.stringify({
			error: code,
			methods: left
		});
	}
	ws.close(CLOSE_CODES[code], text);
}
async function greetPage(ws) {
	const version = Buffer.from("RFB 003.008\n");
	ws.write(version);
	if (!(await readBytes(ws, version.length)).equals(version)) return false;
	ws.write(Buffer.from([1, 1]));
	if ((await readBytes(ws, 1))[0] !== 1) return false;
	ws.write(Buffer.alloc(4));
	return true;
}
/** 接管一条 WebSocket，直到它关闭。 */
function startSession(ws, target, { connectMs, stallMs, closeMs, onError }) {
	const left = new AbortController();
	let vnc = null;
	let closing = false;
	const finish = (close) => {
		if (closing) return;
		closing = true;
		const timer = setTimeout(() => {
			ws.destroy();
			vnc?.destroy();
		}, closeMs);
		ws.once("close", () => clearTimeout(timer));
		close();
		ws.unpipe();
		ws.resume();
		const socket = vnc;
		if (socket) {
			socket.unpipe();
			socket.resume();
			socket.end(() => socket.destroy());
		}
	};
	const fail = (err) => {
		if (closing) return;
		onError(err);
		finish(() => closeWithError(ws, err.code, err.methods));
	};
	ws.once("leave", () => left.abort());
	ws.once("close", () => {
		finish(() => {});
	});
	const run = async () => {
		const socket = await connectVnc(target, {
			timeoutMs: connectMs,
			signal: left.signal
		});
		vnc = socket;
		const patience = setTimeout(() => ws.destroy(), connectMs);
		try {
			if (!await greetPage(ws)) {
				finish(() => ws.close(PROTOCOL_ERROR));
				return;
			}
		} finally {
			clearTimeout(patience);
		}
		const lost = () => fail(new DesktopError("disconnected"));
		if (socket.destroyed) {
			lost();
			return;
		}
		socket.once("end", lost);
		socket.once("close", lost);
		watchStall(socket, stallMs, lost);
		ws.onStall(stallMs, () => ws.destroy());
		ws.once("end", () => finish(() => ws.end()));
		socket.pipe(ws, { end: false });
		ws.pipe(socket, { end: false });
	};
	run().catch((err) => {
		if (left.signal.aborted) finish(() => ws.end());
		else fail(err);
	});
	return {
		stop: () => finish(() => ws.close(GOING_AWAY)),
		bufferedBytes: () => ws.bufferedBytes + (vnc ? vnc.readableLength + vnc.writableLength : 0)
	};
}
// remote-desktop/src/server/app.ts
var LISTEN_ADDRESS = "127.0.0.1";
var DEFAULT_VNC_PORT = "5900";
var FORBIDDEN_TEXT = "请从 Agentre 里打开远程桌面。\nOpen Remote Desktop from Agentre.\n";
var CONTENT_TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png"
};
var CSP = "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
var DEFAULT_LIMITS = {
	maxSessions: 16,
	connectMs: 1e4,
	stallMs: 6e4,
	closeMs: 3e3
};
var ERROR_TEXT = {
	unreachable: "连不上",
	auth_failed: "密码不对",
	unsupported_security: "不支持这种验证方式",
	disconnected: "对方断开了连接",
	password_required: "需要密码，但设置里没有填",
	protocol_error: "对方没有按 VNC 协议回应",
	rejected: "对方拒绝了连接"
};
/** 设置有问题，message 可以直接给用户看。 */
var SettingsError = class extends Error {};
function readPort(raw, name, min) {
	const port = Number(raw);
	if (!/^\d+$/.test(raw) || port < min || port > 65535) throw new SettingsError(`${name}要填 1–65535 之间的数字。`);
	return port;
}
function readSettings(env) {
	const accessKey = env.AGENTRE_APP_ACCESS_KEY ?? "";
	if (accessKey === "") throw new SettingsError("没有收到访问凭据（AGENTRE_APP_ACCESS_KEY）。请从 Agentre 里启动远程桌面；如果已经是这样，请更新 Agentre。");
	const host = (env.VNC_HOST ?? "").trim();
	if (!/^[A-Za-z0-9._-]+$/.test(host) && net.isIP(host) === 0) throw new SettingsError("VNC 地址只填主机名或 IP，不带协议和端口。");
	return {
		accessKey: Buffer.from(accessKey),
		listenPort: readPort(env.PORT ?? "", "PORT ", 0),
		target: {
			host,
			port: readPort((env.VNC_PORT || DEFAULT_VNC_PORT).trim(), "VNC 端口", 1),
			password: env.VNC_PASSWORD ?? ""
		}
	};
}
async function loadPages(publicDir) {
	const pages = /* @__PURE__ */ new Map();
	for (const entry of await fs.readdir(publicDir, {
		recursive: true,
		withFileTypes: true
	})) {
		if (!entry.isFile()) continue;
		const full = path.join(entry.parentPath, entry.name);
		const url = `/${path.relative(publicDir, full).split(path.sep).join("/")}`;
		const type = CONTENT_TYPES[path.extname(entry.name)] ?? "application/octet-stream";
		pages.set(url === "/index.html" ? "/" : url, {
			type,
			body: await fs.readFile(full)
		});
	}
	return pages;
}
function pathOf(req) {
	try {
		return new URL(req.url ?? "", "http://localhost").pathname;
	} catch {
		return "";
	}
}
function reply(req, res, status, type, body) {
	res.writeHead(status, {
		"content-type": type,
		"content-length": Buffer.byteLength(body),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"content-security-policy": CSP
	});
	res.end(req.method === "HEAD" ? void 0 : body);
}
function refuseUpgrade(socket, status, body = "") {
	socket.on("error", () => {});
	socket.end([
		`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}`,
		"Connection: close",
		"Content-Type: text/plain; charset=utf-8",
		`Content-Length: ${Buffer.byteLength(body)}`,
		"",
		body
	].join("\r\n"), () => socket.destroy());
}
function isForeignOrigin(req) {
	const { origin, host } = req.headers;
	if (origin === void 0) return false;
	try {
		return new URL(origin).host !== host?.toLowerCase();
	} catch {
		return true;
	}
}
/** 按环境变量里的设置启动。 */
async function createRemoteDesktop(env, { publicDir, log = (line) => process.stderr.write(`${line}\n`), ...overrides }) {
	const { accessKey, listenPort, target } = readSettings(env);
	const limits = {
		...DEFAULT_LIMITS,
		...overrides
	};
	const pages = await loadPages(publicDir);
	const sessions = /* @__PURE__ */ new Set();
	const isAllowed = (req) => {
		const got = Buffer.from(String(req.headers["x-agentre-app-access"] ?? ""));
		return got.length === accessKey.length && crypto.timingSafeEqual(got, accessKey);
	};
	const onRequest = (req, res) => {
		if (!isAllowed(req)) {
			reply(req, res, 403, "text/plain; charset=utf-8", FORBIDDEN_TEXT);
			return;
		}
		if (req.method !== "GET" && req.method !== "HEAD") {
			reply(req, res, 405, "text/plain; charset=utf-8", "");
			return;
		}
		const pathname = pathOf(req);
		if (pathname === "/api/target") {
			reply(req, res, 200, "application/json; charset=utf-8", JSON.stringify({
				host: target.host,
				port: target.port
			}));
			return;
		}
		const page = pages.get(pathname);
		if (page) reply(req, res, 200, page.type, page.body);
		else reply(req, res, 404, "text/plain; charset=utf-8", "");
	};
	const onUpgrade = (req, socket, head) => {
		if (!isAllowed(req) || isForeignOrigin(req)) {
			refuseUpgrade(socket, 403, FORBIDDEN_TEXT);
			return;
		}
		if (pathOf(req) !== "/ws") {
			refuseUpgrade(socket, 404);
			return;
		}
		if (!isWebSocketRequest(req)) {
			refuseUpgrade(socket, 400);
			return;
		}
		const ws = acceptWebSocket(req, socket, head);
		if (sessions.size >= limits.maxSessions) {
			closeWithError(ws, "busy");
			ws.resume();
			const timer = setTimeout(() => ws.destroy(), limits.closeMs);
			ws.once("close", () => clearTimeout(timer));
			return;
		}
		const session = startSession(ws, target, {
			...limits,
			onError: (err) => {
				const detail = err.cause?.code ?? err.methods?.join("、");
				log(`${target.host}:${target.port} ${ERROR_TEXT[err.code]}${detail ? `（${detail}）` : ""}`);
			}
		});
		sessions.add(session);
		ws.once("close", () => sessions.delete(session));
	};
	const server = http.createServer(onRequest);
	server.on("checkExpectation", onRequest);
	server.on("upgrade", onUpgrade);
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(listenPort, LISTEN_ADDRESS, resolve);
	});
	const { port, address } = server.address();
	return {
		port,
		address,
		sessions: () => sessions.size,
		/** 所有连接在应用里还没交给系统的字节数。 */
		buffered: () => [...sessions].reduce((sum, s) => sum + s.bufferedBytes(), 0),
		async close() {
			const closed = new Promise((resolve) => server.close(resolve));
			for (const session of sessions) session.stop();
			server.closeAllConnections();
			await closed;
		}
	};
}
// remote-desktop/src/server/main.ts
try {
	const app = await createRemoteDesktop(process.env, { publicDir: fileURLToPath(new URL("./public", import.meta.url)) });
	const shutdown = () => app.close().then(() => process.exit(0));
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
} catch (err) {
	const { code, message, stack } = err;
	process.stderr.write(`远程桌面没有启动：${err instanceof SettingsError || code ? message : stack}\n`);
	process.exit(1);
}
export {};
