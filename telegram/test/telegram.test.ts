import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { listenLocal, startMcp, waitFor as waitUntil } from '../../lib/test/support.ts';
import { createTelegramRuntime } from '../src/telegram-client.ts';

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');

const BASE_CTX = {
  people: [{ externalId: '2001', name: 'Alice' }],
  agents: [
    { syncId: 'ag-claude', name: 'Claude' },
    { syncId: 'ag-claude-code', name: 'Claude Code' },
  ],
  defaultAgent: { syncId: 'ag-claude-code', name: 'Claude Code' },
  can: { reply: true, approve: true, create: true },
};

async function createFakeAgrctl() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-agrctl-'));
  const logFile = path.join(dir, 'calls.jsonl');
  const stateFile = path.join(dir, 'mode.json');
  await fs.writeFile(stateFile, JSON.stringify({ mode: 'ok' }));
  const bin = path.join(dir, 'agrctl');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (cfg.delayMs) {
  await new Promise((r) => setTimeout(r, cfg.delayMs));
}
if (cfg.mode === 'not_bound') {
  process.stderr.write('external user not bound\\n');
  process.exit(3);
}
if (cfg.mode === 'busy') {
  process.stderr.write(JSON.stringify({ code: 'busy', error: 'too many concurrent sessions' }) + '\\n');
  process.exit(1);
}
if (cfg.mode === 'bad_code' && args[0] === 'bind') {
  process.stderr.write('invalid bind code\\n');
  process.exit(1);
}
if (cfg.mode === 'already_handled' && args[0] === 'answer') {
  process.stderr.write('approval already handled\\n');
  process.exit(1);
}
if (args[0] === 'send' && args.includes('--agent')) {
  process.stdout.write(JSON.stringify({ conversationId: 'conv-new-tg' }) + '\\n');
} else if (args[0] === 'send') {
  process.stdout.write(JSON.stringify({ conversationId: 'ok' }) + '\\n');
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
    async setMode(mode: string, extra: { delayMs?: number } = {}) {
      await fs.writeFile(stateFile, JSON.stringify({ mode, ...extra }));
    },
    async calls(): Promise<string[][]> {
      try {
        const raw = await fs.readFile(logFile, 'utf8');
        return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    },
    async cleanup() {
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

/** 插件调用 Bot API 时的请求体，不同方法用到其中一部分。 */
interface BotRequest {
  chat_id: number | string;
  message_id: number;
  text: string;
  action: string;
  offset?: number;
  commands?: { command: string; description: string }[];
  parse_mode?: string;
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
}

interface FakeUpdate {
  update_id: number;
  message?: object;
  callback_query?: object;
}

async function startFakeTelegram(token: string) {
  const sentMessages: BotRequest[] = [];
  const editedMessages: BotRequest[] = [];
  const answeredCallbacks: BotRequest[] = [];
  const chatActions: BotRequest[] = [];
  const registeredCommands: NonNullable<BotRequest['commands']>[] = [];
  const pendingUpdates: FakeUpdate[] = [];
  const storedUpdates: FakeUpdate[] = [];
  const getUpdatesOffsets: number[] = [];
  const failSendStatuses: number[] = [];
  let updateWaiter: (() => void) | null = null;
  let nextMsgId = 100;
  let nextScriptedError: { status: number; body: object } | null = null;
  let send429Once = false;
  let rejectHtmlOnce = false;

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = (raw ? JSON.parse(raw) : {}) as BotRequest;
    const url = req.url ?? '';
    const prefix = `/bot${token}/`;
    if (!url.startsWith(prefix)) {
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false, description: 'not found' }));
      return;
    }
    const method = url.slice(prefix.length).split('?')[0];

    if (method === 'setMyCommands') {
      registeredCommands.push(body.commands || []);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }

    if (method === 'sendChatAction') {
      chatActions.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }

    if (method === 'getUpdates') {
      const reqOffset = Number(body.offset || 0);
      getUpdatesOffsets.push(reqOffset);
      if (nextScriptedError) {
        const err = nextScriptedError;
        nextScriptedError = null;
        res.writeHead(err.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(err.body));
        return;
      }
      const matchingStored = storedUpdates.filter((u) => u.update_id >= reqOffset);
      if (matchingStored.length > 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: matchingStored }));
        return;
      }
      if (pendingUpdates.length > 0) {
        const batch = pendingUpdates.splice(0, pendingUpdates.length);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: batch }));
        return;
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 150);
        updateWaiter = () => {
          clearTimeout(t);
          resolve();
        };
      });
      updateWaiter = null;
      const matchingAfter = storedUpdates.filter((u) => u.update_id >= reqOffset);
      const batch = matchingAfter.length > 0 ? matchingAfter : pendingUpdates.splice(0, pendingUpdates.length);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: batch }));
      return;
    }

    if (method === 'sendMessage') {
      const status = failSendStatuses.shift();
      if (status !== undefined) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: status, description: `HTTP ${status}` }));
        return;
      }
      if (rejectHtmlOnce && body.parse_mode === 'HTML') {
        rejectHtmlOnce = false;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: can\'t parse entities' }));
        return;
      }
      if (send429Once) {
        send429Once = false;
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 429, description: `Too Many Requests ${token}`, parameters: { retry_after: 0 } }));
        return;
      }
      const msg = { message_id: nextMsgId++, chat: { id: body.chat_id, type: 'private' }, text: body.text };
      sentMessages.push({ ...body, message_id: msg.message_id });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: msg }));
      return;
    }

    if (method === 'editMessageText') {
      editedMessages.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: body.message_id, text: body.text } }));
      return;
    }

    if (method === 'answerCallbackQuery') {
      answeredCallbacks.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });

  return {
    baseUrl: await listenLocal(server),
    sentMessages,
    editedMessages,
    answeredCallbacks,
    chatActions,
    registeredCommands,
    getUpdatesOffsets,
    pushUpdate(u: FakeUpdate) {
      pendingUpdates.push(u);
      if (updateWaiter) updateWaiter();
    },
    pushStoredUpdate(u: FakeUpdate) {
      storedUpdates.push(u);
      if (updateWaiter) updateWaiter();
    },
    queueSendFailures(statuses: number[]) {
      failSendStatuses.push(...statuses);
    },
    injectGetUpdatesError(status: number, body: object) {
      nextScriptedError = { status, body };
    },
    triggerSend429Once() {
      send429Once = true;
    },
    triggerRejectHtmlOnce() {
      rejectHtmlOnce = true;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const waitFor = (fn: () => unknown) => waitUntil(fn, 8000);

test('telegram 覆盖命令菜单、安全绑定、直接对话、typing、HTML 渲染与 400 降级、命令按钮、不支持内容与 429/409', async () => {
  const token = '987654:ABC_SUPER_SECRET_BOT_TOKEN_XYZ';
  const tg = await startFakeTelegram(token);
  const ctl = await createFakeAgrctl();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-data-'));
  const stderrStream = new PassThrough();
  let stderrBuf = '';
  stderrStream.setEncoding('utf8');
  stderrStream.on('data', (c: string) => { stderrBuf += c; });

  const rt = createTelegramRuntime({
    token,
    apiBase: tg.baseUrl,
    dataDir,
    agrctlEnv: ctl.env,
    pollTimeoutSec: 1,
    backoffBaseMs: 20,
    typingIntervalMs: 60,
    stderr: stderrStream,
  });

  let updateId = 1;
  try {
    tg.injectGetUpdatesError(409, { ok: false, error_code: 409, description: `Conflict: terminated by other getUpdates request ${token}` });
    rt.startPolling();

    // 启动时注册命令菜单（setMyCommands）并处理 409 冲突日志
    await waitFor(() => tg.registeredCommands.length === 1 && stderrBuf.includes('409'));
    const cmdNames = tg.registeredCommands[0].map((c) => c.command);
    assert.deepEqual(cmdNames, ['new', 'agents', 'sessions', 'stop', 'help']);
    assert.match(stderrBuf, /冲突/);
    assert.equal(stderrBuf.includes(token), false);

    // 1. 群聊消息被忽略
    tg.pushUpdate({
      update_id: updateId++,
      message: { message_id: 1, chat: { id: -1001, type: 'group' }, from: { id: 100, first_name: 'Bob' }, text: '123456' },
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(tg.sentMessages.length, 0);

    // 2. 未绑定发送文本 → 尚未绑定
    tg.pushUpdate({
      update_id: updateId++,
      message: { message_id: 2, chat: { id: 2001, type: 'private' }, from: { id: 2001, first_name: 'Alice' }, text: '在吗' },
    });
    await waitFor(() => tg.sentMessages.length === 1);
    assert.match(tg.sentMessages[0].text, /尚未绑定/);

    // 3. 提交 6 位绑定码 → bind 成功，但在 context.people 确认前绝不收到通知！
    tg.pushUpdate({
      update_id: updateId++,
      message: { message_id: 3, chat: { id: 2001, type: 'private' }, from: { id: 2001, first_name: 'Alice' }, text: '246810' },
    });
    await waitFor(() => tg.sentMessages.length === 2);
    assert.match(tg.sentMessages[1].text, /已提交绑定/);

    await rt.handleEvents([{ id: 'tg-ev-unconfirmed', kind: 'turn.ended', conversationId: 'conv-secret', title: '未确认前不应收到', body: 'secret' }]);
    assert.equal(tg.sentMessages.length, 2);

    // 4. 宿主推送 context.people 确认 Alice → 直接发消息开启默认 Agent 会话 + 显示 typing，无「已发送到会话」回执
    await rt.handleEvents([], BASE_CTX);
    tg.pushUpdate({
      update_id: updateId++,
      message: { message_id: 4, chat: { id: 2001, type: 'private' }, from: { id: 2001, first_name: 'Alice' }, text: '帮我写个脚本' },
    });
    await waitFor(() => rt.store.getOwnedSession('conv-new-tg') !== null);
    const sendCall = (await ctl.calls()).at(-1);
    assert.deepEqual(sendCall, ['send', '--agent', 'ag-claude-code', '--as', '2001', '-o', 'json', '--', '帮我写个脚本']);
    // 确认 sendChatAction typing 至少触发 2 次（周期续期）
    await waitFor(() => tg.chatActions.length >= 2);
    assert.equal(tg.chatActions[0].action, 'typing');
    // 普通聊天不发「已发送到会话」
    assert.equal(tg.sentMessages.length, 2);

    // 5. owned 会话 turn.ended → 以 HTML 渲染 Markdown 直接发给发起聊天，无【回合已完成】框架，且停止 typing
    await rt.handleEvents(
      [{
        id: 'tg-ev-ans-1', kind: 'turn.ended', owned: true, conversationId: 'conv-new-tg',
        title: '脚本会话', agent: { syncId: 'ag-claude-code', name: 'Claude Code' },
        body: '## 完成\n已生成 **脚本**，用 `node run.mjs` 执行。',
      }],
      BASE_CTX,
    );
    await waitFor(() => tg.sentMessages.length === 3);
    const ansMsg = tg.sentMessages[2];
    assert.equal(ansMsg.parse_mode, 'HTML');
    assert.equal(ansMsg.text.includes('【回合已完成】'), false);
    assert.match(ansMsg.text, /<b>完成<\/b>/);
    assert.match(ansMsg.text, /<b>脚本<\/b>/);
    assert.match(ansMsg.text, /<code>node run\.mjs<\/code>/);

    // 确认 typing 已停止
    const actionsAfterDone = tg.chatActions.length;
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(tg.chatActions.length, actionsAfterDone);

    // 6. HTML 遇到 Telegram 400 → 自动降级纯文本重试
    tg.triggerRejectHtmlOnce();
    await rt.handleEvents(
      [{
        id: 'tg-ev-ans-400', kind: 'turn.ended', owned: true, conversationId: 'conv-new-tg',
        title: '脚本会话', body: '**降级测试**',
      }],
      BASE_CTX,
    );
    await waitFor(() => tg.sentMessages.length === 4);
    assert.equal(tg.sentMessages[3].parse_mode, undefined);
    assert.match(tg.sentMessages[3].text, /降级测试/);

    // 7. 非 owned 通知带框架与会话标题 + 429 重试 + 去重，且不覆盖当前会话
    tg.triggerSend429Once();
    await rt.handleEvents(
      [
        {
          id: 'tg-ev-other', kind: 'session.waiting', conversationId: 'conv-desktop',
          title: '桌面端发布', agent: { syncId: 'ag-claude', name: 'Claude' },
          pending: { requestId: 'req-approve-1', type: 'approval', tool: 'bash', summary: 'npm publish' },
        },
        { id: 'tg-ev-other', kind: 'session.waiting', conversationId: 'conv-desktop', title: '重复' },
      ],
      BASE_CTX,
    );
    await waitFor(() => tg.sentMessages.length === 5);
    const approveMsg = tg.sentMessages[4];
    assert.match(approveMsg.text, /【等待审批】桌面端发布/);
    assert.equal(rt.store.getCurrentSession('2001')?.conversationId, 'conv-new-tg');

    // 点击审批按钮
    assert.ok(approveMsg.reply_markup);
    const buttons = approveMsg.reply_markup.inline_keyboard[0];
    tg.pushUpdate({
      update_id: updateId++,
      callback_query: {
        id: 'cq-1',
        from: { id: 2001, first_name: 'Alice' },
        message: { message_id: approveMsg.message_id, chat: { id: 2001, type: 'private' } },
        data: buttons[0].callback_data,
      },
    });
    await waitFor(() => tg.editedMessages.length === 1 && tg.answeredCallbacks.length === 1);
    assert.match(tg.editedMessages[0].text, /已允许一次/);

    // 8. /agents 与 /sessions 按钮菜单 + /stop
    tg.pushUpdate({
      update_id: updateId++,
      message: { message_id: 5, chat: { id: 2001, type: 'private' }, from: { id: 2001, first_name: 'Alice' }, text: '/agents' },
    });
    await waitFor(() => tg.sentMessages.length === 6);
    const agButtons = tg.sentMessages[5].reply_markup?.inline_keyboard;
    assert.ok(agButtons);
    assert.equal(agButtons.length, 2);

    tg.pushUpdate({
      update_id: updateId++,
      message: { message_id: 6, chat: { id: 2001, type: 'private' }, from: { id: 2001, first_name: 'Alice' }, text: '/sessions' },
    });
    await waitFor(() => tg.sentMessages.length === 7);
    const sessButtons = tg.sentMessages[6].reply_markup?.inline_keyboard;
    assert.ok(sessButtons);
    assert.ok(sessButtons.length >= 2);
    assert.ok(sessButtons.some((row) => row[0].text.startsWith('✓ ')));

    tg.pushUpdate({
      update_id: updateId++,
      message: { message_id: 7, chat: { id: 2001, type: 'private' }, from: { id: 2001, first_name: 'Alice' }, text: '/stop' },
    });
    await waitFor(() => tg.sentMessages.length === 8);
    assert.deepEqual((await ctl.calls()).at(-1), ['stop', 'conv-new-tg', '--as', '2001', '-o', 'json']);

    // 9. 不支持的内容（图片、语音、文件、贴纸）→ 一句简短中文提示
    tg.pushUpdate({
      update_id: updateId++,
      message: { message_id: 8, chat: { id: 2001, type: 'private' }, from: { id: 2001, first_name: 'Alice' }, photo: [{ file_id: 'p1' }] },
    });
    await waitFor(() => tg.sentMessages.length === 9);
    assert.match(tg.sentMessages[8].text, /暂不支持/);

    // 10. 解绑（context.people 清空）→ 立即停发通知
    await rt.handleEvents([], { ...BASE_CTX, people: [] });
    const countBefore = tg.sentMessages.length;
    await rt.handleEvents([{ id: 'tg-ev-after-unbind', kind: 'turn.ended', conversationId: 'conv-3', title: '不该收到' }], { ...BASE_CTX, people: [] });
    assert.equal(tg.sentMessages.length, countBefore);

    assert.equal(stderrBuf.includes(token), false);
    assert.equal(stderrBuf.includes('246810'), false);
  } finally {
    rt.stop();
    await tg.close();
    await ctl.cleanup();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('telegram MCP stdio 端到端：agentre_events 接收 events 与 context 且不泄漏密钥', async () => {
  const token = '12345:MCP_E2E_TOKEN_SECRET';
  const tg = await startFakeTelegram(token);
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-e2e-'));
  const mcp = startMcp(path.join(PLUGIN_DIR, 'dist/server.mjs'), {
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_API_BASE: tg.baseUrl,
    PLUGIN_DATA: dataDir,
  });

  try {
    const init = await mcp.initialize();
    assert.equal(init.result.protocolVersion, '2025-11-25');

    const list = await mcp.listTools();
    assert.equal(list.result.tools.length, 1);
    assert.equal(list.result.tools[0].name, 'agentre_events');
    assert.deepEqual(list.result.tools[0]._meta, { ui: { visibility: [] } });
    assert.ok(list.result.tools[0].inputSchema.properties.context);

    const call = await mcp.callTool('agentre_events', {
      events: [{ id: 'e1', kind: 'turn.ended', title: '完成' }],
      context: BASE_CTX,
    });
    assert.equal(call.result.isError, undefined);
    assert.equal(mcp.stderr.includes(token), false);
  } finally {
    await mcp.stop();
    await tg.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('telegram 缺陷3/2/4：offset 持久化避免重启重复发消息、502 重试与重启恢复、无权限时不展示按钮', async () => {
  const token = '55555:TG_DEFECT_TEST_TOKEN';
  const tg = await startFakeTelegram(token);
  const ctl = await createFakeAgrctl();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-defects-'));
  const stderrStream = new PassThrough();

  const rt1 = createTelegramRuntime({
    token,
    apiBase: tg.baseUrl,
    dataDir,
    agrctlEnv: ctl.env,
    pollTimeoutSec: 1,
    backoffBaseMs: 20,
    deliveryBackoffBaseMs: 20,
    deliveryBackoffMaxMs: 60,
    stderr: stderrStream,
  });

  try {
    rt1.store.rememberPeer('2001', '2001', 'Alice');
    await rt1.handleEvents([], BASE_CTX);
    rt1.startPolling();

    // 缺陷3：推送一条 stored update（update_id=10），重启后 offset 应从 11 开始，绝不重复发送给 agrctl
    tg.pushStoredUpdate({
      update_id: 10,
      message: { message_id: 50, chat: { id: 2001, type: 'private' }, from: { id: 2001, first_name: 'Alice' }, text: '只发一次' },
    });
    await waitFor(async () => (await ctl.calls()).length === 1);

    // 缺陷2：两次 502 后第 3 次成功，且中间经历重启
    tg.queueSendFailures([502, 502]);
    await rt1.handleEvents([
      { id: 'tg-502-ev', kind: 'turn.ended', owned: true, startedBy: '2001', conversationId: 'conv-new-tg', body: '重试后送达' },
    ], BASE_CTX);
    await new Promise((r) => setTimeout(r, 30));
    rt1.stop();

    const offsetsBeforeRestart = tg.getUpdatesOffsets.length;
    const rt2 = createTelegramRuntime({
      token,
      apiBase: tg.baseUrl,
      dataDir,
      agrctlEnv: ctl.env,
      pollTimeoutSec: 1,
      backoffBaseMs: 20,
      deliveryBackoffBaseMs: 20,
      deliveryBackoffMaxMs: 60,
      stderr: stderrStream,
    });
    try {
      rt2.startPolling();
      await waitFor(() => tg.getUpdatesOffsets.length > offsetsBeforeRestart);
      assert.equal(tg.getUpdatesOffsets[offsetsBeforeRestart], 11);
      await waitFor(() => tg.sentMessages.some((m) => m.text.includes('重试后送达')));
      assert.equal(tg.sentMessages.filter((m) => m.text.includes('重试后送达')).length, 1);
      assert.equal((await ctl.calls()).length, 1, '重启后不得重复向 agent 发送同一条消息');

      // 缺陷4：can.approve=false / can.reply=false 时 session.waiting 不带按钮且提示去 Agentre 处理
      const noPermCtx = { ...BASE_CTX, can: { reply: false, approve: false, create: false } };
      const beforeCount = tg.sentMessages.length;
      await rt2.handleEvents([
        {
          id: 'tg-no-approve',
          kind: 'session.waiting',
          conversationId: 'conv-1',
          title: '审批测试',
          pending: { requestId: 'r1', type: 'approval', tool: 'bash', summary: 'rm -rf' },
        },
        {
          id: 'tg-no-reply',
          kind: 'session.waiting',
          conversationId: 'conv-1',
          title: '提问测试',
          pending: { requestId: 'r2', type: 'question', summary: '选哪个', options: ['A', 'B'] },
        },
      ], noPermCtx);
      await waitFor(() => tg.sentMessages.length >= beforeCount + 2);
      const mApprove = tg.sentMessages[beforeCount];
      const mQuestion = tg.sentMessages[beforeCount + 1];
      assert.equal(mApprove.reply_markup, undefined);
      assert.match(mApprove.text, /Agentre/);
      assert.equal(mQuestion.reply_markup, undefined);
      assert.match(mQuestion.text, /Agentre/);
    } finally {
      rt2.stop();
    }
  } finally {
    rt1.stop();
    await tg.close();
    await ctl.cleanup();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
