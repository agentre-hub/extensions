import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  createLogger,
  createStateStore,
  createBridge,
  splitMessage,
  formatEventText,
} from '../bridge.ts';
import type { ChoiceMenu, Peer, PendingEntry, Permissions } from '../bridge.ts';
import { AgrctlError } from '../agrctl.ts';
import type { AgrctlReply } from '../agrctl.ts';
import { HttpError } from '../errors.ts';
import type { AgentreEvent } from '../events.ts';
import { last, waitFor } from './support.ts';

/** 传给 agrctl 各命令的参数。 */
interface CtlParams {
  code?: string;
  as?: string;
  name?: string;
  agent?: string;
  session?: string;
  requestId?: string;
  text?: string;
  allow?: boolean;
  deny?: boolean;
}

interface HarnessOptions {
  ctlHandler?: (op: string, params: CtlParams) => Promise<AgrctlReply>;
  sendNotifHandler?: (peer: Peer, event: AgentreEvent) => Promise<void>;
  sendAnswerHandler?: () => Promise<void>;
  deliveryBackoffBaseMs?: number;
  deliveryBackoffMaxMs?: number;
  deliveryMaxAgeMs?: number;
}

type TypingInfo = { chatId: string; conversationId: string };

function makeHarness(dir: string, { ctlHandler, sendNotifHandler, sendAnswerHandler, deliveryBackoffBaseMs = 15, deliveryBackoffMaxMs = 60, deliveryMaxAgeMs }: HarnessOptions = {}) {
  const store = createStateStore(dir);
  const sentTexts: { chatId: string; text: string; replyTo?: string | number; messageId: string }[] = [];
  const sentNotifs: { peer: Peer; event: AgentreEvent; shortId: string | null; meta: { can: Permissions }; messageId: string }[] = [];
  const sentAnswers: { peer: Peer; event: AgentreEvent; messageId: string }[] = [];
  const sentChoices: (ChoiceMenu & { chatId: string; messageId: string })[] = [];
  const updatedPendings: { pending: PendingEntry | null; statusText: string }[] = [];
  const typingEvents: ['start' | 'stop', TypingInfo][] = [];
  const logStream = new PassThrough();
  let logBuf = '';
  logStream.setEncoding('utf8');
  logStream.on('data', (c) => { logBuf += c; });
  let msgSeq = 1;
  const ctlCalls: [string, CtlParams][] = [];

  const fakeAgrctl = {
    async bind(p: CtlParams) {
      ctlCalls.push(['bind', p]);
      if (ctlHandler) return ctlHandler('bind', p);
      return { state: 'claimed' };
    },
    async sendNew(p: CtlParams) {
      ctlCalls.push(['sendNew', p]);
      if (ctlHandler) return ctlHandler('sendNew', p);
      return { conversationId: `conv-new-${ctlCalls.length}` };
    },
    async sendSession(p: CtlParams) {
      ctlCalls.push(['sendSession', p]);
      if (ctlHandler) return ctlHandler('sendSession', p);
      return { conversationId: p.session };
    },
    async answer(p: CtlParams) {
      ctlCalls.push(['answer', p]);
      if (ctlHandler) return ctlHandler('answer', p);
      return { ok: true };
    },
    async stop(p: CtlParams) {
      ctlCalls.push(['stop', p]);
      if (ctlHandler) return ctlHandler('stop', p);
      return { stopped: true, running: true };
    },
  };

  const bridge = createBridge({
    agrctl: fakeAgrctl,
    store,
    logger: createLogger({ prefix: 'test', stream: logStream }),
    deliveryBackoffBaseMs,
    deliveryBackoffMaxMs,
    deliveryMaxAgeMs,
    adapter: {
      async sendNotification(peer, event, shortId, meta) {
        if (sendNotifHandler) await sendNotifHandler(peer, event);
        const messageId = `m-${msgSeq++}`;
        sentNotifs.push({ peer, event, shortId, meta, messageId });
        return { messageId };
      },
      async sendAnswer(peer, event) {
        if (sendAnswerHandler) await sendAnswerHandler();
        const messageId = `m-${msgSeq++}`;
        sentAnswers.push({ peer, event, messageId });
        return { messageId };
      },
      async sendText(chatId, text, replyTo) {
        const messageId = `m-${msgSeq++}`;
        sentTexts.push({ chatId, text, replyTo, messageId });
        return { messageId };
      },
      async sendChoices(chatId, payload) {
        const messageId = `m-${msgSeq++}`;
        sentChoices.push({ chatId, ...payload, messageId });
        return { messageId };
      },
      async updatePendingMessage(pending, statusText) {
        updatedPendings.push({ pending, statusText });
      },
      startTyping(info) {
        typingEvents.push(['start', info]);
      },
      stopTyping(info) {
        typingEvents.push(['stop', info]);
      },
    },
  });

  return {
    store,
    bridge,
    ctlCalls,
    sentTexts,
    sentNotifs,
    sentAnswers,
    sentChoices,
    updatedPendings,
    typingEvents,
    get logs() { return logBuf; },
  };
}

const DEFAULT_CTX = {
  people: [{ externalId: 'u1', name: 'Alice' }],
  agents: [
    { syncId: 'ag-claude', name: 'Claude' },
    { syncId: 'ag-claude-code', name: 'Claude Code' },
  ],
  defaultAgent: { syncId: 'ag-claude-code', name: 'Claude Code' },
  can: { reply: true, approve: true, create: true },
};

test('createLogger 遮盖全部密钥，不泄漏到 stderr', () => {
  const out = new PassThrough();
  let captured = '';
  out.setEncoding('utf8');
  out.on('data', (c) => { captured += c; });

  const logger = createLogger({
    prefix: 'telegram',
    secrets: ['SUPER_SECRET_TOKEN_999', 'APP_SECRET_XYZ'],
    stream: out,
  });
  logger.error('请求失败 https://api.telegram.org/botSUPER_SECRET_TOKEN_999/getUpdates APP_SECRET_XYZ');

  assert.equal(captured.includes('SUPER_SECRET_TOKEN_999'), false);
  assert.equal(captured.includes('APP_SECRET_XYZ'), false);
  assert.match(captured, /\*\*\*/);
});

test('splitMessage 在 4096 处安全切分且不拆断代理对', () => {
  const emoji = '😀';
  const long = emoji.repeat(2100);
  const parts = splitMessage(long, 4096);
  assert.equal(parts.length, 2);
  assert.ok(parts[0].length <= 4096);
  assert.equal(parts.join(''), long);
  for (const p of parts) {
    assert.equal(p.isWellFormed(), true);
  }
});

test('createStateStore 持久化去重标识且最多保留 1000 条', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-store-'));
  try {
    const store1 = createStateStore(dir);
    for (let i = 0; i < 1005; i++) {
      store1.markEventSeen(`evt-${i}`);
    }
    assert.equal(store1.hasSeenEvent('evt-0'), false);
    assert.equal(store1.hasSeenEvent('evt-4'), false);
    assert.equal(store1.hasSeenEvent('evt-5'), true);
    assert.equal(store1.hasSeenEvent('evt-1004'), true);

    const store2 = createStateStore(dir);
    assert.equal(store2.hasSeenEvent('evt-1004'), true);
    assert.equal(store2.hasSeenEvent('evt-0'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('安全：未确认或已解绑的人绝不收到通知，仅 context.people 是权威名单且持久化', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-sec-'));
  try {
    const h = makeHarness(dir);

    // 1. 收到 6 位绑定码后仅记录地址，尚未在 context.people 中确认
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '123456', isPrivate: true,
    });
    assert.match(last(h.sentTexts).text, /已提交绑定/);

    // 2. 首次 envelope 到来前（或 context.people 为空时），绝不给 u1 发任何通知
    await h.bridge.handleEvents([
      { id: 'ev-before-confirm', kind: 'turn.ended', conversationId: 'conv-1', title: '机密', body: 'secret' },
    ]);
    assert.equal(h.sentNotifs.length, 0);

    await h.bridge.handleEvents(
      [{ id: 'ev-empty-people', kind: 'turn.ended', conversationId: 'conv-1', title: '机密', body: 'secret' }],
      { people: [], agents: [], defaultAgent: null, can: { reply: true, approve: true, create: false } },
    );
    assert.equal(h.sentNotifs.length, 0);

    // 3. 宿主确认后推送 context.people 包含 u1 → 可以收到通知
    await h.bridge.handleEvents(
      [{ id: 'ev-after-confirm', kind: 'turn.ended', conversationId: 'conv-1', title: '公开', body: 'ok' }],
      DEFAULT_CTX,
    );
    assert.equal(h.sentNotifs.length, 1);
    assert.equal(h.sentNotifs[0].peer.externalId, 'u1');

    // 4. 重启后从 PLUGIN_DATA 恢复 context.people
    const h2 = makeHarness(dir);
    await h2.bridge.handleEvents([
      { id: 'ev-after-restart', kind: 'turn.ended', conversationId: 'conv-1', title: '重启后', body: 'ok' },
    ]);
    assert.equal(h2.sentNotifs.length, 1);

    // 5. 宿主解除绑定（空 events 推新 context）→ 立即停发
    await h2.bridge.handleEvents([], { ...DEFAULT_CTX, people: [] });
    await h2.bridge.handleEvents(
      [{ id: 'ev-after-unbind', kind: 'turn.ended', conversationId: 'conv-1', title: '解绑后', body: 'no' }],
      { ...DEFAULT_CTX, people: [] },
    );
    assert.equal(h2.sentNotifs.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('当前会话：直接发消息用 defaultAgent 开新会话，其他会话通知不覆盖当前会话，回复通知切换当前会话', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-session-'));
  try {
    const h = makeHarness(dir);
    await h.bridge.handleEvents([], DEFAULT_CTX);

    // 1. 尚无当前会话，直接发消息 → 用 defaultAgent.syncId 开新会话，不回「已发送到会话」
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '帮我查日志', messageId: 'um-1', isPrivate: true,
    });
    assert.equal(last(h.ctlCalls)[0], 'sendNew');
    assert.equal(last(h.ctlCalls)[1].agent, 'ag-claude-code');
    assert.equal(h.sentTexts.length, 0);
    assert.equal(h.typingEvents[0][0], 'start');

    const firstConvId = h.store.getCurrentSession('c1')?.conversationId;
    assert.ok(firstConvId);

    // 2. 其他会话的通知到达，绝不覆盖当前会话
    await h.bridge.handleEvents(
      [{ id: 'ev-other', kind: 'turn.ended', conversationId: 'conv-other', title: '其他会话', body: 'done' }],
      DEFAULT_CTX,
    );
    assert.equal(h.store.getCurrentSession('c1')?.conversationId, firstConvId);
    assert.match(formatEventText(h.sentNotifs[0].event), /其他会话/);

    // 3. 继续发普通消息，仍然发到原当前会话
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '继续分析', messageId: 'um-2', isPrivate: true,
    });
    assert.equal(last(h.ctlCalls)[0], 'sendSession');
    assert.equal(last(h.ctlCalls)[1].session, firstConvId);
    assert.equal(h.sentTexts.length, 0);

    // 4. 回复其他会话的通知 → 路由到 conv-other 并将其设为当前会话
    const otherMsgId = h.sentNotifs[0].messageId;
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '跟进这个', replyToMessageId: otherMsgId, isPrivate: true,
    });
    assert.equal(last(h.ctlCalls)[0], 'sendSession');
    assert.equal(last(h.ctlCalls)[1].session, 'conv-other');
    assert.equal(h.store.getCurrentSession('c1')?.conversationId, 'conv-other');

    // 5. 未开启开新会话权限时，说明如何在设置中打开
    const hNoCreate = makeHarness(dir + '-nc');
    await hNoCreate.bridge.handleEvents([], { ...DEFAULT_CTX, can: { reply: true, approve: true, create: false } });
    await hNoCreate.bridge.handleIncomingMessage({
      chatId: 'c2', externalId: 'u1', displayName: 'Alice', text: '你好', isPrivate: true,
    });
    assert.equal(hNoCreate.ctlCalls.length, 0);
    assert.match(last(hNoCreate.sentTexts).text, /开新会话/);
    assert.match(last(hNoCreate.sentTexts).text, /通知与回复/);
    await fs.rm(dir + '-nc', { recursive: true, force: true });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('命令：/new 最长匹配含空格 agent、/new 无正文清空重开、/agents、/sessions（最近10条且标记当前）、/stop、/help、/start', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-cmds-'));
  try {
    const h = makeHarness(dir);
    await h.bridge.handleEvents([], DEFAULT_CTX);

    // /start 和 /help
    await h.bridge.handleIncomingMessage({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '/start', isPrivate: true });
    assert.match(last(h.sentTexts).text, /\/new/);
    await h.bridge.handleIncomingMessage({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '/help', isPrivate: true });
    assert.match(last(h.sentTexts).text, /\/sessions/);

    // /new Claude Code 写测试 → 最长匹配 Claude Code（而非 Claude）
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '/new Claude Code 写测试', isPrivate: true,
    });
    assert.equal(last(h.ctlCalls)[0], 'sendNew');
    assert.equal(last(h.ctlCalls)[1].agent, 'ag-claude-code');
    assert.equal(last(h.ctlCalls)[1].text, '写测试');

    // /new 不带正文 → 清空当前会话，下一条消息开新会话
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '/new Claude', isPrivate: true,
    });
    assert.equal(h.store.getCurrentSession('c1'), null);
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '第一句', isPrivate: true,
    });
    assert.equal(last(h.ctlCalls)[0], 'sendNew');
    assert.equal(last(h.ctlCalls)[1].agent, 'ag-claude');

    // /agents → 弹出选项，点击按钮选中
    await h.bridge.handleIncomingMessage({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '/agents', isPrivate: true });
    const agMenu = last(h.sentChoices);
    assert.equal(agMenu.kind, 'agents');
    assert.equal(agMenu.choices.length, 2);
    const pickAg = await h.bridge.handleAction({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', shortId: agMenu.choices[0].shortId, action: 'select_agent',
    });
    assert.equal(pickAg.ok, true);
    assert.equal(h.store.getCurrentSession('c1'), null);

    // 推入 12 个已知会话，/sessions 只显示最近 10 个，且标记当前会话
    const evs = [];
    for (let i = 1; i <= 12; i++) {
      evs.push({ id: `ev-s-${i}`, kind: 'turn.ended', conversationId: `conv-${i}`, title: `会话${i}`, body: 'ok' });
    }
    await h.bridge.handleEvents(evs, DEFAULT_CTX);
    h.store.setCurrentSession('c1', { conversationId: 'conv-12', title: '会话12', agentName: 'Claude' });

    await h.bridge.handleIncomingMessage({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '/sessions', isPrivate: true });
    const sessMenu = last(h.sentChoices);
    assert.equal(sessMenu.kind, 'sessions');
    assert.equal(sessMenu.choices.length, 10);
    const currentChoice = sessMenu.choices.find((c) => c.marked);
    assert.ok(currentChoice);
    assert.match(currentChoice.label, /会话12/);

    // 点击切换到另一个会话
    const otherChoice = sessMenu.choices.find((c) => !c.marked);
    assert.ok(otherChoice);
    const pickSess = await h.bridge.handleAction({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', shortId: otherChoice.shortId, action: 'select_session',
    });
    assert.equal(pickSess.ok, true);
    assert.equal(h.store.getCurrentSession('c1')?.conversationId, otherChoice.id);

    // /stop 调用 agrctl.stop 并停止 typing
    await h.bridge.handleIncomingMessage({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '/stop', isPrivate: true });
    assert.equal(last(h.ctlCalls)[0], 'stop');
    assert.equal(last(h.ctlCalls)[1].session, otherChoice.id);
    assert.equal(last(h.typingEvents)[0], 'stop');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('owned 会话回答仅发给发起聊天且不带框架，同时停止 typing；非支持内容给出简短中文提示', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-owned-'));
  try {
    const h = makeHarness(dir);
    const twoPeopleCtx = {
      ...DEFAULT_CTX,
      people: [
        { externalId: 'u1', name: 'Alice' },
        { externalId: 'u2', name: 'Bob' },
      ],
    };
    h.store.rememberPeer('u1', 'c1', 'Alice');
    h.store.rememberPeer('u2', 'c2', 'Bob');
    await h.bridge.handleEvents([], twoPeopleCtx);

    // u1 发起新会话
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '解释一下闭包', isPrivate: true,
    });
    const convId = h.store.getCurrentSession('c1')?.conversationId;

    // owned turn.ended 只发给 c1（u1），走 sendAnswer（无【回合已完成】框架），不发给 u2，且触发 stopTyping
    await h.bridge.handleEvents(
      [{ id: 'ev-owned-1', kind: 'turn.ended', owned: true, conversationId: convId, title: '闭包', body: '**闭包**是函数与词法环境的组合。' }],
      twoPeopleCtx,
    );
    assert.equal(h.sentAnswers.length, 1);
    assert.equal(h.sentAnswers[0].peer.chatId, 'c1');
    assert.equal(h.sentNotifs.length, 0);
    assert.equal(last(h.typingEvents)[0], 'stop');

    // 不支持的内容（图片/语音/文件/贴纸）
    await h.bridge.handleUnsupportedContent({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', isPrivate: true });
    assert.match(last(h.sentTexts).text, /暂不支持/);

    // 未绑定用户发不支持内容 → 尚未绑定
    await h.bridge.handleUnsupportedContent({ chatId: 'c9', externalId: 'u9', displayName: 'Anon', isPrivate: true });
    assert.match(last(h.sentTexts).text, /尚未绑定/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('并发串行化：无会话时快速连发两条消息只开一个会话，第二条进入同一会话', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-serial-'));
  try {
    let releaseFirst = () => {};
    const firstHold = new Promise<void>((r) => { releaseFirst = r; });
    const h = makeHarness(dir, {
      ctlHandler: async (op, p) => {
        if (op === 'sendNew') {
          await firstHold;
          return { conversationId: 'conv-single' };
        }
        return { conversationId: p.session };
      },
    });
    await h.bridge.handleEvents([], DEFAULT_CTX);

    const p1 = h.bridge.handleIncomingMessage({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '第一条', isPrivate: true });
    const p2 = h.bridge.handleIncomingMessage({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '第二条', isPrivate: true });
    releaseFirst();
    await Promise.all([p1, p2]);

    assert.equal(h.ctlCalls.length, 2);
    assert.equal(h.ctlCalls[0][0], 'sendNew');
    assert.equal(h.ctlCalls[1][0], 'sendSession');
    assert.equal(h.ctlCalls[1][1].session, 'conv-single');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('agrctl 错误码映射为清晰中文提示：not_bound / not_allowed / agent_not_allowed / busy / offline', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-errs-'));
  try {
    let errToThrow: Error | null = null;
    const h = makeHarness(dir, {
      ctlHandler: async () => {
        if (errToThrow) { const e = errToThrow; errToThrow = null; throw e; }
        return { conversationId: 'conv-1' };
      },
    });
    await h.bridge.handleEvents([], DEFAULT_CTX);

    const cases: [string, RegExp][] = [
      ['not_allowed', /未开启|权限/],
      ['agent_not_allowed', /Agent|允许/],
      ['busy', /3/],
      ['offline', /离线/],
      ['not_bound', /尚未绑定/],
    ];

    for (const [code, pattern] of cases) {
      await h.bridge.handleEvents([], DEFAULT_CTX);
      errToThrow = new AgrctlError(code, { exitCode: code === 'not_bound' ? 3 : 1, code });
      await h.bridge.handleIncomingMessage({ chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '试试', isPrivate: true });
      assert.match(last(h.sentTexts).text, pattern, `错误码 ${code} 映射不符合预期`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('缺陷5：normalizeContext 缺失 can.reply / can.approve / can.create 时默认均为 false', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-ctx-default-'));
  try {
    const store = createStateStore(dir);
    store.setContext({ people: [{ externalId: 'u1', name: 'Alice' }], agents: [] });
    assert.deepEqual(store.getContext()?.can, { reply: false, approve: false, create: false });

    store.setContext({ people: [], agents: [], can: {} });
    assert.deepEqual(store.getContext()?.can, { reply: false, approve: false, create: false });

    store.setContext({ people: [], agents: [], can: { reply: true } });
    assert.deepEqual(store.getContext()?.can, { reply: true, approve: false, create: false });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('缺陷4：can.approve=false 时审批无按钮且提示在 Agentre 处理；can.reply=false 时提问同上', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-perm-btn-'));
  try {
    const h = makeHarness(dir);
    h.store.rememberPeer('u1', 'c1', 'Alice');
    const noPermCtx = {
      ...DEFAULT_CTX,
      can: { reply: false, approve: false, create: false },
    };

    await h.bridge.handleEvents([
      {
        id: 'ev-wait-approve',
        kind: 'session.waiting',
        conversationId: 'conv-1',
        title: '发布',
        pending: { requestId: 'r-1', type: 'approval', tool: 'bash', summary: 'deploy' },
      },
      {
        id: 'ev-wait-question',
        kind: 'session.waiting',
        conversationId: 'conv-1',
        title: '发布',
        pending: { requestId: 'r-2', type: 'question', summary: '选哪个环境？', options: ['staging', 'prod'] },
      },
    ], noPermCtx);

    await waitFor(() => h.sentNotifs.length === 2);
    assert.equal(h.sentNotifs[0].shortId, null);
    assert.equal(h.sentNotifs[1].shortId, null);
    const approveText = formatEventText(h.sentNotifs[0].event, { can: noPermCtx.can });
    const questionText = formatEventText(h.sentNotifs[1].event, { can: noPermCtx.can });
    assert.match(approveText, /Agentre/);
    assert.match(questionText, /Agentre/);
    assert.equal(questionText.includes('请点击下方选项'), false);
    assert.equal(questionText.includes('请直接回复本条消息'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('缺陷1：快回合 turn.ended 先于 agrctl send 返回到达，回答送达一次且不残留 typing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-fast-turn-'));
  try {
    let releaseSend = () => {};
    const sendGate = new Promise<void>((r) => { releaseSend = r; });
    const h = makeHarness(dir, {
      ctlHandler: async (op) => {
        if (op === 'sendNew') {
          await sendGate;
          return { conversationId: 'conv-fast-1' };
        }
        return { ok: true };
      },
    });
    h.store.rememberPeer('u1', 'c1', 'Alice');
    await h.bridge.handleEvents([], DEFAULT_CTX);

    const msgPromise = h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '1+1=?', messageId: 'um-fast', isPrivate: true,
    });
    await waitFor(() => h.ctlCalls.length === 1);

    // sendNew 尚未返回时，宿主已推送 owned turn.ended（带 startedBy）
    await h.bridge.handleEvents([
      {
        id: 'ev-fast-1',
        kind: 'turn.ended',
        owned: true,
        startedBy: 'u1',
        conversationId: 'conv-fast-1',
        title: '快回合',
        body: '等于 2',
      },
    ], DEFAULT_CTX);

    await waitFor(() => h.sentAnswers.length === 1);
    assert.equal(h.sentAnswers[0].peer.chatId, 'c1');
    assert.equal(h.sentAnswers[0].event.body, '等于 2');
    assert.equal(last(h.typingEvents)[0], 'stop');

    // 现在 sendNew 才返回，绝不能重新启动 typing
    const typingCountAfterStop = h.typingEvents.length;
    releaseSend();
    await msgPromise;
    const startsAfterStop = h.typingEvents.slice(typingCountAfterStop).filter(([kind]) => kind === 'start');
    assert.equal(startsAfterStop.length, 0, 'send 返回后不得对已结束回合重新开启 typing');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('缺陷1：切换到非本插件发起的会话，其 owned turn.ended 按 startedBy 仅发给该聊天', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-startedby-'));
  try {
    const h = makeHarness(dir);
    const twoPeopleCtx = {
      ...DEFAULT_CTX,
      people: [
        { externalId: 'u1', name: 'Alice' },
        { externalId: 'u2', name: 'Bob' },
      ],
    };
    h.store.rememberPeer('u1', 'c1', 'Alice');
    h.store.rememberPeer('u2', 'c2', 'Bob');
    await h.bridge.handleEvents([], twoPeopleCtx);

    // c1 切换到桌面端发起的会话（不在 ownedSessions 中）
    h.store.setCurrentSession('c1', { conversationId: 'conv-desktop-99', title: '桌面会话', agentName: 'Claude' });
    await h.bridge.handleIncomingMessage({
      chatId: 'c1', externalId: 'u1', displayName: 'Alice', text: '继续聊', isPrivate: true,
    });

    await h.bridge.handleEvents([
      {
        id: 'ev-desktop-owned',
        kind: 'turn.ended',
        owned: true,
        startedBy: 'u1',
        conversationId: 'conv-desktop-99',
        title: '桌面会话',
        body: '这是回答',
      },
    ], twoPeopleCtx);

    await waitFor(() => h.sentAnswers.length === 1);
    assert.equal(h.sentAnswers[0].peer.chatId, 'c1');
    assert.equal(h.sentAnswers[0].peer.externalId, 'u1');
    assert.equal(h.sentNotifs.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('缺陷2：502 重试与重启恢复队列、4xx 丢弃并记一条日志、解绑用户跳过发送', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-retry-'));
  try {
    let attempts = 0;
    const h1 = makeHarness(dir, {
      sendAnswerHandler: async () => {
        attempts += 1;
        if (attempts <= 2) {
          throw new HttpError('Bad Gateway', { status: 502 });
        }
      },
    });
    h1.store.rememberPeer('u1', 'c1', 'Alice');
    await h1.bridge.handleEvents([], DEFAULT_CTX);

    // 第一次尝试失败（502），重启后继续重试直到第 3 次成功
    const res = await h1.bridge.handleEvents([
      { id: 'ev-retry-1', kind: 'turn.ended', owned: true, startedBy: 'u1', conversationId: 'conv-r', body: '终将送达' },
    ], DEFAULT_CTX);
    assert.deepEqual(res.accepted, ['ev-retry-1']);

    await waitFor(() => attempts >= 1);
    h1.bridge.stop?.();

    const h2 = makeHarness(dir, {
      sendAnswerHandler: async () => {
        attempts += 1;
        if (attempts <= 2) {
          throw new HttpError('Bad Gateway', { status: 502 });
        }
      },
    });
    await waitFor(() => h2.sentAnswers.length === 1);
    assert.equal(attempts, 3);
    assert.equal(h2.sentAnswers[0].event.body, '终将送达');

    // 永久 4xx（如 403 被拉黑）丢弃并只记一条日志，不阻塞后续消息
    let notifCalls = 0;
    h2.bridge.stop?.();
    const h3 = makeHarness(dir, {
      sendNotifHandler: async (_peer, ev) => {
        notifCalls += 1;
        if (ev.id === 'ev-403') {
          throw new HttpError('Forbidden: bot was blocked by the user', { status: 403 });
        }
      },
    });
    await h3.bridge.handleEvents([
      { id: 'ev-403', kind: 'turn.ended', conversationId: 'conv-x', title: '被拉黑' },
      { id: 'ev-after-403', kind: 'turn.ended', conversationId: 'conv-x', title: '下一条' },
    ], DEFAULT_CTX);
    await waitFor(() => h3.sentNotifs.length === 1);
    assert.equal(h3.sentNotifs[0].event.id, 'ev-after-403');
    assert.equal(notifCalls, 2);
    const logLines403 = h3.logs.split('\n').filter((l) => l.includes('ev-403'));
    assert.equal(logLines403.length, 1);
    h3.bridge.stop?.();

    // 排队期间被从 context.people 移除的用户，发送时跳过
    let failFirst = true;
    const h4 = makeHarness(dir, {
      sendNotifHandler: async () => {
        if (failFirst) {
          failFirst = false;
          const err = new Error('network down');
          throw err;
        }
      },
    });
    await h4.bridge.handleEvents([
      { id: 'ev-unbind-queued', kind: 'turn.ended', conversationId: 'conv-u', title: '解绑前入队' },
    ], DEFAULT_CTX);
    await waitFor(() => !failFirst);
    // 重试前将 u1 从 context.people 移除
    await h4.bridge.handleEvents([], { ...DEFAULT_CTX, people: [] });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h4.sentNotifs.length, 0);
    assert.equal(h4.store.listQueuedChats().length, 0);
    h4.bridge.stop?.();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
