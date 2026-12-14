// Telegram 机器人长轮询与 Bot API 适配层。

import { createAgrctl } from './lib/agrctl.mjs';
import {
  createBridge,
  createLogger,
  createStateStore,
  formatEventText,
  splitMessage,
} from './lib/bridge.mjs';
import { markdownToTelegramHtml } from './lib/markdown.mjs';

const DEFAULT_API_BASE = 'https://api.telegram.org';
const TELEGRAM_MAX_LEN = 4096;
const TELEGRAM_MD_CHUNK_LEN = 3500;
const DEFAULT_TYPING_INTERVAL_MS = 5000;
const DEFAULT_TYPING_MAX_MS = 10 * 60 * 1000;

const BOT_COMMANDS = [
  { command: 'new', description: '开启新对话（可指定 Agent）' },
  { command: 'agents', description: '选择要使用的 Agent' },
  { command: 'sessions', description: '查看并切换最近会话' },
  { command: 'stop', description: '停止当前会话的回合' },
  { command: 'help', description: '查看使用帮助' },
];

function formatUserDisplayName(from) {
  if (!from) return '';
  const full = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  if (full) return full;
  if (from.username) return `@${from.username}`;
  return String(from.id || '');
}

function buildInlineKeyboard(event, shortId) {
  const pending = event?.pending;
  if (!shortId || event?.kind !== 'session.waiting' || !pending) return undefined;

  if (pending.type === 'question') {
    if (Array.isArray(pending.options) && pending.options.length > 0) {
      return {
        inline_keyboard: pending.options.map((opt, idx) => [
          { text: String(opt).slice(0, 64), callback_data: `q:${shortId}:${idx}` },
        ]),
      };
    }
    return undefined;
  }

  return {
    inline_keyboard: [
      [
        { text: '允许一次', callback_data: `a:${shortId}:y` },
        { text: '拒绝', callback_data: `a:${shortId}:n` },
      ],
    ],
  };
}

function buildChoicesKeyboard(kind, choices) {
  const prefix = kind === 'agents' ? 'ag' : 'ss';
  return {
    inline_keyboard: choices.map((c) => [
      { text: String(c.label).slice(0, 64), callback_data: `${prefix}:${c.shortId}` },
    ]),
  };
}

function parseCallbackData(data) {
  if (typeof data !== 'string') return null;
  const parts = data.split(':');
  if (parts.length === 2) {
    const [kind, shortId] = parts;
    if (!shortId) return null;
    if (kind === 'ag') return { shortId, action: 'select_agent' };
    if (kind === 'ss') return { shortId, action: 'select_session' };
    return null;
  }
  if (parts.length === 3) {
    const [kind, shortId, arg] = parts;
    if (!shortId) return null;
    if (kind === 'a') {
      if (arg === 'y') return { shortId, action: 'allow' };
      if (arg === 'n') return { shortId, action: 'deny' };
      return null;
    }
    if (kind === 'q') {
      const optionIndex = Number(arg);
      if (!Number.isInteger(optionIndex) || optionIndex < 0) return null;
      return { shortId, action: 'option', optionIndex };
    }
  }
  return null;
}

function hasUnsupportedContent(msg) {
  if (!msg || typeof msg !== 'object') return false;
  return Boolean(
    msg.photo ||
    msg.voice ||
    msg.audio ||
    msg.video ||
    msg.video_note ||
    msg.document ||
    msg.sticker ||
    msg.animation ||
    msg.location ||
    msg.contact,
  );
}

/**
 * 创建 Telegram 插件运行时（支持注入测试用配置与流）。
 */
export function createTelegramRuntime(opts) {
  const token = String(opts.token || '').trim();
  const apiBase = String(opts.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const dataDir = opts.dataDir || '';
  const pollTimeoutSec = opts.pollTimeoutSec ?? 50;
  const backoffBaseMs = opts.backoffBaseMs ?? 1000;
  const backoffMaxMs = opts.backoffMaxMs ?? 30000;
  const typingIntervalMs = opts.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
  const typingMaxMs = opts.typingMaxMs ?? DEFAULT_TYPING_MAX_MS;

  const logger = createLogger({
    prefix: 'telegram',
    secrets: [token],
    stream: opts.stderr || process.stderr,
  });

  const store = createStateStore(dataDir);
  const agrctl = opts.agrctl || createAgrctl({ env: opts.agrctlEnv || process.env });

  let stopped = false;
  let pollController = null;
  let pollTimer = null;
  let offset = Number(store.getMeta('telegramUpdateOffset')) || 0;
  let errorStreak = 0;
  const typingByChat = new Map();

  function sleep(ms) {
    return new Promise((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      pollTimer = setTimeout(() => {
        pollTimer = null;
        resolve();
      }, ms);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    });
  }

  /**
   * 调用 Telegram Bot API，自动处理 429 retry_after，绝不把 token 暴露到异常或日志中。
   */
  async function callApi(method, payload, { signal, retry429 = true, timeoutMs = 15000 } = {}) {
    const url = `${apiBase}/bot${token}/${method}`;
    const maxAttempts = retry429 ? 2 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      let res;
      let parsed = null;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload || {}),
          signal: controller.signal,
        });
        const text = await res.text();
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
      } catch (err) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
        const safeMsg = logger.redact(err?.message || String(err));
        const wrapped = new Error(`Telegram ${method} 网络异常：${safeMsg}`);
        wrapped.aborted = controller.signal.aborted;
        throw wrapped;
      }

      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);

      if (res.status === 429 || parsed?.error_code === 429) {
        const retryAfterSec = Number(parsed?.parameters?.retry_after ?? 1);
        const waitMs = Math.min(Math.max(0, retryAfterSec) * 1000, 60000);
        if (retry429 && attempt + 1 < maxAttempts) {
          logger.warn(`Telegram ${method} 触发限流（429），等待 ${Math.ceil(waitMs / 1000)}s 后重试`);
          await sleep(waitMs);
          continue;
        }
        const err = new Error(`Telegram ${method} 限流（429）`);
        err.status = 429;
        err.retryAfterMs = waitMs;
        throw err;
      }

      if (res.status === 409 || parsed?.error_code === 409) {
        const err = new Error(
          'Telegram 轮询冲突（409）：同一机器人令牌正在其他位置被轮询或配置了 Webhook，请确保仅在一台设备上启用此插件。',
        );
        err.status = 409;
        throw err;
      }

      if (!res.ok || !parsed?.ok) {
        const desc = logger.redact(parsed?.description || `HTTP ${res.status}`);
        const err = new Error(`Telegram ${method} 失败（${res.status}）：${desc}`);
        err.status = res.status;
        throw err;
      }

      return parsed.result;
    }
    return null;
  }

  function clearTypingEntry(chatKey) {
    const entry = typingByChat.get(chatKey);
    if (!entry) return;
    clearInterval(entry.interval);
    clearTimeout(entry.maxTimer);
    typingByChat.delete(chatKey);
  }

  function sendTypingOnce(chatId) {
    if (stopped) return;
    callApi('sendChatAction', {
      chat_id: Number(chatId) || chatId,
      action: 'typing',
    }, { retry429: false, timeoutMs: 8000 }).catch(() => {
      // typing 状态发送失败不影响主流程
    });
  }

  function startTyping({ chatId, conversationId }) {
    if (!chatId || stopped) return;
    const key = String(chatId);
    const existing = typingByChat.get(key);
    if (existing) {
      if (conversationId) existing.conversationId = conversationId;
      return;
    }

    sendTypingOnce(key);
    const interval = setInterval(() => {
      if (stopped) {
        clearTypingEntry(key);
        return;
      }
      sendTypingOnce(key);
    }, typingIntervalMs);
    if (typeof interval.unref === 'function') interval.unref();

    const maxTimer = setTimeout(() => {
      clearTypingEntry(key);
    }, typingMaxMs);
    if (typeof maxTimer.unref === 'function') maxTimer.unref();

    typingByChat.set(key, { conversationId: conversationId || '', interval, maxTimer });
  }

  function stopTyping({ chatId, conversationId }) {
    if (chatId) {
      clearTypingEntry(String(chatId));
    }
    if (conversationId) {
      for (const [key, entry] of typingByChat.entries()) {
        if (entry.conversationId === conversationId) {
          clearTypingEntry(key);
        }
      }
    }
  }

  function stopAllTyping() {
    for (const key of [...typingByChat.keys()]) {
      clearTypingEntry(key);
    }
  }

  async function sendPlainText(chatId, text, { replyToMessageId, replyMarkup, sessionForChunks } = {}) {
    const chunks = splitMessage(text, TELEGRAM_MAX_LEN);
    let lastMsgId = null;

    for (let i = 0; i < chunks.length; i++) {
      const payload = {
        chat_id: Number(chatId) || chatId,
        text: chunks[i],
      };
      if (i === 0 && replyToMessageId !== undefined && replyToMessageId !== null) {
        payload.reply_to_message_id = Number(replyToMessageId) || replyToMessageId;
      }
      if (i === chunks.length - 1 && replyMarkup) {
        payload.reply_markup = replyMarkup;
      }
      const res = await callApi('sendMessage', payload);
      if (res && res.message_id !== undefined) {
        lastMsgId = res.message_id;
        if (sessionForChunks) {
          store.mapMessageToSession(res.message_id, sessionForChunks);
        }
      }
    }
    return lastMsgId !== null ? { messageId: lastMsgId } : null;
  }

  /**
   * 将 Markdown 回答转为 Telegram HTML 发送；若遇到 Telegram 400 解析错误则降级为纯文本。
   */
  async function sendFormattedAnswer(chatId, markdownBody, sessionForChunks) {
    const rawText = String(markdownBody || '').trim() || '（本轮无文本输出）';
    const mdChunks = splitMessage(rawText, TELEGRAM_MD_CHUNK_LEN);
    let lastMsgId = null;

    for (const chunk of mdChunks) {
      const html = markdownToTelegramHtml(chunk);
      let res;
      if (html.length <= TELEGRAM_MAX_LEN) {
        try {
          res = await callApi('sendMessage', {
            chat_id: Number(chatId) || chatId,
            text: html,
            parse_mode: 'HTML',
          });
        } catch (err) {
          if (err?.status === 400) {
            // HTML 实体被 Telegram 拒绝时降级为纯文本重发
            res = await callApi('sendMessage', {
              chat_id: Number(chatId) || chatId,
              text: chunk.slice(0, TELEGRAM_MAX_LEN),
            });
          } else {
            throw err;
          }
        }
      } else {
        const fallback = await sendPlainText(chatId, chunk, { sessionForChunks });
        if (fallback?.messageId !== undefined) lastMsgId = fallback.messageId;
        continue;
      }

      if (res && res.message_id !== undefined) {
        lastMsgId = res.message_id;
        if (sessionForChunks) {
          store.mapMessageToSession(res.message_id, sessionForChunks);
        }
      }
    }
    return lastMsgId !== null ? { messageId: lastMsgId } : null;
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
        const text = formatEventText(event, { can: meta?.can });
        const replyMarkup = buildInlineKeyboard(event, shortId);
        const sessionForChunks = event.conversationId
          ? { conversationId: event.conversationId, title: event.title, agentName: event.agent?.name }
          : null;
        return sendPlainText(peer.chatId, text, { replyMarkup, sessionForChunks });
      },

      async sendAnswer(peer, event) {
        const sessionForChunks = event.conversationId
          ? { conversationId: event.conversationId, title: event.title, agentName: event.agent?.name }
          : null;
        return sendFormattedAnswer(peer.chatId, event.body, sessionForChunks);
      },

      async sendText(chatId, text, replyToMessageId) {
        return sendPlainText(chatId, text, { replyToMessageId });
      },

      async sendChoices(chatId, { kind, prompt, choices }) {
        const replyMarkup = buildChoicesKeyboard(kind, choices);
        return sendPlainText(chatId, prompt, { replyMarkup });
      },

      async updatePendingMessage(pending, statusText) {
        if (!pending?.chatId || !pending?.messageId) return;
        const base = pending.event ? formatEventText(pending.event, { resolved: true }) : `${pending.tool || ''} ${pending.summary || ''}`.trim();
        const suffix = `\n\n状态：${statusText}`;
        const maxBase = TELEGRAM_MAX_LEN - suffix.length;
        const editedText = (base.length > maxBase ? base.slice(0, maxBase) : base) + suffix;
        await callApi('editMessageText', {
          chat_id: Number(pending.chatId) || pending.chatId,
          message_id: Number(pending.messageId) || pending.messageId,
          text: editedText,
          reply_markup: { inline_keyboard: [] },
        });
      },

      startTyping,
      stopTyping,
    },
  });

  async function handleUpdate(update) {
    if (update.message) {
      const msg = update.message;
      const isPrivate = msg.chat?.type === 'private';
      if (!isPrivate) return;
      const chatId = String(msg.chat.id);
      const externalId = String(msg.from?.id ?? msg.chat.id);
      const displayName = formatUserDisplayName(msg.from);

      const text = typeof msg.text === 'string' ? msg.text : '';
      if (text.trim()) {
        await bridge.handleIncomingMessage({
          chatId,
          externalId,
          displayName,
          text,
          replyToMessageId: msg.reply_to_message?.message_id,
          messageId: msg.message_id,
          isPrivate: true,
        });
        return;
      }

      if (hasUnsupportedContent(msg)) {
        await bridge.handleUnsupportedContent({
          chatId,
          externalId,
          displayName,
          isPrivate: true,
        });
      }
      return;
    }

    if (update.callback_query) {
      const cq = update.callback_query;
      if (cq.message?.chat?.type !== 'private') return;
      const parsed = parseCallbackData(cq.data);
      if (!parsed) {
        await callApi('answerCallbackQuery', { callback_query_id: cq.id, text: '无法识别的操作' }).catch(() => {});
        return;
      }
      const chatId = String(cq.message.chat.id);
      const res = await bridge.handleAction({
        chatId,
        externalId: String(cq.from?.id ?? cq.message.chat.id),
        displayName: formatUserDisplayName(cq.from),
        shortId: parsed.shortId,
        action: parsed.action,
        optionIndex: parsed.optionIndex,
      });
      await callApi('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: res.statusText || (res.ok ? '已处理' : '操作失败'),
      }).catch((err) => {
        logger.warn(`answerCallbackQuery 失败：${err?.message || err}`);
      });

      if (res.ok && (parsed.action === 'select_agent' || parsed.action === 'select_session')) {
        await callApi('editMessageText', {
          chat_id: Number(chatId) || chatId,
          message_id: Number(cq.message.message_id) || cq.message.message_id,
          text: res.statusText,
          reply_markup: { inline_keyboard: [] },
        }).catch(() => {});
      }
    }
  }

  async function registerCommands() {
    try {
      await callApi('setMyCommands', { commands: BOT_COMMANDS }, { retry429: false, timeoutMs: 10000 });
    } catch (err) {
      logger.warn(`注册 Telegram 命令菜单失败：${err?.message || err}`);
    }
  }

  async function pollLoop() {
    while (!stopped) {
      pollController = new AbortController();
      try {
        const updates = await callApi(
          'getUpdates',
          {
            offset,
            timeout: pollTimeoutSec,
            allowed_updates: ['message', 'callback_query'],
          },
          {
            signal: pollController.signal,
            retry429: false,
            timeoutMs: (pollTimeoutSec + 15) * 1000,
          },
        );
        errorStreak = 0;
        if (Array.isArray(updates)) {
          for (const u of updates) {
            if (typeof u.update_id === 'number' && u.update_id >= offset) {
              offset = u.update_id + 1;
              // 先持久化 offset 再处理更新，防止重启重复拉取导致重复发给 Agent
              store.setMeta('telegramUpdateOffset', offset);
            }
            try {
              await handleUpdate(u);
            } catch (err) {
              logger.error(`处理 Telegram 更新失败：${err?.message || err}`);
            }
          }
        }
      } catch (err) {
        if (stopped) break;
        if (err?.status === 429) {
          const waitMs = err.retryAfterMs ?? backoffBaseMs;
          logger.warn(`getUpdates 收到 429 限流，等待 ${Math.ceil(waitMs / 1000)}s`);
          await sleep(waitMs);
          continue;
        }
        errorStreak += 1;
        const delayMs = Math.min(backoffBaseMs * 2 ** (errorStreak - 1), backoffMaxMs);
        if (err?.status === 409) {
          logger.error(err.message);
        } else {
          logger.warn(`getUpdates 轮询异常（将在 ${delayMs}ms 后重试）：${err?.message || err}`);
        }
        await sleep(delayMs);
      } finally {
        pollController = null;
      }
    }
  }

  return {
    startPolling() {
      stopped = false;
      registerCommands();
      pollLoop();
    },
    stop() {
      stopped = true;
      bridge.stop();
      stopAllTyping();
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (pollController) {
        pollController.abort();
        pollController = null;
      }
    },
    handleEvents: (events, context) => bridge.handleEvents(events, context),
    store,
  };
}
