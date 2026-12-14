import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  encodeFrame,
  decodeFrame,
  headersToMap,
} from '../pbbp2.mjs';
import { createFeishuRuntime } from '../feishu-client.mjs';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const BASE_CTX = {
  people: [{ externalId: 'ou_alice', name: 'Alice' }],
  agents: [
    { syncId: 'ag-claude', name: 'Claude' },
    { syncId: 'ag-claude-code', name: 'Claude Code' },
  ],
  defaultAgent: { syncId: 'ag-claude-code', name: 'Claude Code' },
  can: { reply: true, approve: true, create: true },
};

// 极简 RFC 6455 服务端帧编解码，仅用于本地测试（零第三方依赖）
function buildWsServerFrame(opcode, payloadBuf) {
  const payload = Buffer.from(payloadBuf || []);
  const len = payload.length;
  let header;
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
  return Buffer.concat([header, payload]);
}

function attachWsClientDecoder(socket, onFrame) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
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
      let payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }
      buf = buf.subarray(offset + maskLen + len);
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x2 || opcode === 0x1) {
        onFrame(payload);
      }
    }
  });
}

async function createFakeAgrctl() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-agrctl-'));
  const logFile = path.join(dir, 'calls.jsonl');
  const stateFile = path.join(dir, 'mode.json');
  await fs.writeFile(stateFile, JSON.stringify({ mode: 'ok' }));
  const bin = path.join(dir, 'agrctl');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (cfg.mode === 'not_bound') {
  process.stderr.write('not bound\\n');
  process.exit(3);
}
if (cfg.mode === 'bad_code' && args[0] === 'bind') {
  process.stderr.write('invalid code\\n');
  process.exit(1);
}
if (args[0] === 'send' && args.includes('--agent')) {
  process.stdout.write(JSON.stringify({ conversationId: 'conv-new-fs' }) + '\\n');
} else if (args[0] === 'stop') {
  process.stdout.write(JSON.stringify({ stopped: true, running: true }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
}
`;
  await fs.writeFile(bin, script, { mode: 0o755 });
  return {
    dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH || ''}` },
    async setMode(mode) {
      await fs.writeFile(stateFile, JSON.stringify({ mode }));
    },
    async calls() {
      try {
        const raw = await fs.readFile(logFile, 'utf8');
        return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    async cleanup() {
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

async function startFakeFeishu({ appId, appSecret, tokenSecret = 't-secret-tenant-token-888' }) {
  const sentMessages = [];
  const patchedMessages = [];
  const addedReactions = [];
  const deletedReactions = [];
  const receivedFrames = [];
  let tokenFetches = 0;
  let wsConnections = 0;
  let activeSocket = null;
  let nextMsgSeq = 1;
  let nextReactionSeq = 1;
  let send429Once = false;
  let expireTokenOnce = false;
  const failSendStatuses = [];

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};

    if (req.url === '/callback/ws/endpoint' && req.method === 'POST') {
      if (body.AppID !== appId || body.AppSecret !== appSecret) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 514, msg: `auth failed ${appSecret}` }));
        return;
      }
      const { port } = server.address();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          URL: `ws://127.0.0.1:${port}/ws?device_id=dev1&service_id=42`,
          ClientConfig: {
            ReconnectCount: -1,
            ReconnectInterval: 0.05,
            ReconnectNonce: 0,
            PingInterval: 0.08,
          },
        },
      }));
      return;
    }

    if (req.url === '/open-apis/auth/v3/tenant_access_token/internal' && req.method === 'POST') {
      tokenFetches += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        msg: 'ok',
        tenant_access_token: `${tokenSecret}-${tokenFetches}`,
        expire: 7200,
      }));
      return;
    }

    const reactAddMatch = req.url.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/);
    if (reactAddMatch && req.method === 'POST') {
      const reactionId = `rx_${nextReactionSeq++}`;
      addedReactions.push({ messageId: decodeURIComponent(reactAddMatch[1]), reactionId, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'success', data: { reaction_id: reactionId } }));
      return;
    }

    const reactDelMatch = req.url.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions\/([^/]+)$/);
    if (reactDelMatch && req.method === 'DELETE') {
      deletedReactions.push({
        messageId: decodeURIComponent(reactDelMatch[1]),
        reactionId: decodeURIComponent(reactDelMatch[2]),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'success' }));
      return;
    }

    if (req.url.startsWith('/open-apis/im/v1/messages') && req.method === 'POST') {
      if (failSendStatuses.length > 0) {
        const status = failSendStatuses.shift();
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: status, msg: `HTTP ${status}` }));
        return;
      }
      if (expireTokenOnce) {
        expireTokenOnce = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 99991663, msg: 'tenant_access_token expired' }));
        return;
      }
      if (send429Once) {
        send429Once = false;
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end(JSON.stringify({ code: 99991400, msg: `rate limit ${tokenSecret}` }));
        return;
      }
      const messageId = `om_fake_${nextMsgSeq++}`;
      sentMessages.push({
        url: req.url,
        auth: req.headers.authorization,
        body,
        parsedContent: JSON.parse(body.content),
        messageId,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'success', data: { message_id: messageId } }));
      return;
    }

    if (req.url.startsWith('/open-apis/im/v1/messages/') && req.method === 'PATCH') {
      patchedMessages.push({ url: req.url, body, parsedContent: JSON.parse(body.content) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'success' }));
      return;
    }

    res.writeHead(404);
    res.end('{}');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsConnections += 1;
    activeSocket = socket;
    socket.on('error', () => {});

    attachWsClientDecoder(socket, (payload) => {
      const frame = decodeFrame(payload);
      receivedFrames.push(frame);
      const h = headersToMap(frame.headers);
      if (frame.method === FRAME_METHOD_CONTROL && h.type === 'ping') {
        const pong = encodeFrame({
          SeqID: 0n,
          LogID: 0n,
          service: frame.service,
          method: FRAME_METHOD_CONTROL,
          headers: [{ key: 'type', value: 'pong' }],
          payload: new TextEncoder().encode(JSON.stringify({
            PingInterval: 60,
            ReconnectCount: -1,
            ReconnectInterval: 0.05,
            ReconnectNonce: 0,
          })),
        });
        socket.write(buildWsServerFrame(0x2, pong));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    sentMessages,
    patchedMessages,
    addedReactions,
    deletedReactions,
    receivedFrames,
    get tokenFetches() { return tokenFetches; },
    get wsConnections() { return wsConnections; },
    triggerSend429Once() { send429Once = true; },
    triggerExpireTokenOnce() { expireTokenOnce = true; },
    queueSendFailures(statuses) { failSendStatuses.push(...statuses); },
    dropWs() {
      if (activeSocket) {
        activeSocket.destroy();
        activeSocket = null;
      }
    },
    pushDataFrame(frameObj) {
      if (!activeSocket) throw new Error('无活跃 WS 连接');
      activeSocket.write(buildWsServerFrame(0x2, encodeFrame(frameObj)));
    },
    close: () => new Promise((resolve) => {
      if (activeSocket) activeSocket.destroy();
      server.close(resolve);
    }),
  };
}

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('等待条件超时');
}

test('Node < 22（缺少全局 WebSocket）时给出清晰中文提示', () => {
  assert.throws(
    () => createFeishuRuntime({ appId: 'cli_a', appSecret: 'sec', WebSocketImpl: undefined, nodeMajor: 20 }),
    /需要 Node\.js 22 或更高/,
  );
});

test('feishu 覆盖长连接、重连、安全绑定、直接对话、消息反应、卡片 Markdown、/agents /sessions /stop 与不支持内容', async () => {
  const appId = 'cli_0123456789abcdef';
  const appSecret = 'FEISHU_SUPER_SECRET_XYZ_999';
  const tokenSecret = 't-secret-tenant-token-888';
  const fsSrv = await startFakeFeishu({ appId, appSecret, tokenSecret });
  const ctl = await createFakeAgrctl();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-data-'));
  const stderrStream = new PassThrough();
  let stderrBuf = '';
  stderrStream.setEncoding('utf8');
  stderrStream.on('data', (c) => { stderrBuf += c; });

  const rt = createFeishuRuntime({
    appId,
    appSecret,
    apiBase: fsSrv.baseUrl,
    dataDir,
    agrctlEnv: ctl.env,
    stderr: stderrStream,
  });

  try {
    await rt.start();
    await waitFor(() => fsSrv.wsConnections === 1);
    await waitFor(() => fsSrv.receivedFrames.some((f) => f.method === FRAME_METHOD_CONTROL && f.service === 42));

    // 1. 断线重连
    fsSrv.dropWs();
    await waitFor(() => fsSrv.wsConnections >= 2);

    const sendWsEvent = (seqId, eventObj, split = false) => {
      const raw = new TextEncoder().encode(JSON.stringify(eventObj));
      if (!split) {
        fsSrv.pushDataFrame({
          SeqID: BigInt(seqId),
          LogID: BigInt(seqId + 1000),
          service: 42,
          method: FRAME_METHOD_DATA,
          headers: [
            { key: 'type', value: 'event' },
            { key: 'message_id', value: `ws-m-${seqId}` },
            { key: 'sum', value: '1' },
            { key: 'seq', value: '0' },
          ],
          payload: raw,
        });
        return;
      }
      const mid = Math.floor(raw.length / 2);
      fsSrv.pushDataFrame({
        SeqID: BigInt(seqId),
        LogID: BigInt(seqId + 1000),
        service: 42,
        method: FRAME_METHOD_DATA,
        headers: [
          { key: 'type', value: 'event' },
          { key: 'message_id', value: `ws-split-${seqId}` },
          { key: 'sum', value: '2' },
          { key: 'seq', value: '1' },
        ],
        payload: raw.subarray(mid),
      });
      fsSrv.pushDataFrame({
        SeqID: BigInt(seqId + 1),
        LogID: BigInt(seqId + 1001),
        service: 42,
        method: FRAME_METHOD_DATA,
        headers: [
          { key: 'type', value: 'event' },
          { key: 'message_id', value: `ws-split-${seqId}` },
          { key: 'sum', value: '2' },
          { key: 'seq', value: '0' },
        ],
        payload: raw.subarray(0, mid),
      });
    };

    // 2. 群聊忽略
    sendWsEvent(1, {
      schema: '2.0',
      header: { event_id: 'fe-group', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_bob' }, sender_type: 'user' },
        message: { message_id: 'om_g1', chat_id: 'oc_group', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '123456' }) },
      },
    });
    await waitFor(() => fsSrv.receivedFrames.some((f) => f.method === FRAME_METHOD_DATA && f.SeqID === 1n));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(fsSrv.sentMessages.length, 0);

    // 3. 未绑定（乱序分片重组）→ 尚未绑定
    sendWsEvent(2, {
      schema: '2.0',
      header: { event_id: 'fe-unbound', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
        message: { message_id: 'om_1', chat_id: 'oc_p2p_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '你好' }) },
      },
    }, true);
    await waitFor(() => fsSrv.sentMessages.length === 1);
    assert.match(fsSrv.sentMessages[0].parsedContent.text, /尚未绑定/);

    // 4. 提交 6 位绑定码 → 未确认前绝不收到通知
    sendWsEvent(5, {
      schema: '2.0',
      header: { event_id: 'fe-bind-ok', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
        message: { message_id: 'om_3', chat_id: 'oc_p2p_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '135790' }) },
      },
    });
    await waitFor(() => fsSrv.sentMessages.length === 2);
    assert.match(fsSrv.sentMessages[1].parsedContent.text, /已提交绑定/);

    await rt.handleEvents([{ id: 'fs-ev-unconfirmed', kind: 'turn.ended', conversationId: 'conv-secret', title: '未确认' }]);
    assert.equal(fsSrv.sentMessages.length, 2);

    // 5. 宿主确认 Alice → 直接发消息开启默认 Agent 会话，在用户消息上加 reaction，不发「已发送到会话」
    await rt.handleEvents([], BASE_CTX);
    sendWsEvent(6, {
      schema: '2.0',
      header: { event_id: 'fe-chat-1', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
        message: { message_id: 'om_user_1', chat_id: 'oc_p2p_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '分析下日志' }) },
      },
    });
    await waitFor(() => fsSrv.addedReactions.length === 1);
    assert.equal(fsSrv.addedReactions[0].messageId, 'om_user_1');
    await waitFor(() => rt.store.getOwnedSession('conv-new-fs') !== null);
    assert.equal(fsSrv.sentMessages.length, 2);

    // 6. owned 会话 turn.ended → 卡片 markdown 直接发给发起聊天，无【回合已完成】框架，且移除用户消息的 reaction
    await rt.handleEvents(
      [{
        id: 'fs-ev-ans-1', kind: 'turn.ended', owned: true, conversationId: 'conv-new-fs',
        title: '日志分析', body: '**结论**：服务正常。\n<card title="详情"><text>无异常</text></card>',
      }],
      BASE_CTX,
    );
    await waitFor(() => fsSrv.sentMessages.length === 3 && fsSrv.deletedReactions.length === 1);
    const ansCard = fsSrv.sentMessages[2];
    assert.equal(ansCard.body.msg_type, 'interactive');
    assert.equal(ansCard.parsedContent.header, undefined);
    const mdEl = ansCard.parsedContent.elements.find((e) => e.tag === 'markdown');
    assert.ok(mdEl);
    assert.match(mdEl.content, /\*\*结论\*\*/);
    assert.equal(mdEl.content.includes('<card'), false);
    assert.equal(fsSrv.deletedReactions[0].messageId, 'om_user_1');
    assert.equal(fsSrv.deletedReactions[0].reactionId, fsSrv.addedReactions[0].reactionId);

    // 7. /agents 返回交互卡片，点击按钮选择 Agent；/sessions 返回卡片
    sendWsEvent(7, {
      schema: '2.0',
      header: { event_id: 'fe-cmd-agents', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
        message: { message_id: 'om_cmd_1', chat_id: 'oc_p2p_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/agents' }) },
      },
    });
    await waitFor(() => fsSrv.sentMessages.length === 4);
    const agCard = fsSrv.sentMessages[3];
    assert.equal(agCard.body.msg_type, 'interactive');
    const agActions = agCard.parsedContent.elements.find((e) => e.tag === 'action').actions;
    assert.equal(agActions.length, 2);

    sendWsEvent(8, {
      schema: '2.0',
      header: { event_id: 'fe-card-pick-ag', event_type: 'card.action.trigger' },
      event: {
        operator: { open_id: 'ou_alice' },
        action: { tag: 'button', value: agActions[0].value },
        context: { open_message_id: agCard.messageId, open_chat_id: 'oc_p2p_1' },
      },
    });
    await waitFor(() => fsSrv.receivedFrames.some((f) => f.method === FRAME_METHOD_DATA && f.SeqID === 8n));

    // 8. 非文字内容（图片）→ 一句简短中文提示
    sendWsEvent(9, {
      schema: '2.0',
      header: { event_id: 'fe-img', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
        message: { message_id: 'om_img_1', chat_id: 'oc_p2p_1', chat_type: 'p2p', message_type: 'image', content: '{}' },
      },
    });
    await waitFor(() => fsSrv.sentMessages.length === 5);
    assert.match(fsSrv.sentMessages[4].parsedContent.text, /暂不支持/);

    // 9. 审批卡片 + 429 重试 + token 过期刷新 + 解绑后停发
    fsSrv.triggerExpireTokenOnce();
    fsSrv.triggerSend429Once();
    await rt.handleEvents(
      [{
        id: 'fs-ev-approve', kind: 'session.waiting', conversationId: 'conv-fs-B', title: '审批任务B',
        agent: { syncId: 'ag-claude', name: 'Claude' },
        pending: { requestId: 'req-fs-approve', type: 'approval', tool: 'git_push', summary: 'push origin main' },
      }],
      BASE_CTX,
    );
    await waitFor(() => fsSrv.sentMessages.length === 6);
    assert.ok(fsSrv.tokenFetches >= 2);

    await rt.handleEvents([], { ...BASE_CTX, people: [] });
    const countBefore = fsSrv.sentMessages.length;
    await rt.handleEvents([{ id: 'fs-ev-after-unbind', kind: 'turn.ended', conversationId: 'conv-x', title: '不应收到' }], { ...BASE_CTX, people: [] });
    assert.equal(fsSrv.sentMessages.length, countBefore);

    assert.equal(stderrBuf.includes(appSecret), false);
    assert.equal(stderrBuf.includes(tokenSecret), false);
    assert.equal(stderrBuf.includes('135790'), false);
  } finally {
    rt.stop();
    await fsSrv.close();
    await ctl.cleanup();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('feishu MCP stdio 端到端：隐藏工具声明接收 context 且不泄漏密钥', async () => {
  const appId = 'cli_e2e_app_id';
  const appSecret = 'FEISHU_MCP_E2E_SECRET_777';
  const fsSrv = await startFakeFeishu({ appId, appSecret });
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-e2e-'));
  const child = spawn(process.execPath, [path.join(PLUGIN_DIR, 'server.mjs')], {
    env: {
      ...process.env,
      FEISHU_APP_ID: appId,
      FEISHU_APP_SECRET: appSecret,
      FEISHU_API_BASE: fsSrv.baseUrl,
      PLUGIN_DATA: dataDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderrBuf += c; });

  const responses = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  async function rpc(msg) {
    const before = responses.length;
    child.stdin.write(JSON.stringify(msg) + '\n');
    await waitFor(() => responses.length > before);
    return responses[before];
  }

  try {
    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    assert.equal(init.result.protocolVersion, '2025-11-25');

    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(list.result.tools.length, 1);
    assert.equal(list.result.tools[0].name, 'agentre_events');
    assert.deepEqual(list.result.tools[0]._meta, { ui: { visibility: [] } });
    assert.ok(list.result.tools[0].inputSchema.properties.context);

    const call = await rpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'agentre_events', arguments: { events: [{ id: 'fe-e2e-1', kind: 'turn.ended', title: '完成' }], context: BASE_CTX } },
    });
    assert.equal(call.result.isError, undefined);
    assert.equal(stderrBuf.includes(appSecret), false);
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    await fsSrv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('feishu 缺陷2/4：502 重试与重启恢复、无权限时不展示交互按钮', async () => {
  const appId = 'cli_defect_test';
  const appSecret = 'FEISHU_DEFECT_SECRET';
  const fsSrv = await startFakeFeishu({ appId, appSecret });
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-defects-'));
  const stderrStream = new PassThrough();

  const rt1 = createFeishuRuntime({
    appId,
    appSecret,
    apiBase: fsSrv.baseUrl,
    dataDir,
    deliveryBackoffBaseMs: 20,
    deliveryBackoffMaxMs: 60,
    stderr: stderrStream,
  });

  try {
    rt1.store.rememberPeer('ou_alice', 'oc_p2p_1', 'Alice');
    await rt1.handleEvents([], BASE_CTX);

    // 缺陷2：两次 502 后第 3 次成功，且中间经历重启
    fsSrv.queueSendFailures([502, 502]);
    await rt1.handleEvents([
      { id: 'fs-502-ev', kind: 'turn.ended', owned: true, startedBy: 'ou_alice', conversationId: 'conv-fs', body: '飞书重试送达' },
    ], BASE_CTX);
    await new Promise((r) => setTimeout(r, 30));
    rt1.stop();

    const rt2 = createFeishuRuntime({
      appId,
      appSecret,
      apiBase: fsSrv.baseUrl,
      dataDir,
      deliveryBackoffBaseMs: 20,
      deliveryBackoffMaxMs: 60,
      stderr: stderrStream,
    });
    try {
      await waitFor(() => fsSrv.sentMessages.length === 1);
      assert.equal(fsSrv.sentMessages[0].body.msg_type, 'interactive');
      assert.match(JSON.stringify(fsSrv.sentMessages[0].parsedContent), /飞书重试送达/);

      // 缺陷4：can.approve=false / can.reply=false 时不展示卡片按钮，改发文字提示去 Agentre 处理
      const noPermCtx = { ...BASE_CTX, can: { reply: false, approve: false, create: false } };
      await rt2.handleEvents([
        {
          id: 'fs-no-approve',
          kind: 'session.waiting',
          conversationId: 'conv-1',
          title: '审批测试',
          pending: { requestId: 'r1', type: 'approval', tool: 'bash', summary: 'rm -rf' },
        },
        {
          id: 'fs-no-reply',
          kind: 'session.waiting',
          conversationId: 'conv-1',
          title: '提问测试',
          pending: { requestId: 'r2', type: 'question', summary: '选哪个', options: ['A', 'B'] },
        },
      ], noPermCtx);
      await waitFor(() => fsSrv.sentMessages.length === 3);
      assert.equal(fsSrv.sentMessages[1].body.msg_type, 'text');
      assert.match(fsSrv.sentMessages[1].parsedContent.text, /Agentre/);
      assert.equal(fsSrv.sentMessages[2].body.msg_type, 'text');
      assert.match(fsSrv.sentMessages[2].parsedContent.text, /Agentre/);
    } finally {
      rt2.stop();
    }
  } finally {
    rt1.stop();
    await fsSrv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
