// 状态持久化：把监控目标、24 小时 5 分钟分桶历史、agent 设置与最近排查会话原子写入 state.json。

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { errorInfo } from '../../lib/errors.ts';

export const BUCKET_MS = 5 * 60 * 1000;
export const HISTORY_MAX_BUCKETS = 288;
export const HISTORY_MAX_AGE_MS = HISTORY_MAX_BUCKETS * BUCKET_MS;

/** 一个 5 分钟桶。 */
export interface Bucket {
  at: number;
  up: number;
  down: number;
  latencyMs: number;
}

export interface CheckRecord {
  at: number;
  ok: boolean;
  status: number;
  latencyMs: number;
  error: string;
}

export interface InvestigationMessage {
  role: string;
  text: string;
}

export interface Investigation {
  conversationId: string;
  agentName: string;
  status: 'idle' | 'running' | 'waiting' | 'stopped' | 'failed';
  updatedAt: number;
  lastError: string;
  lastResult: string;
  messages: InvestigationMessage[];
}

export interface Target {
  id: string;
  name: string;
  url: string;
  createdAt: number;
  lastState: 'up' | 'down' | 'unknown';
  previousState: 'up' | 'down' | null;
  stateChangedAt: number | null;
  lastCheck: CheckRecord | null;
  history: Bucket[];
  investigation: Investigation | null;
}

export interface PanelState {
  version: number;
  settings: { agentName: string };
  targets: Target[];
}

/** 磁盘上的状态文件；可能来自旧版本或被手工改过，每一项都要校验。 */
interface StoredState {
  settings?: { agentName?: unknown } | null;
  targets?: StoredTarget[];
}

interface StoredTarget {
  id?: unknown;
  name?: unknown;
  url?: unknown;
  createdAt?: unknown;
  lastState?: unknown;
  previousState?: unknown;
  stateChangedAt?: unknown;
  lastCheck?: StoredCheck | null;
  history?: StoredBucket[];
  investigation?: Investigation | null;
}

type StoredCheck = { [K in keyof CheckRecord]?: unknown };
type StoredBucket = { [K in keyof Bucket]?: unknown };

/** 返回给页面的监控目标；访客视图没有 status、error 与 investigation。 */
export interface PublicTarget extends Omit<Target, 'lastCheck' | 'investigation'> {
  lastCheck: (Pick<CheckRecord, 'at' | 'ok' | 'latencyMs'> & Partial<CheckRecord>) | null;
  investigation?: Investigation;
}

export interface PublicState {
  visitor: boolean;
  config: { checkIntervalSeconds: number; timeoutSeconds: number };
  targets: PublicTarget[];
  settings?: { agentName: string };
}

export type StateStore = Awaited<ReturnType<typeof createStateStore>>;

function emptyState(): PanelState {
  return {
    version: 1,
    settings: {
      agentName: '',
    },
    targets: [],
  };
}

function bucketStart(ms: number): number {
  return Math.floor(ms / BUCKET_MS) * BUCKET_MS;
}

function normalizeUrl(raw: unknown): string {
  const trimmed = String(raw || '').trim();
  let parsed: URL;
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

function sanitizeVisitorUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

function pruneBuckets(history: StoredBucket[] | undefined, nowMs: number): Bucket[] {
  if (!Array.isArray(history)) return [];
  const latestSlot = bucketStart(nowMs);
  const minSlot = latestSlot - (HISTORY_MAX_BUCKETS - 1) * BUCKET_MS;
  const bySlot = new Map<number, Bucket>();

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

function normalizeLastCheck(raw: StoredCheck | null | undefined): CheckRecord | null {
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

/** 裁剪状态供接口返回；访客视图仅保留 origin + pathname，并剥离错误详情、agent 设置与排查结果。 */
export function toPublicState(
  state: PanelState,
  opts: { visitor?: boolean; intervalSeconds?: number; timeoutSeconds?: number } = {},
): PublicState {
  const visitor = Boolean(opts.visitor);
  const targets = state.targets.map((t) => {
    const base: PublicTarget = {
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

  const out: PublicState = {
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

/** 创建基于 state.json 的原子持久化存储。 */
export async function createStateStore(opts: { dataDir: string; now?: () => number }) {
  const dataDir = opts.dataDir;
  const now = opts.now || (() => Date.now());
  const statePath = path.join(dataDir, 'state.json');

  await fs.mkdir(dataDir, { recursive: true });

  let state = emptyState();
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    let parsed: StoredState | null;
    try {
      parsed = JSON.parse(raw) as StoredState | null;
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
    if (errorInfo(err).code !== 'ENOENT') {
      state = emptyState();
    }
  }

  // 串行化落盘队列；单次写盘失败只向当次调用抛错，不污染后续写盘链
  let saveChain: Promise<void> = Promise.resolve();
  function persist(): Promise<void> {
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

    getTarget(id: string) {
      return state.targets.find((t) => t.id === id) || null;
    },

    async addTarget({ name, url }: { name?: unknown; url?: unknown }) {
      const cleanUrl = normalizeUrl(url);
      const cleanName = String(name || '').trim() || new URL(cleanUrl).hostname;
      if (cleanName.length > 80) {
        throw new Error('名称不能超过 80 个字符');
      }
      const target: Target = {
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

    async removeTarget(id: string) {
      const idx = state.targets.findIndex((t) => t.id === id);
      if (idx < 0) return false;
      state.targets.splice(idx, 1);
      await persist();
      return true;
    },

    async recordCheck(id: string, entry: Partial<CheckRecord>) {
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

    async updateSettings({ agentName }: { agentName?: unknown }) {
      const clean = String(agentName || '').trim();
      if (clean.length > 120) {
        throw new Error('agent 名称不能超过 120 个字符');
      }
      state.settings.agentName = clean;
      await persist();
      return { ...state.settings };
    },

    async updateInvestigation(id: string, patch: Partial<Investigation>) {
      const target = state.targets.find((t) => t.id === id);
      if (!target) return null;
      const prev: Investigation = target.investigation || {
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
