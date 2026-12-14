// 状态持久化：把监控目标、24 小时 5 分钟分桶历史、agent 设置与最近排查会话原子写入 state.json。

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const BUCKET_MS = 5 * 60 * 1000;
export const HISTORY_MAX_BUCKETS = 288;
export const HISTORY_MAX_AGE_MS = HISTORY_MAX_BUCKETS * BUCKET_MS;

function emptyState() {
  return {
    version: 1,
    settings: {
      agentName: '',
    },
    targets: [],
  };
}

function bucketStart(ms) {
  return Math.floor(ms / BUCKET_MS) * BUCKET_MS;
}

function normalizeUrl(raw) {
  const trimmed = String(raw || '').trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('请输入合法的 http:// 或 https:// 网址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 网址');
  }
  return parsed.toString();
}

function sanitizeVisitorUrl(raw) {
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

function pruneBuckets(history, nowMs) {
  if (!Array.isArray(history)) return [];
  const latestSlot = bucketStart(nowMs);
  const minSlot = latestSlot - (HISTORY_MAX_BUCKETS - 1) * BUCKET_MS;
  const bySlot = new Map();

  for (const item of history) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.at !== 'number' || !Number.isFinite(item.at)) continue;
    if (typeof item.up !== 'number' || !Number.isFinite(item.up) || item.up < 0) continue;
    if (typeof item.down !== 'number' || !Number.isFinite(item.down) || item.down < 0) continue;
    const up = Math.trunc(item.up);
    const down = Math.trunc(item.down);
    const total = up + down;
    if (total <= 0) continue;
    const slot = bucketStart(item.at);
    if (slot < minSlot) continue;
    const latencyMs = typeof item.latencyMs === 'number' && Number.isFinite(item.latencyMs)
      ? Math.max(0, Math.round(item.latencyMs))
      : 0;
    const existing = bySlot.get(slot);
    if (!existing) {
      bySlot.set(slot, { at: slot, up, down, latencyMs });
    } else {
      const prevTotal = existing.up + existing.down;
      const nextTotal = prevTotal + total;
      existing.up += up;
      existing.down += down;
      existing.latencyMs = Math.round((existing.latencyMs * prevTotal + latencyMs * total) / nextTotal);
    }
  }

  const sorted = Array.from(bySlot.values()).sort((a, b) => a.at - b.at);
  if (sorted.length > HISTORY_MAX_BUCKETS) {
    return sorted.slice(sorted.length - HISTORY_MAX_BUCKETS);
  }
  return sorted;
}

function normalizeLastCheck(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null;
  return {
    at: raw.at,
    ok: Boolean(raw.ok),
    status: typeof raw.status === 'number' && Number.isFinite(raw.status) ? raw.status : 0,
    latencyMs: typeof raw.latencyMs === 'number' && Number.isFinite(raw.latencyMs) ? Math.max(0, Math.round(raw.latencyMs)) : 0,
    error: typeof raw.error === 'string' ? raw.error : '',
  };
}

/**
 * 裁剪状态供接口返回；访客视图仅保留 origin + pathname，并剥离错误详情、agent 设置与排查结果。
 * @param {object} state
 * @param {{ visitor?: boolean, intervalSeconds?: number, timeoutSeconds?: number }} [opts]
 */
export function toPublicState(state, opts = {}) {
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
      lastCheck: t.lastCheck
        ? (visitor
          ? { at: t.lastCheck.at, ok: Boolean(t.lastCheck.ok), latencyMs: t.lastCheck.latencyMs }
          : { ...t.lastCheck })
        : null,
      history: t.history.map((h) => ({ at: h.at, up: h.up, down: h.down, latencyMs: h.latencyMs })),
    };
    if (!visitor && t.investigation) {
      base.investigation = {
        ...t.investigation,
        messages: Array.isArray(t.investigation.messages)
          ? t.investigation.messages.map((m) => ({ role: m.role, text: m.text }))
          : [],
      };
    }
    return base;
  });

  const out = {
    visitor,
    config: {
      checkIntervalSeconds: opts.intervalSeconds ?? 60,
      timeoutSeconds: opts.timeoutSeconds ?? 10,
    },
    targets,
  };
  if (!visitor) {
    out.settings = { agentName: state.settings.agentName || '' };
  }
  return out;
}

/**
 * 创建基于 state.json 的原子持久化存储。
 * @param {{ dataDir: string, now?: () => number }} opts
 */
export async function createStateStore(opts) {
  const dataDir = opts.dataDir;
  const now = opts.now || (() => Date.now());
  const statePath = path.join(dataDir, 'state.json');

  await fs.mkdir(dataDir, { recursive: true });

  let state = emptyState();
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const nowMs = now();
      state = {
        version: 1,
        settings: {
          agentName: typeof parsed.settings?.agentName === 'string' ? parsed.settings.agentName : '',
        },
        targets: Array.isArray(parsed.targets)
          ? parsed.targets
            .filter((t) => t && typeof t === 'object')
            .map((t) => ({
              id: String(t.id || crypto.randomUUID()),
              name: String(t.name || ''),
              url: String(t.url || ''),
              createdAt: typeof t.createdAt === 'number' && Number.isFinite(t.createdAt) ? t.createdAt : nowMs,
              lastState: t.lastState === 'up' || t.lastState === 'down' ? t.lastState : 'unknown',
              previousState: t.previousState === 'up' || t.previousState === 'down' ? t.previousState : null,
              stateChangedAt: typeof t.stateChangedAt === 'number' && Number.isFinite(t.stateChangedAt) ? t.stateChangedAt : null,
              lastCheck: normalizeLastCheck(t.lastCheck),
              history: pruneBuckets(t.history, nowMs),
              investigation: t.investigation && typeof t.investigation === 'object' ? t.investigation : null,
            }))
          : [],
      };
    } else {
      // 状态文件损坏：先重命名备份，避免静默覆盖丢失现场
      const badPath = path.join(dataDir, `state.json.bad-${now()}`);
      try {
        await fs.rename(statePath, badPath);
      } catch {
        // 备份失败时仍允许干净启动
      }
      state = emptyState();
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      state = emptyState();
    }
  }

  // 串行化落盘队列；单次写盘失败只向当次调用抛错，不污染后续写盘链
  let saveChain = Promise.resolve();
  function persist() {
    const snapshot = JSON.stringify(state, null, 2) + '\n';
    const writePromise = saveChain
      .catch(() => {})
      .then(async () => {
        const tmpPath = path.join(
          dataDir,
          `state.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
        );
        try {
          await fs.writeFile(tmpPath, snapshot, 'utf8');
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
      const cleanName = String(name || '').trim() || new URL(cleanUrl).hostname;
      if (cleanName.length > 80) {
        throw new Error('名称不能超过 80 个字符');
      }
      const target = {
        id: crypto.randomUUID(),
        name: cleanName,
        url: cleanUrl,
        createdAt: now(),
        lastState: 'unknown',
        previousState: null,
        stateChangedAt: null,
        lastCheck: null,
        history: [],
        investigation: null,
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
      const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : now();
      const record = {
        at,
        ok: Boolean(entry.ok),
        status: typeof entry.status === 'number' && Number.isFinite(entry.status) ? entry.status : 0,
        latencyMs: typeof entry.latencyMs === 'number' && Number.isFinite(entry.latencyMs) ? Math.max(0, Math.round(entry.latencyMs)) : 0,
        error: entry.error ? String(entry.error) : '',
      };
      const nextState = record.ok ? 'up' : 'down';
      if (target.lastState !== nextState) {
        target.previousState = target.lastState === 'unknown' ? null : target.lastState;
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
      } else {
        nextHistory.push({
          at: slot,
          up: record.ok ? 1 : 0,
          down: record.ok ? 0 : 1,
          latencyMs: record.latencyMs,
        });
      }
      target.history = pruneBuckets(nextHistory, at);
      await persist();
      return target;
    },

    async updateSettings({ agentName }) {
      const clean = String(agentName || '').trim();
      if (clean.length > 120) {
        throw new Error('agent 名称不能超过 120 个字符');
      }
      state.settings.agentName = clean;
      await persist();
      return { ...state.settings };
    },

    async updateInvestigation(id, patch) {
      const target = state.targets.find((t) => t.id === id);
      if (!target) return null;
      const prev = target.investigation || {
        conversationId: '',
        agentName: '',
        status: 'idle',
        updatedAt: now(),
        lastError: '',
        lastResult: '',
        messages: [],
      };
      target.investigation = {
        ...prev,
        ...patch,
        updatedAt: now(),
      };
      await persist();
      return target.investigation;
    },

    async flush() {
      await saveChain;
    },
  };
}
