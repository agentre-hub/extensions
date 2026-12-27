// 飞书长连接（WebSocket + pbbp2）与 OpenAPI 客户端实现。

import { createAgrctl } from '../../lib/agrctl.ts';
import {
  createBridge,
  createLogger,
  createStateStore,
  formatEventText,
  splitMessage,
} from '../../lib/bridge.ts';
import type { BridgeOptions, ChoiceMenu, Id, SentMessage, SessionRef } from '../../lib/bridge.ts';
import { errorInfo, HttpError } from '../../lib/errors.ts';
import type { AgentreEvent } from '../../lib/events.ts';
import { markdownToFeishuCard } from '../../lib/markdown.ts';
import {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  createFragmentAssembler,
  decodeFrame,
  encodeFrame,
  headersToMap,
} from './pbbp2.ts';
import type { Frame } from './pbbp2.ts';

const DEFAULT_API_BASE = 'https://open.feishu.cn';
const FEISHU_TEXT_MAX_LEN = 4000;
const FEISHU_CARD_MD_MAX_LEN = 8000;
const CARD_ACK_BUDGET_MS = 2500;
const DEFAULT_REACTION_MAX_MS = 10 * 60 * 1000;
const TOKEN_EXPIRED_CODES = new Set<number | undefined>([99991663, 99991664, 99991668]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

interface CardText {
  tag: 'plain_text' | 'lark_md';
  content: string;
}

/** 按钮携带的值，点击后由飞书原样送回。 */
interface ActionValue {
  kind: 'a' | 'q' | 'ag' | 'ss';
  sid: string;
  act?: 'y' | 'n';
  idx?: number;
}

interface CardButton {
  tag: 'button';
  text: CardText;
  type: 'primary' | 'default' | 'danger';
  value: ActionValue;
}

type CardElement =
  | { tag: 'div'; text: CardText }
  | { tag: 'note'; elements: CardText[] }
  | { tag: 'action'; actions: CardButton[] }
  | { tag: 'markdown'; content: string };

interface Card {
  config: { wide_screen_mode: boolean };
  header?: { template: string; title: CardText };
  elements: CardElement[];
}

/** 按钮回调的 ACK 内容：提示与更新后的卡片。 */
interface CardActionReply {
  toast: { type: 'success' | 'info' | 'warning'; content: string };
  card?: { type: 'raw'; data: Card };
}

/** 长连接参数，单位为秒。 */
interface WsClientConfig {
  PingInterval?: number;
  ReconnectInterval?: number;
  ReconnectNonce?: number;
  ReconnectCount?: number;
}

interface WsEndpoint {
  URL: string;
  ClientConfig?: WsClientConfig;
}

/** 二进制帧的几种载体；文本帧没有 arrayBuffer 方法。 */
type SocketData = ArrayBuffer | ArrayBufferView | { arrayBuffer?: () => Promise<ArrayBuffer> } | null;

interface TokenReply {
  code?: number;
  msg?: string;
  tenant_access_token?: string;
  expire?: number;
}

interface OpenApiData {
  message_id?: string;
  reaction_id?: string;
}

interface OpenApiReply {
  code?: number;
  msg?: string;
  data?: OpenApiData;
}

interface ImMessage {
  message_id?: string;
  parent_id?: string;
  root_id?: string;
  chat_id?: string;
  chat_type?: string;
  message_type?: string;
  content?: string;
}

/** 长连接送来的事件：收到消息，或点击了卡片按钮。 */
interface EventEnvelope {
  header?: { event_type?: string };
  event?: {
    sender?: { sender_type?: string; sender_id?: { open_id?: string; user_id?: string } };
    message?: ImMessage;
    operator?: { open_id?: string; user_id?: string };
    context?: { open_chat_id?: string };
    action?: { value?: RawActionValue };
  };
}

type RawActionValue = Partial<Record<keyof ActionValue, unknown>> | null;

interface CardAction {
  shortId: string;
  action: 'select_agent' | 'select_session' | 'allow' | 'deny' | 'option';
  optionIndex?: number;
}

/** 获取长连接地址失败。 */
class WsEndpointError extends Error {
  retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

function isRetryable(err: unknown): boolean {
  return !(err instanceof WsEndpointError) || err.retryable;
}

function buildInteractiveCard(event: AgentreEvent | null, shortId: string, resolvedStatus = ''): Card {
  const pending = event?.pending;
  const isQuestion = pending?.type === 'question';
  const titleText = isQuestion ? '等待回答' : '等待审批';
  const template = resolvedStatus
    ? 'grey'
    : (isQuestion ? 'blue' : 'orange');

  const lines: string[] = [];
  if (event?.title) lines.push(`**会话**：${event.title}`);
  const meta: string[] = [];
  if (event?.agent?.name) meta.push(`Agent：${event.agent.name}`);
  if (event?.device?.name) meta.push(`设备：${event.device.name}`);
  if (meta.length > 0) lines.push(meta.join(' · '));
  if (pending?.tool) lines.push(`**工具**：${pending.tool}`);
  if (pending?.summary) lines.push(`**内容**：${pending.summary}`);
  if (event?.url) lines.push(`[打开会话](${event.url})`);

  const elements: CardElement[] = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: lines.join('\n') || formatEventText(event || {}),
      },
    },
  ];

  if (resolvedStatus) {
    elements.push({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: `状态：${resolvedStatus}` }],
    });
  } else if (shortId) {
    if (isQuestion && Array.isArray(pending?.options) && pending.options.length > 0) {
      elements.push({
        tag: 'action',
        actions: pending.options.map((opt, idx) => ({
          tag: 'button',
          text: { tag: 'plain_text', content: String(opt).slice(0, 40) },
          type: idx === 0 ? 'primary' : 'default',
          value: { kind: 'q', sid: shortId, idx },
        })),
      });
    } else if (!isQuestion) {
      elements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '允许一次' },
            type: 'primary',
            value: { kind: 'a', sid: shortId, act: 'y' },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '拒绝' },
            type: 'danger',
            value: { kind: 'a', sid: shortId, act: 'n' },
          },
        ],
      });
    }
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: resolvedStatus ? `${titleText}（${resolvedStatus}）` : titleText },
    },
    elements,
  };
}

function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) return 1000;
  const sec = Number(headerVal);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1000, 30000);
  return 1000;
}

function buildAnswerCard(markdownBody: string): Card {
  const content = markdownToFeishuCard(markdownBody || '').trim() || '（本轮无文本输出）';
  return {
    config: { wide_screen_mode: true },
    elements: [
      {
        tag: 'markdown',
        content,
      },
    ],
  };
}

function buildChoicesCard(
  title: string,
  prompt: string,
  kind: ChoiceMenu['kind'],
  choices: ChoiceMenu['choices'],
  selectedText = '',
): Card {
  const valueKind = kind === 'agents' ? 'ag' : 'ss';
  const elements: CardElement[] = [
    {
      tag: 'div',
      text: { tag: 'lark_md', content: selectedText || prompt },
    },
  ];
  if (!selectedText && Array.isArray(choices) && choices.length > 0) {
    elements.push({
      tag: 'action',
      actions: choices.map((c) => ({
        tag: 'button',
        text: { tag: 'plain_text', content: String(c.label).slice(0, 40) },
        type: c.marked ? 'primary' : 'default',
        value: { kind: valueKind, sid: c.shortId },
      })),
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      template: selectedText ? 'grey' : 'blue',
      title: { tag: 'plain_text', content: title || '请选择' },
    },
    elements,
  };
}

function parseActionValue(val: RawActionValue | undefined): CardAction | null {
  if (!val || typeof val !== 'object') return null;
  const sid = typeof val.sid === 'string' ? val.sid : '';
  if (!sid) return null;
  if (val.kind === 'ag') return { shortId: sid, action: 'select_agent' };
  if (val.kind === 'ss') return { shortId: sid, action: 'select_session' };
  if (val.kind === 'a') {
    if (val.act === 'y') return { shortId: sid, action: 'allow' };
    if (val.act === 'n') return { shortId: sid, action: 'deny' };
    return null;
  }
  if (val.kind === 'q') {
    const idx = Number(val.idx);
    if (!Number.isInteger(idx) || idx < 0) return null;
    return { shortId: sid, action: 'option', optionIndex: idx };
  }
  return null;
}

export interface FeishuRuntimeOptions {
  appId: string;
  appSecret: string;
  apiBase?: string;
  dataDir?: string;
  nodeMajor?: number;
  WebSocketImpl?: typeof WebSocket;
  reactionMaxMs?: number;
  deliveryBackoffBaseMs?: number;
  deliveryBackoffMaxMs?: number;
  deliveryMaxAgeMs?: number;
  stderr?: { write(chunk: string): unknown };
  agrctl?: BridgeOptions['agrctl'];
  agrctlEnv?: NodeJS.ProcessEnv;
}

/**
 * 创建飞书插件运行时。
 */
export function createFeishuRuntime(opts: FeishuRuntimeOptions) {
  const nodeMajor = opts.nodeMajor ?? Number(process.versions.node.split('.')[0]);
  const WebSocketImpl = 'WebSocketImpl' in opts ? opts.WebSocketImpl : globalThis.WebSocket;
  if (nodeMajor < 22 || typeof WebSocketImpl !== 'function') {
    throw new Error('飞书长连接插件需要 Node.js 22 或更高版本（内置 WebSocket 支持）。');
  }
  const WebSocketCtor: typeof WebSocket = WebSocketImpl;

  const appId = String(opts.appId || '').trim();
  const appSecret = String(opts.appSecret || '').trim();
  const apiBase = String(opts.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const dataDir = opts.dataDir || '';

  const logger = createLogger({
    prefix: 'feishu',
    secrets: [appSecret],
    stream: opts.stderr || process.stderr,
  });

  const store = createStateStore(dataDir);
  const agrctl = opts.agrctl || createAgrctl({ env: opts.agrctlEnv || process.env });
  const assembler = createFragmentAssembler();

  let tenantToken = '';
  let tokenExpiresAt = 0;

  let stopped = false;
  let ws: WebSocket | null = null;
  let serviceId = 0;
  let pingTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempts = 0;
  let wsConfig = {
    pingIntervalMs: 120000,
    reconnectIntervalMs: 120000,
    reconnectNonceMs: 30000,
    reconnectCount: -1,
  };

  // 记录某次按钮回调是否已通过 WS ACK 直接返回新卡片，避免重复 PATCH
  const ackedCardShortIds = new Set<string>();
  // 记录每个聊天当前挂在用户消息上的「正在处理」表情反应，便于回合结束后移除
  const reactionsByChat = new Map<string, {
    conversationId: string;
    userMessageId: string;
    /** 添加成功后的反应 ID，失败时为空字符串 */
    addPromise: Promise<string>;
    maxTimer: NodeJS.Timeout;
    removed: boolean;
  }>();
  const reactionMaxMs = opts.reactionMaxMs ?? DEFAULT_REACTION_MAX_MS;

  function applyClientConfig(cfg: WsClientConfig | null | undefined): void {
    if (!cfg || typeof cfg !== 'object') return;
    if (typeof cfg.PingInterval === 'number' && cfg.PingInterval > 0) {
      wsConfig.pingIntervalMs = Math.max(20, cfg.PingInterval * 1000);
    }
    if (typeof cfg.ReconnectInterval === 'number' && cfg.ReconnectInterval > 0) {
      wsConfig.reconnectIntervalMs = Math.max(20, cfg.ReconnectInterval * 1000);
    }
    if (typeof cfg.ReconnectNonce === 'number' && cfg.ReconnectNonce >= 0) {
      wsConfig.reconnectNonceMs = cfg.ReconnectNonce * 1000;
    }
    if (typeof cfg.ReconnectCount === 'number') {
      wsConfig.reconnectCount = cfg.ReconnectCount;
    }
  }

  async function fetchTenantAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && tenantToken && Date.now() < tokenExpiresAt - 60000) {
      return tenantToken;
    }
    const res = await fetch(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    const data: TokenReply = await res.json().catch(() => ({}));
    if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
      const msg = logger.redact(data.msg || `HTTP ${res.status}`);
      throw new Error(`获取飞书 tenant_access_token 失败（code=${data.code ?? res.status}）：${msg}`);
    }
    tenantToken = String(data.tenant_access_token);
    logger.addSecret(tenantToken);
    const expireSec = Number(data.expire || 7200);
    tokenExpiresAt = Date.now() + expireSec * 1000;
    return tenantToken;
  }

  async function callOpenApi(method: string, apiPath: string, body?: object): Promise<OpenApiData> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = await fetchTenantAccessToken(attempt > 0 && tenantToken === '');
      const res = await fetch(`${apiBase}${apiPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      if (res.status === 429) {
        const waitMs = parseRetryAfterMs(res.headers.get('retry-after'));
        if (attempt < 2) {
          logger.warn(`飞书 API ${apiPath} 触发 429 限流，等待 ${waitMs}ms 后重试`);
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw new HttpError(`飞书 API ${apiPath} 限流（429）`, { status: 429, retryAfterMs: waitMs });
      }

      const data: OpenApiReply = await res.json().catch(() => ({}));
      if ((res.status === 401 || TOKEN_EXPIRED_CODES.has(data.code)) && attempt < 2) {
        tenantToken = '';
        tokenExpiresAt = 0;
        continue;
      }

      if (!res.ok || (data.code !== undefined && data.code !== 0)) {
        const msg = logger.redact(data.msg || `HTTP ${res.status}`);
        const err = new HttpError(
          `飞书 API ${apiPath} 失败（code=${data.code ?? res.status}）：${msg}`,
          { status: res.status },
        );
        if (res.ok && data.code !== undefined && data.code !== 0) {
          err.permanent = true;
        }
        throw err;
      }
      return data.data || {};
    }
    throw new Error(`飞书 API ${apiPath} 重试次数耗尽`);
  }

  async function sendTextMessage(
    chatId: string,
    text: string,
    sessionForChunks: SessionRef | null = null,
  ): Promise<SentMessage | null> {
    const chunks = splitMessage(text, FEISHU_TEXT_MAX_LEN);
    let lastMsgId: string | null = null;
    for (const chunk of chunks) {
      const data = await callOpenApi('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
        receive_id: String(chatId),
        msg_type: 'text',
        content: JSON.stringify({ text: chunk }),
      });
      if (data.message_id) {
        lastMsgId = data.message_id;
        if (sessionForChunks) {
          store.mapMessageToSession(data.message_id, sessionForChunks);
        }
      }
    }
    return lastMsgId ? { messageId: lastMsgId } : null;
  }

  async function sendCardMessage(
    chatId: string,
    card: Card,
    sessionForChunks: SessionRef | null = null,
  ): Promise<SentMessage | null> {
    const data = await callOpenApi('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
      receive_id: String(chatId),
      msg_type: 'interactive',
      content: JSON.stringify(card),
    });
    if (data.message_id && sessionForChunks) {
      store.mapMessageToSession(data.message_id, sessionForChunks);
    }
    return data.message_id ? { messageId: data.message_id } : null;
  }

  function removeReactionEntry(chatKey: string): void {
    const entry = reactionsByChat.get(chatKey);
    if (!entry) return;
    reactionsByChat.delete(chatKey);
    clearTimeout(entry.maxTimer);
    entry.removed = true;
    // 等待添加反应的请求落定后再执行删除，避免快结束的回合留下残留表情
    entry.addPromise
      .then((reactionId) => {
        if (!reactionId) return;
        return callOpenApi(
          'DELETE',
          `/open-apis/im/v1/messages/${encodeURIComponent(entry.userMessageId)}/reactions/${encodeURIComponent(reactionId)}`,
        ).catch((err) => {
          logger.warn(`移除飞书消息反应失败：${errorInfo(err).message || err}`);
        });
      })
      .catch(() => {});
  }

  function startTyping({ chatId, conversationId, userMessageId }: {
    chatId: string;
    conversationId: string;
    userMessageId?: Id;
  }): void {
    if (!chatId || stopped) return;
    const key = String(chatId);
    const existing = reactionsByChat.get(key);
    if (existing) {
      if (conversationId) existing.conversationId = conversationId;
      // 同一用户消息不重复加表情
      if (!userMessageId || existing.userMessageId === String(userMessageId)) {
        return;
      }
      removeReactionEntry(key);
    }
    if (!userMessageId) return;

    const msgId = String(userMessageId);
    const addPromise = callOpenApi(
      'POST',
      `/open-apis/im/v1/messages/${encodeURIComponent(msgId)}/reactions`,
      { reaction_type: { emoji_type: 'Typing' } },
    )
      .then((data) => data?.reaction_id || '')
      .catch((err) => {
        logger.warn(`添加飞书消息反应失败：${errorInfo(err).message || err}`);
        return '';
      });

    const maxTimer = setTimeout(() => {
      removeReactionEntry(key);
    }, reactionMaxMs);
    if (typeof maxTimer.unref === 'function') maxTimer.unref();

    reactionsByChat.set(key, {
      conversationId: conversationId || '',
      userMessageId: msgId,
      addPromise,
      maxTimer,
      removed: false,
    });
  }

  function stopTyping({ chatId, conversationId }: { chatId: string; conversationId: string }): void {
    if (chatId) {
      removeReactionEntry(String(chatId));
    }
    if (conversationId) {
      for (const [key, entry] of [...reactionsByChat.entries()]) {
        if (entry.conversationId === conversationId) {
          removeReactionEntry(key);
        }
      }
    }
  }

  function stopAllReactions(): void {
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
        const isCardEvent =
          event.kind === 'session.waiting' &&
          event.pending &&
          (event.pending.type !== 'question' ||
            (Array.isArray(event.pending.options) && event.pending.options.length > 0));
        const sessionForChunks = event.conversationId
          ? { conversationId: event.conversationId, title: event.title, agentName: event.agent?.name }
          : null;
        if (isCardEvent && shortId) {
          const card = buildInteractiveCard(event, shortId);
          return sendCardMessage(peer.chatId, card, sessionForChunks);
        }
        return sendTextMessage(peer.chatId, formatEventText(event, { can: meta?.can }), sessionForChunks);
      },

      async sendAnswer(peer, event) {
        const sessionForChunks = event.conversationId
          ? { conversationId: event.conversationId, title: event.title, agentName: event.agent?.name }
          : null;
        const chunks = splitMessage(String(event.body || '').trim() || '（本轮无文本输出）', FEISHU_CARD_MD_MAX_LEN);
        let lastSent: SentMessage | null = null;
        for (const chunk of chunks) {
          lastSent = await sendCardMessage(peer.chatId, buildAnswerCard(chunk), sessionForChunks);
        }
        return lastSent;
      },

      async sendText(chatId, text) {
        return sendTextMessage(chatId, text);
      },

      async sendChoices(chatId, { kind, title, prompt, choices }) {
        const card = buildChoicesCard(title, prompt, kind, choices);
        return sendCardMessage(chatId, card);
      },

      async updatePendingMessage(pending, statusText) {
        if (!pending?.messageId) return;
        if (ackedCardShortIds.has(pending.shortId)) return;
        const card = buildInteractiveCard(pending.event, pending.shortId, statusText);
        await callOpenApi('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(pending.messageId)}`, {
          content: JSON.stringify(card),
        });
      },

      startTyping,
      stopTyping,
    },
  });

  function sendWsFrame(frame: Partial<Frame>): void {
    if (!ws || ws.readyState !== WebSocketCtor.OPEN) return;
    try {
      ws.send(encodeFrame(frame));
    } catch (err) {
      logger.warn(`发送飞书 WS 帧失败：${errorInfo(err).message || err}`);
    }
  }

  function sendDataAck(
    origFrame: Frame,
    statusCode: number,
    respDataObj: CardActionReply | null,
    startMs: number,
  ): void {
    const payloadObj: { code: number; data?: string } = { code: statusCode };
    if (respDataObj !== undefined && respDataObj !== null) {
      payloadObj.data = Buffer.from(JSON.stringify(respDataObj), 'utf8').toString('base64');
    }
    const bizRt = String(Math.max(0, Date.now() - startMs));
    sendWsFrame({
      SeqID: origFrame.SeqID,
      LogID: origFrame.LogID,
      service: origFrame.service,
      method: origFrame.method,
      headers: [...origFrame.headers, { key: 'biz_rt', value: bizRt }],
      payload_encoding: origFrame.payload_encoding,
      payload_type: origFrame.payload_type,
      payload: textEncoder.encode(JSON.stringify(payloadObj)),
      LogIDNew: origFrame.LogIDNew,
    });
  }

  function schedulePing(): void {
    if (pingTimer) clearTimeout(pingTimer);
    if (stopped) return;
    pingTimer = setTimeout(() => {
      pingTimer = null;
      if (stopped) return;
      if (ws && ws.readyState === WebSocketCtor.OPEN) {
        sendWsFrame({
          SeqID: 0n,
          LogID: 0n,
          service: serviceId,
          method: FRAME_METHOD_CONTROL,
          headers: [{ key: 'type', value: 'ping' }],
        });
      }
      schedulePing();
    }, wsConfig.pingIntervalMs);
    if (typeof pingTimer.unref === 'function') pingTimer.unref();
  }

  function handleControlFrame(frame: Frame): void {
    const headers = headersToMap(frame.headers);
    if (headers.type === 'pong' && frame.payload && frame.payload.length > 0) {
      try {
        const pongCfg = JSON.parse(textDecoder.decode(frame.payload)) as WsClientConfig | null;
        applyClientConfig(pongCfg);
      } catch (err) {
        logger.warn(`解析飞书 pong 配置失败：${errorInfo(err).message || err}`);
      }
    }
  }

  async function handleIncomingImMessage(envelope: EventEnvelope): Promise<void> {
    const ev = envelope.event;
    const msg = ev?.message;
    const sender = ev?.sender;
    if (!msg || !sender) return;
    if (sender.sender_type && sender.sender_type !== 'user') return;
    // 只处理单聊（p2p），忽略群聊
    if (msg.chat_type !== 'p2p') return;

    const openId = sender.sender_id?.open_id || sender.sender_id?.user_id || '';
    if (!openId) return;
    const chatId = String(msg.chat_id || '');

    if (msg.message_type !== 'text') {
      await bridge.handleUnsupportedContent({
        chatId,
        externalId: String(openId),
        displayName: String(sender.sender_id?.user_id || openId),
        isPrivate: true,
      });
      return;
    }

    let text = '';
    try {
      const parsed = JSON.parse(msg.content || '{}') as { text?: unknown };
      text = typeof parsed.text === 'string' ? parsed.text : '';
    } catch {
      return;
    }

    await bridge.handleIncomingMessage({
      chatId,
      externalId: String(openId),
      displayName: String(sender.sender_id?.user_id || openId),
      text,
      replyToMessageId: msg.parent_id || msg.root_id || undefined,
      messageId: msg.message_id || undefined,
      isPrivate: true,
    });
  }

  async function handleCardTrigger(origFrame: Frame, envelope: EventEnvelope, startMs: number): Promise<void> {
    const ev = envelope.event || {};
    const openId = ev.operator?.open_id || ev.operator?.user_id || '';
    const chatId = ev.context?.open_chat_id || '';
    const parsed = parseActionValue(ev.action?.value);
    if (!openId || !parsed) {
      sendDataAck(origFrame, 200, { toast: { type: 'warning', content: '无法识别的按钮操作' } }, startMs);
      return;
    }

    // 在 2.5s 预算内完成回调，直接通过 WS ACK 返回更新后的卡片与提示；超时则先回 200 事后 PATCH
    let acked = false;
    ackedCardShortIds.add(parsed.shortId);
    const actionPromise = bridge.handleAction({
      chatId,
      externalId: openId,
      displayName: openId,
      shortId: parsed.shortId,
      action: parsed.action,
      optionIndex: parsed.optionIndex,
    });

    let timer: NodeJS.Timeout | undefined;
    const budgetPromise = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), CARD_ACK_BUDGET_MS);
      if (typeof timer.unref === 'function') timer.unref();
    });

    const outcome = await Promise.race([actionPromise, budgetPromise]);
    clearTimeout(timer);

    if (outcome && 'timedOut' in outcome) {
      acked = true;
      ackedCardShortIds.delete(parsed.shortId);
      sendDataAck(origFrame, 200, { toast: { type: 'info', content: '正在处理，请稍候…' } }, startMs);
      actionPromise
        .then(async (res) => {
          if (res?.pending?.messageId) {
            const card = buildInteractiveCard(res.pending.event, res.pending.shortId, res.statusText);
            await callOpenApi('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(res.pending.messageId)}`, {
              content: JSON.stringify(card),
            }).catch(() => {});
          }
        })
        .catch(() => {});
      return;
    }

    if (!acked) {
      const resp: CardActionReply = {
        toast: {
          type: outcome.ok ? 'success' : 'info',
          content: outcome.statusText || (outcome.ok ? '已处理' : '操作失败'),
        },
      };
      if (outcome.pending && (outcome.ok || outcome.alreadyHandled)) {
        const statusLabel = outcome.pending.resultText || outcome.statusText;
        resp.card = {
          type: 'raw',
          data: buildInteractiveCard(outcome.pending.event, outcome.pending.shortId, statusLabel),
        };
      } else if (outcome.ok && (parsed.action === 'select_agent' || parsed.action === 'select_session')) {
        const title = parsed.action === 'select_agent' ? '选择 Agent' : '最近会话';
        resp.card = {
          type: 'raw',
          data: buildChoicesCard(title, '', parsed.action === 'select_agent' ? 'agents' : 'sessions', [], outcome.statusText),
        };
      }
      sendDataAck(origFrame, 200, resp, startMs);
      ackedCardShortIds.delete(parsed.shortId);
    }
  }

  async function handleDataFrame(frame: Frame): Promise<void> {
    const startMs = Date.now();
    const headers = headersToMap(frame.headers);
    const msgType = headers.type || '';
    if (msgType !== 'event' && msgType !== 'card') {
      return;
    }

    let merged: Uint8Array | null;
    try {
      merged = assembler.push({
        messageId: headers.message_id || String(frame.SeqID),
        sum: headers.sum ? Number(headers.sum) : 1,
        seq: headers.seq ? Number(headers.seq) : 0,
        data: frame.payload,
      });
    } catch (err) {
      logger.warn(`飞书分片重组失败：${errorInfo(err).message || err}`);
      return;
    }
    if (!merged) return;

    let envelope: EventEnvelope;
    try {
      envelope = JSON.parse(textDecoder.decode(merged)) as EventEnvelope;
    } catch (err) {
      logger.warn(`解析飞书事件 JSON 失败：${errorInfo(err).message || err}`);
      sendDataAck(frame, 500, null, startMs);
      return;
    }

    const eventType = envelope?.header?.event_type || '';
    if (eventType === 'card.action.trigger') {
      await handleCardTrigger(frame, envelope, startMs);
      return;
    }

    // 普通事件立即回 200 ACK，确保严格在 3 秒内确认，再异步处理业务逻辑
    sendDataAck(frame, 200, null, startMs);
    if (eventType === 'im.message.receive_v1') {
      handleIncomingImMessage(envelope).catch((err) => {
        logger.error(`处理飞书消息失败：${errorInfo(err).message || err}`);
      });
    }
  }

  async function fetchWsEndpoint(): Promise<WsEndpoint> {
    const res = await fetch(`${apiBase}/callback/ws/endpoint`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        locale: 'zh',
      },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
    });
    const data: { code?: number; msg?: string; data?: WsEndpoint } = await res.json().catch(() => ({}));
    if (!res.ok || data.code !== 0 || !data.data?.URL) {
      const msg = logger.redact(data.msg || `HTTP ${res.status}`);
      throw new WsEndpointError(
        `获取飞书长连接地址失败（code=${data.code ?? res.status}）：${msg}`,
        // 鉴权失败或禁用不重试
        data.code !== 403 && data.code !== 514,
      );
    }
    return data.data;
  }

  function scheduleReconnect(): void {
    if (stopped) return;
    if (reconnectTimer) return;
    if (wsConfig.reconnectCount >= 0 && reconnectAttempts >= wsConfig.reconnectCount) {
      logger.error(`飞书长连接重连次数已耗尽（${reconnectAttempts}）`);
      return;
    }
    const baseDelay = reconnectAttempts === 0
      ? Math.floor(Math.random() * wsConfig.reconnectNonceMs)
      : wsConfig.reconnectIntervalMs;
    const delayMs = Math.max(20, baseDelay);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectOnce().catch((err) => {
        logger.warn(`飞书长连接重连失败：${errorInfo(err).message || err}`);
        if (isRetryable(err)) scheduleReconnect();
      });
    }, delayMs);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  }

  async function connectOnce(): Promise<void> {
    if (stopped) return;
    const endpoint = await fetchWsEndpoint();
    if (stopped) return;

    applyClientConfig(endpoint.ClientConfig);
    try {
      const parsedUrl = new URL(endpoint.URL);
      serviceId = Number(parsedUrl.searchParams.get('service_id') || 0) || 0;
    } catch {
      serviceId = 0;
    }

    const socket = new WebSocketCtor(endpoint.URL);
    socket.binaryType = 'arraybuffer';
    ws = socket;

    await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const done = (fn: (arg?: Error) => void, arg?: Error) => {
        if (settled) return;
        settled = true;
        fn(arg);
      };

      socket.addEventListener('open', () => {
        if (stopped) {
          try { socket.close(); } catch { /* ignore */ }
          done(resolve);
          return;
        }
        reconnectAttempts = 0;
        schedulePing();
        done(resolve);
      });

      socket.addEventListener('message', async (ev: MessageEvent<SocketData>) => {
        try {
          let bytes: Uint8Array;
          if (ev.data instanceof ArrayBuffer) {
            bytes = new Uint8Array(ev.data);
          } else if (ArrayBuffer.isView(ev.data)) {
            bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
          } else if (ev.data && typeof ev.data.arrayBuffer === 'function') {
            bytes = new Uint8Array(await ev.data.arrayBuffer());
          } else {
            return;
          }
          const frame = decodeFrame(bytes);
          if (frame.method === FRAME_METHOD_CONTROL) {
            handleControlFrame(frame);
          } else if (frame.method === FRAME_METHOD_DATA) {
            await handleDataFrame(frame);
          }
        } catch (err) {
          logger.warn(`处理飞书 WS 帧异常：${errorInfo(err).message || err}`);
        }
      });

      socket.addEventListener('error', () => {
        if (!settled) {
          done(reject, new Error('飞书 WebSocket 握手失败'));
        }
      });

      socket.addEventListener('close', () => {
        if (pingTimer) {
          clearTimeout(pingTimer);
          pingTimer = null;
        }
        if (ws === socket) ws = null;
        if (!settled) {
          done(reject, new Error('飞书 WebSocket 连接关闭'));
        }
        if (!stopped) {
          scheduleReconnect();
        }
      });
    });
  }

  return {
    async start(): Promise<void> {
      stopped = false;
      try {
        await connectOnce();
      } catch (err) {
        logger.warn(`飞书长连接首次建连失败：${errorInfo(err).message || err}`);
        if (isRetryable(err)) {
          scheduleReconnect();
        }
      }
    },

    stop(): void {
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
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
    },

    handleEvents: (events: unknown, context?: unknown) => bridge.handleEvents(events, context),
    store,
  };
}
