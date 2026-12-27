// ntfy 事件推送客户端：使用 JSON 发布接口原生支持 UTF-8 标题、优先级、点击跳转与去重。

import fs from 'node:fs';
import path from 'node:path';

import { errorInfo, HttpError } from '../../lib/errors.ts';
import type { AgentreEvent, EventsResult } from '../../lib/events.ts';

const MAX_SEEN = 1000;
const MAX_QUEUE = 100;
const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 60000;

interface Delivery {
  event: AgentreEvent;
  enqueuedAt: number;
  attempts: number;
  nextAttemptAt: number;
}

interface PublisherState {
  seenEventIds: string[];
  deliveryQueue: Delivery[];
}

function loadState(filePath: string, legacySeenFile: string): PublisherState {
  const empty: PublisherState = { seenEventIds: [], deliveryQueue: [] };
  if (!filePath) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PublisherState> | null;
    if (parsed && typeof parsed === 'object') {
      return {
        seenEventIds: Array.isArray(parsed.seenEventIds) ? parsed.seenEventIds.slice(-MAX_SEEN) : [],
        deliveryQueue: Array.isArray(parsed.deliveryQueue) ? parsed.deliveryQueue.slice(-MAX_QUEUE) : [],
      };
    }
  } catch {
    // 兼容旧版 seen.json
    if (legacySeenFile) {
      try {
        const legacy: unknown = JSON.parse(fs.readFileSync(legacySeenFile, 'utf8'));
        if (Array.isArray(legacy)) {
          return { seenEventIds: legacy.slice(-MAX_SEEN), deliveryQueue: [] };
        }
      } catch {
        // 首次运行或文件损坏时从空状态开始
      }
    }
  }
  return empty;
}

function saveState(dataDir: string, filePath: string, state: PublisherState): void {
  if (!filePath) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {
    // 持久化失败不影响推送
  }
}

function redact(msg: string, secret: string): string {
  const s = String(msg ?? '');
  return secret ? s.split(secret).join('***') : s;
}

/** ntfy 的 JSON 发布格式：https://docs.ntfy.sh/publish/#publish-as-json */
interface NtfyMessage {
  topic: string;
  title: string;
  message: string;
  priority: number;
  tags: string[];
  click?: string;
}

function buildPayload(topic: string, event: AgentreEvent): NtfyMessage {
  const kind = event?.kind || '';
  const pending = event?.pending;

  let label = '通知';
  let priority = 3;
  const tags: string[] = [];

  if (kind === 'turn.ended') {
    label = '回合已完成';
    priority = 3;
    tags.push('white_check_mark');
  } else if (kind === 'session.waiting') {
    label = pending?.type === 'question' ? '等待回答' : '等待审批';
    priority = 4;
    tags.push('bell');
  } else if (kind === 'session.failed') {
    label = '会话出错';
    priority = 4;
    tags.push('warning');
  } else if (kind === 'app.stopped') {
    label = '应用已停止';
    priority = 4;
    tags.push('octagonal_sign');
  }

  const subject = event?.title || event?.app?.name || event?.conversationId || '';
  const title = subject ? `${label} · ${subject}` : label;

  const lines: string[] = [];
  const meta: string[] = [];
  if (event?.agent?.name) meta.push(`Agent：${event.agent.name}`);
  if (event?.device?.name) meta.push(`设备：${event.device.name}`);
  if (meta.length > 0) lines.push(meta.join(' · '));
  if (pending?.tool) lines.push(`工具：${pending.tool}`);
  if (pending?.summary) lines.push(`内容：${pending.summary}`);
  if (event?.error) lines.push(`错误：${event.error}`);
  if (event?.body) lines.push(String(event.body));

  const payload: NtfyMessage = {
    topic,
    title,
    message: lines.join('\n') || title,
    priority,
    tags,
  };
  if (event?.url) {
    payload.click = String(event.url);
  }
  return payload;
}

function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) return 1000;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(secs * 1000, 30000);
  }
  const ts = Date.parse(headerVal);
  if (Number.isFinite(ts)) {
    return Math.min(Math.max(0, ts - Date.now()), 30000);
  }
  return 1000;
}

export interface NtfyPublisherOptions {
  serverUrl: string;
  topic: string;
  token?: string;
  dataDir?: string;
  stderr?: { write(s: string): unknown };
  timeoutMs?: number;
  deliveryBackoffBaseMs?: number;
  deliveryBackoffMaxMs?: number;
  deliveryMaxAgeMs?: number;
}

/** 创建 ntfy 事件发布器。 */
export function createNtfyPublisher(opts: NtfyPublisherOptions) {
  const serverUrl = String(opts.serverUrl || 'https://ntfy.sh').replace(/\/+$/, '');
  const topic = String(opts.topic || '').trim();
  const token = String(opts.token || '').trim();
  const dataDir = opts.dataDir || '';
  const stderr = opts.stderr || process.stderr;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const backoffBaseMs = opts.deliveryBackoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = opts.deliveryBackoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const maxAgeMs = opts.deliveryMaxAgeMs ?? DEFAULT_MAX_AGE_MS;

  const stateFile = dataDir ? path.join(dataDir, 'state.json') : '';
  const legacySeenFile = dataDir ? path.join(dataDir, 'seen.json') : '';
  const state = loadState(stateFile, legacySeenFile);
  const seenSet = new Set(state.seenEventIds);

  let stopped = false;
  let draining = false;
  let retryTimer: NodeJS.Timeout | null = null;

  function persist(): void {
    saveState(dataDir, stateFile, state);
  }

  function logWarn(msg: string): void {
    try {
      stderr.write(`[ntfy] WARN: ${redact(msg, token)}\n`);
    } catch {
      // 忽略 stderr 写入失败
    }
  }

  function markSeen(id: string): void {
    if (!id || seenSet.has(id)) return;
    seenSet.add(id);
    state.seenEventIds.push(id);
    while (state.seenEventIds.length > MAX_SEEN) {
      const dropped = state.seenEventIds.shift();
      if (dropped !== undefined) seenSet.delete(dropped);
    }
    persist();
  }

  async function publishOnce(event: AgentreEvent): Promise<void> {
    const payload = buildPayload(topic, event);
    const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetch(`${serverUrl}/`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (res.status === 429) {
        throw new HttpError('ntfy 限流（429）', {
          status: 429,
          retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
        });
      }
      if (!res.ok) {
        throw new HttpError(`HTTP ${res.status}`, { status: res.status });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  function isPermanent4xx(status: number | undefined): boolean {
    const st = Number(status);
    return Number.isFinite(st) && st >= 400 && st < 500 && st !== 429;
  }

  function scheduleDrain(delayMs = 0): void {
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
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  async function drain(): Promise<void> {
    if (stopped || draining) return;
    draining = true;
    let scheduleLaterMs: number | null = null;
    try {
      while (!stopped && state.deliveryQueue.length > 0) {
        const item = state.deliveryQueue[0];
        if (Date.now() - (item.enqueuedAt || 0) > maxAgeMs) {
          logWarn(`事件投递超时（超过 30 分钟），已丢弃（event=${item.event?.id || ''}）`);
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
            logWarn(`推送失败（HTTP ${status}，永久错误，已丢弃，event=${item.event?.id || ''}）`);
            state.deliveryQueue.shift();
            persist();
            continue;
          }
          const attempts = (item.attempts || 0) + 1;
          const expDelay = Math.min(backoffBaseMs * 2 ** (attempts - 1), backoffMaxMs);
          const retryDelay = status === 429 && typeof retryAfterMs === 'number'
            ? Math.min(Math.max(retryAfterMs, 0), backoffMaxMs)
            : expDelay;
          item.attempts = attempts;
          item.nextAttemptAt = Date.now() + retryDelay;
          persist();
          logWarn(`推送失败，将在 ${retryDelay}ms 后第 ${attempts} 次重试（event=${item.event?.id || ''}）：${message || err}`);
          scheduleLaterMs = retryDelay;
          break;
        }
      }
    } finally {
      draining = false;
    }
    if (!stopped && scheduleLaterMs !== null) {
      scheduleDrain(scheduleLaterMs);
    }
  }

  // 重启后恢复未完成的持久化投递队列
  if (state.deliveryQueue.length > 0) {
    const head = state.deliveryQueue[0];
    scheduleDrain(Math.max(0, (head.nextAttemptAt || 0) - Date.now()));
  }

  return {
    async handleEvents(events: unknown): Promise<EventsResult> {
      const list: (AgentreEvent | null)[] = Array.isArray(events) ? events : [];
      const accepted: string[] = [];
      const skipped: string[] = [];
      const now = Date.now();

      for (const ev of list) {
        if (!ev || typeof ev !== 'object') continue;
        const id = typeof ev.id === 'string' ? ev.id : '';
        if (id && seenSet.has(id)) {
          skipped.push(id);
          continue;
        }
        if (id) {
          markSeen(id);
          accepted.push(id);
        }
        state.deliveryQueue.push({ event: ev, enqueuedAt: now, attempts: 0, nextAttemptAt: 0 });
        while (state.deliveryQueue.length > MAX_QUEUE) {
          state.deliveryQueue.shift();
        }
      }

      if (state.deliveryQueue.length > 0) {
        persist();
        scheduleDrain(0);
      }
      return { accepted, skipped };
    },

    stop(): void {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    },
  };
}
