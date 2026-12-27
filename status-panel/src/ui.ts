// 单页静态 HTML 渲染：零外部资源、支持系统明暗主题、键盘可达、内联 SVG 柱状图与访客只读视图。
// 下列纯函数同时被服务端 SSR 与内嵌页面脚本复用，避免双份模板漂移。

import type { Bucket, PublicState, PublicTarget, Target } from './store.ts';

export function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function formatIntervalText(seconds: number): string {
  const s = Math.max(1, Math.round(Number(seconds) || 60));
  if (s % 3600 === 0) return `每 ${s / 3600} 小时检查一次`;
  if (s % 60 === 0) return `每 ${s / 60} 分钟检查一次`;
  return `每 ${s} 秒检查一次`;
}

export function formatTimeHM(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export interface UptimeSlot {
  start: number;
  end: number;
  up: number;
  down: number;
  status: 'empty' | 'partial' | 'down' | 'up';
}

export function computeUptimeSlots(history: Bucket[], nowMs: number): UptimeSlot[] {
  const HALF_HOUR_MS = 30 * 60 * 1000;
  const SLOT_COUNT = 48;
  const endSlot = Math.floor(nowMs / HALF_HOUR_MS) * HALF_HOUR_MS;
  const firstSlot = endSlot - (SLOT_COUNT - 1) * HALF_HOUR_MS;
  const slots: UptimeSlot[] = [];
  for (let i = 0; i < SLOT_COUNT; i++) {
    const start = firstSlot + i * HALF_HOUR_MS;
    slots.push({ start, end: start + HALF_HOUR_MS, up: 0, down: 0, status: 'empty' });
  }
  const list = Array.isArray(history) ? history : [];
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (!b || typeof b.at !== 'number') continue;
    const idx = Math.floor((b.at - firstSlot) / HALF_HOUR_MS);
    if (idx < 0 || idx >= SLOT_COUNT) continue;
    slots[idx].up += Number(b.up || 0);
    slots[idx].down += Number(b.down || 0);
  }
  for (let i = 0; i < SLOT_COUNT; i++) {
    const s = slots[i];
    if (s.up === 0 && s.down === 0) s.status = 'empty';
    else if (s.down > 0 && s.up > 0) s.status = 'partial';
    else if (s.down > 0) s.status = 'down';
    else s.status = 'up';
  }
  return slots;
}

export function computeAvailabilityText(history: Bucket[]): string {
  const list = Array.isArray(history) ? history : [];
  let up = 0;
  let down = 0;
  for (let i = 0; i < list.length; i++) {
    up += Number(list[i]?.up || 0);
    down += Number(list[i]?.down || 0);
  }
  const total = up + down;
  if (total <= 0) return '—';
  const pct = (up / total) * 100;
  return down === 0 ? '100%' : `${pct.toFixed(1)}%`;
}

export function renderUptimeSvg(history: Bucket[], nowMs: number): string {
  const slots = computeUptimeSlots(history, nowMs);
  const barW = 3;
  const gap = 5;
  const width = slots.length * (barW + gap) - gap;
  const height = 28;
  let rects = '';
  let totalUp = 0;
  let totalDown = 0;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    totalUp += s.up;
    totalDown += s.down;
    const x = i * (barW + gap);
    const cls = s.status === 'up'
      ? 'bar-up'
      : (s.status === 'down' ? 'bar-down' : (s.status === 'partial' ? 'bar-partial' : 'bar-empty'));
    const range = `${formatTimeHM(s.start)}–${formatTimeHM(s.end)}`;
    const tip = s.status === 'empty'
      ? `${range}：暂无数据`
      : `${range}：正常 ${s.up} 次，异常 ${s.down} 次`;
    rects += `<rect x="${x}" y="2" width="${barW}" height="24" rx="1" class="${cls}"><title>${escapeHtml(tip)}</title></rect>`;
  }
  const total = totalUp + totalDown;
  const label = total > 0 ? `近 24 小时共 ${total} 次探测，正常 ${totalUp} 次，异常 ${totalDown} 次` : '近 24 小时暂无历史记录';
  return `<svg class="uptime-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(label)}" preserveAspectRatio="none">${rects}</svg>`
    + '<div class="uptime-axis"><span>24 小时前</span><span>现在</span></div>';
}

export function stateBadgeText(target: Pick<Target, 'lastState' | 'previousState' | 'stateChangedAt'>, nowMs: number): string {
  const RECENT_CHANGE_MS = 10 * 60 * 1000;
  const isRecent = typeof target.stateChangedAt === 'number'
    && (nowMs - target.stateChangedAt) >= 0
    && (nowMs - target.stateChangedAt) < RECENT_CHANGE_MS;
  if (target.lastState === 'up') {
    return isRecent && target.previousState === 'down' ? '刚刚恢复' : '运行正常';
  }
  if (target.lastState === 'down') {
    return isRecent && target.previousState === 'up' ? '刚刚异常' : '访问异常';
  }
  return '待检查';
}

export function stateBadgeClass(target: Pick<Target, 'lastState'>): string {
  if (target.lastState === 'up') return 'badge-up';
  if (target.lastState === 'down') return 'badge-down';
  return 'badge-unknown';
}

export function invStatusLabel(st: string): [string, string] {
  if (st === 'running') return ['进行中', 'badge-warn'];
  if (st === 'waiting') return ['等待人工处理', 'badge-warn'];
  if (st === 'idle') return ['已完成', 'badge-up'];
  if (st === 'stopped') return ['已停止', 'badge-unknown'];
  if (st === 'failed') return ['排查失败', 'badge-down'];
  return ['未开始', 'badge-unknown'];
}

export function renderOwnerExtras(target: PublicTarget, confirmDeleteId: string): string {
  const inv = target.investigation;
  const busy = Boolean(inv && (inv.status === 'running' || inv.status === 'waiting'));
  const deleteControls = confirmDeleteId === target.id
    ? `<button type="button" class="btn btn-danger" data-action="delete-confirm" data-id="${escapeHtml(target.id)}">确认删除</button>`
      + `<button type="button" class="btn" data-action="delete-cancel" data-id="${escapeHtml(target.id)}">取消</button>`
    : `<button type="button" class="btn btn-danger" data-action="delete-request" data-id="${escapeHtml(target.id)}">删除</button>`;

  const actions = '<div class="card-actions">'
    + `<button type="button" class="btn" data-action="check" data-id="${escapeHtml(target.id)}">立即检查</button>`
    + `<button type="button" class="btn btn-primary" data-action="investigate" data-id="${escapeHtml(target.id)}"${busy ? ' disabled' : ''}>让 agent 排查</button>`
    + deleteControls
    + '</div>';

  if (!inv) return actions;

  const [label, cls] = invStatusLabel(inv.status);
  const stopBtn = inv.status === 'running' || inv.status === 'waiting'
    ? `<button type="button" class="btn btn-danger" data-action="stop" data-id="${escapeHtml(target.id)}">停止</button>`
    : '';
  const errHtml = inv.lastError ? `<div class="inv-error">${escapeHtml(inv.lastError)}</div>` : '';
  const resultText = inv.lastResult || (inv.status === 'running' ? '进行中' : '');
  const resultHtml = resultText ? `<div class="inv-result">${escapeHtml(resultText)}</div>` : '';
  const inputId = `followup-${escapeHtml(target.id)}`;
  const followForm = inv.conversationId
    ? `<form class="inline-form" data-action="followup" data-id="${escapeHtml(target.id)}">`
      + `<div class="field field-grow"><label for="${inputId}">追问</label><input id="${inputId}" name="text" type="text" placeholder="继续追问这个排查会话…" autocomplete="off"></div>`
      + `<button type="submit" class="btn"${inv.status === 'running' ? ' disabled' : ''}>发送追问</button>`
      + '</form>'
    : '';
  return actions + '<div class="inv-box">'
    + `<div class="inv-head"><span>agent 排查${inv.agentName ? `（${escapeHtml(inv.agentName)}）` : ''}</span><div><span class="badge ${cls}">${escapeHtml(label)}</span> ${stopBtn}</div></div>`
    + errHtml + resultHtml + followForm
    + '</div>';
}

export interface CardOptions {
  visitor?: boolean;
  nowMs?: number;
  confirmDeleteId?: string;
}

export function renderTargetCardHtml(target: PublicTarget, opts: CardOptions): string {
  const visitor = Boolean(opts?.visitor);
  const nowMs = typeof opts?.nowMs === 'number' ? opts.nowMs : Date.now();
  const confirmDeleteId = String(opts?.confirmDeleteId || '');
  const latency = target.lastCheck ? `${target.lastCheck.latencyMs} ms` : '—';
  const rate = computeAvailabilityText(target.history);
  const detail = visitor
    ? (target.lastState === 'up' ? '运行正常' : (target.lastState === 'down' ? '访问异常' : '尚未探测'))
    : ((target.lastCheck && (target.lastCheck.error || (target.lastCheck.status ? `HTTP ${target.lastCheck.status}` : ''))) || '尚未探测');
  const extra = !visitor && typeof renderOwnerExtras === 'function'
    ? renderOwnerExtras(target, confirmDeleteId)
    : '';

  return `<article class="card" data-target-id="${escapeHtml(target.id)}">`
    + '<div class="card-head">'
    + `<div class="card-title-wrap"><h2 class="card-title">${escapeHtml(target.name)}</h2>`
    + `<a class="card-url" href="${escapeHtml(target.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(target.url)}</a></div>`
    + `<span class="badge ${stateBadgeClass(target)}">${escapeHtml(stateBadgeText(target, nowMs))}</span>`
    + '</div>'
    + `<div class="card-meta"><span>状态：${escapeHtml(detail)}</span><span>耗时：${escapeHtml(latency)}</span><span>24 小时可用率：${escapeHtml(rate)}</span></div>`
    + `<div class="uptime-wrap">${renderUptimeSvg(target.history, nowMs)}</div>`
    + extra
    + '</article>';
}

export function cardSignature(target: PublicTarget, opts: CardOptions): string {
  const HALF_HOUR_MS = 30 * 60 * 1000;
  const nowMs = typeof opts?.nowMs === 'number' ? opts.nowMs : Date.now();
  return JSON.stringify({
    id: target.id,
    name: target.name,
    url: target.url,
    lastState: target.lastState,
    badge: stateBadgeText(target, nowMs),
    lastCheck: target.lastCheck,
    history: target.history,
    slotAnchor: Math.floor(nowMs / HALF_HOUR_MS),
    confirmDelete: opts?.confirmDeleteId === target.id,
    investigation: opts?.visitor ? null : (target.investigation || null),
  });
}

export function diffCardList(prevOrder: string[], prevSigs: Record<string, string>, nextTargets: PublicTarget[], opts: CardOptions) {
  const nextOrder = nextTargets.map((t) => t.id);
  const nextSet = new Set(nextOrder);
  const prevSet = new Set(prevOrder);
  const nextSigs: Record<string, string> = {};
  const toInsert: string[] = [];
  const toUpdate: string[] = [];
  const toRemove = prevOrder.filter((id) => !nextSet.has(id));

  for (let i = 0; i < nextTargets.length; i++) {
    const t = nextTargets[i];
    const sig = cardSignature(t, opts);
    nextSigs[t.id] = sig;
    if (!prevSet.has(t.id)) {
      toInsert.push(t.id);
    } else if (prevSigs[t.id] !== sig) {
      toUpdate.push(t.id);
    }
  }

  const keptPrev = prevOrder.filter((id) => nextSet.has(id));
  const keptNext = nextOrder.filter((id) => prevSet.has(id));
  let orderChanged = keptPrev.length !== keptNext.length;
  if (!orderChanged) {
    for (let i = 0; i < keptPrev.length; i++) {
      if (keptPrev[i] !== keptNext[i]) {
        orderChanged = true;
        break;
      }
    }
  }

  return {
    nextOrder,
    nextSigs,
    toRemove,
    toInsert,
    toUpdate,
    orderChanged,
  };
}

export function shouldPoll(visibilityState: string, inFlight: boolean): boolean {
  return visibilityState === 'visible' && !inFlight;
}

// 页面脚本按名字调用这些函数，拿到的是打包后的函数原文：函数体不能用到列表以外的模块级内容。
function buildSharedClientFunctions(visitor: boolean): string {
  const fns: ((...args: never[]) => unknown)[] = [
    escapeHtml,
    formatTimeHM,
    computeUptimeSlots,
    computeAvailabilityText,
    renderUptimeSvg,
    stateBadgeText,
    stateBadgeClass,
    renderTargetCardHtml,
    cardSignature,
    diffCardList,
    shouldPoll,
  ];
  if (!visitor) {
    fns.push(invStatusLabel, renderOwnerExtras);
  }
  return fns.map((fn) => fn.toString()).join('\n');
}

/** 渲染状态面板首页 HTML；publicState 须已经过 toPublicState 过滤。 */
export function renderPageHtml(publicState: PublicState, opts: { nowMs?: number } = {}): string {
  const visitor = Boolean(publicState.visitor);
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const initialJson = safeJsonForScript(publicState);
  const intervalLabel = formatIntervalText(publicState.config?.checkIntervalSeconds || 60);

  const initialCardsHtml = publicState.targets.length
    ? publicState.targets.map((t) => renderTargetCardHtml(t, { visitor, nowMs, confirmDeleteId: '' })).join('')
    : `<div class="empty-state">${visitor ? '当前暂无公开的监控目标。' : '还没有监控目标，在上方添加第一个网址开始巡检。'}</div>`;

  const ownerControls = visitor ? '' : `
    <section class="panel" aria-label="监控设置与新增目标">
      <form id="add-target-form" class="inline-form">
        <div class="field">
          <label for="target-name">名称</label>
          <input id="target-name" name="name" type="text" placeholder="例如：官网首页" maxlength="80" autocomplete="off">
        </div>
        <div class="field field-grow">
          <label for="target-url">监控网址</label>
          <input id="target-url" name="url" type="url" placeholder="https://example.com/health" required autocomplete="off">
        </div>
        <button type="submit" class="btn btn-primary">添加目标</button>
        <button type="button" id="check-all-btn" class="btn">全部检查</button>
      </form>
      <form id="agent-setting-form" class="inline-form setting-row">
        <div class="field field-grow">
          <label for="agent-name">排查使用的 agent 名称</label>
          <input id="agent-name" name="agentName" type="text" placeholder="输入已授权给此应用的 agent 名称（只需设置一次）" value="${escapeHtml(publicState.settings?.agentName || '')}" maxlength="120" autocomplete="off">
        </div>
        <button type="submit" class="btn">保存设置</button>
      </form>
    </section>
  `;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>状态面板</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #f0f2f5;
      --border: #dcdfe6;
      --text: #181a1f;
      --muted: #5c6370;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --up: #16a34a;
      --up-bg: rgba(22, 163, 74, 0.12);
      --down: #dc2626;
      --down-bg: rgba(220, 38, 38, 0.12);
      --warn: #d97706;
      --warn-bg: rgba(217, 119, 6, 0.12);
      --bar-empty: #e2e6ee;
      --radius: 10px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f1115;
        --surface: #171a21;
        --surface-2: #1f2430;
        --border: #2c3240;
        --text: #eef1f6;
        --muted: #9aa3b2;
        --primary: #3b82f6;
        --primary-hover: #60a5fa;
        --up: #22c55e;
        --up-bg: rgba(34, 197, 94, 0.16);
        --down: #ef4444;
        --down-bg: rgba(239, 68, 68, 0.16);
        --warn: #f59e0b;
        --warn-bg: rgba(245, 158, 11, 0.16);
        --bar-empty: #2a303d;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 960px; margin: 0 auto; padding: 20px 16px 40px; }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 16px;
    }
    h1 { margin: 0; font-size: 22px; }
    .subtitle { color: var(--muted); font-size: 13px; }
    .notice {
      padding: 10px 14px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--surface);
      margin-bottom: 16px;
      font-size: 14px;
    }
    .notice-error { border-color: var(--down); background: var(--down-bg); }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      margin-bottom: 16px;
    }
    .inline-form {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: flex-end;
    }
    .setting-row {
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }
    .field { display: flex; flex-direction: column; gap: 4px; min-width: 160px; }
    .field-grow { flex: 1 1 240px; }
    label { font-size: 12px; color: var(--muted); }
    input[type="text"], input[type="url"] {
      height: 36px;
      padding: 0 10px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
    }
    input:focus-visible, button:focus-visible, a:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 2px;
    }
    .btn {
      height: 36px;
      padding: 0 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--surface-2);
      color: var(--text);
      font-size: 13px;
      cursor: pointer;
    }
    .btn:hover:not(:disabled) { filter: brightness(0.96); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary {
      background: var(--primary);
      border-color: var(--primary);
      color: #ffffff;
    }
    .btn-primary:hover:not(:disabled) { background: var(--primary-hover); }
    .btn-danger { color: var(--down); }
    .cards { display: grid; gap: 14px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
    }
    .card-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
    }
    .card-title-wrap { min-width: 0; }
    .card-title { margin: 0 0 2px; font-size: 16px; }
    .card-url {
      color: var(--muted);
      font-size: 13px;
      text-decoration: none;
      word-break: break-all;
    }
    .card-url:hover { text-decoration: underline; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }
    .badge-up { color: var(--up); background: var(--up-bg); }
    .badge-down { color: var(--down); background: var(--down-bg); }
    .badge-unknown { color: var(--muted); background: var(--surface-2); }
    .badge-warn { color: var(--warn); background: var(--warn-bg); }
    .card-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 14px;
      margin: 10px 0 8px;
      font-size: 13px;
      color: var(--muted);
    }
    .uptime-wrap { margin: 8px 0 12px; }
    .uptime-svg { width: 100%; height: 28px; display: block; }
    .uptime-axis {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      color: var(--muted);
      margin-top: 4px;
    }
    .bar-up { fill: var(--up); }
    .bar-down { fill: var(--down); }
    .bar-partial { fill: var(--warn); }
    .bar-empty { fill: var(--bar-empty); }
    .card-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .inv-box {
      margin-top: 14px;
      padding: 12px;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .inv-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
      font-size: 13px;
    }
    .inv-result {
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      margin: 8px 0;
      max-height: 280px;
      overflow: auto;
    }
    .inv-error {
      padding: 8px 10px;
      border-radius: 6px;
      background: var(--down-bg);
      color: var(--down);
      font-size: 13px;
      margin: 8px 0;
    }
    .empty-state {
      text-align: center;
      padding: 36px 16px;
      color: var(--muted);
      background: var(--surface);
      border: 1px dashed var(--border);
      border-radius: var(--radius);
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; animation: none !important; }
    }
  </style>
</head>
<body>
  <main class="container">
    <header>
      <h1>状态面板</h1>
      <span class="subtitle" id="meta-info">${escapeHtml(intervalLabel)} · 保留 24 小时历史</span>
    </header>
    <div id="global-notice" class="notice" role="status" aria-live="polite" hidden></div>
    ${ownerControls}
    <section id="targets-list" class="cards" aria-label="监控目标列表">
      ${initialCardsHtml}
    </section>
  </main>
  <script>
    (() => {
      ${buildSharedClientFunctions(visitor)}

      let state = ${initialJson};
      const isVisitor = Boolean(state.visitor);
      const listEl = document.getElementById('targets-list');
      const noticeEl = document.getElementById('global-notice');
      let confirmDeleteId = '';
      let refreshing = false;
      const initNow = ${nowMs};
      let prevOrder = state.targets.map((t) => t.id);
      let prevSigs = {};
      for (const t of state.targets) {
        prevSigs[t.id] = cardSignature(t, { visitor: isVisitor, nowMs: initNow, confirmDeleteId });
      }

      function showNotice(msg, isError = false) {
        if (!msg) {
          noticeEl.hidden = true;
          noticeEl.textContent = '';
          return;
        }
        noticeEl.hidden = false;
        noticeEl.className = isError ? 'notice notice-error' : 'notice';
        noticeEl.textContent = msg;
      }

      async function api(urlPath, opts = {}) {
        const headers = Object.assign({ 'x-requested-with': 'fetch' }, opts.headers || {});
        if (opts.body !== undefined) headers['content-type'] = 'application/json';
        const res = await fetch(urlPath, {
          method: opts.method || 'GET',
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || ('请求失败（HTTP ' + res.status + '）'));
        }
        return data;
      }

      function createCardElement(html) {
        const tpl = document.createElement('template');
        tpl.innerHTML = html.trim();
        return tpl.content.firstElementChild;
      }

      function captureCardUi(cardEl) {
        const active = document.activeElement;
        const input = cardEl.querySelector('input[name="text"]');
        const resultEl = cardEl.querySelector('.inv-result');
        const focusedBtn = active && cardEl.contains(active) && active.tagName === 'BUTTON'
          ? active.dataset.action || ''
          : '';
        return {
          inputValue: input ? input.value : null,
          inputFocused: Boolean(input && active === input),
          selStart: input && active === input ? input.selectionStart : null,
          selEnd: input && active === input ? input.selectionEnd : null,
          scrollTop: resultEl ? resultEl.scrollTop : null,
          scrollLeft: resultEl ? resultEl.scrollLeft : null,
          focusedBtn,
        };
      }

      function restoreCardUi(cardEl, snap) {
        if (!snap) return;
        const resultEl = cardEl.querySelector('.inv-result');
        if (resultEl && snap.scrollTop !== null) {
          resultEl.scrollTop = snap.scrollTop;
          resultEl.scrollLeft = snap.scrollLeft || 0;
        }
        const input = cardEl.querySelector('input[name="text"]');
        if (input && snap.inputValue !== null) {
          input.value = snap.inputValue;
          if (snap.inputFocused) {
            input.focus({ preventScroll: true });
            if (typeof snap.selStart === 'number' && typeof snap.selEnd === 'number') {
              try { input.setSelectionRange(snap.selStart, snap.selEnd); } catch {}
            }
          }
        } else if (snap.focusedBtn) {
          const btn = cardEl.querySelector('button[data-action="' + snap.focusedBtn + '"]');
          if (btn && !btn.disabled) btn.focus({ preventScroll: true });
        }
      }

      function render() {
        const nowMs = Date.now();
        const targets = state.targets || [];
        if (confirmDeleteId && !targets.some((t) => t.id === confirmDeleteId)) {
          confirmDeleteId = '';
        }
        if (!targets.length) {
          if (!listEl.querySelector('.empty-state')) {
            listEl.innerHTML = '<div class="empty-state">' + (isVisitor ? '当前暂无公开的监控目标。' : '还没有监控目标，在上方添加第一个网址开始巡检。') + '</div>';
          }
          prevOrder = [];
          prevSigs = {};
          return;
        }

        const emptyEl = listEl.querySelector('.empty-state');
        if (emptyEl) emptyEl.remove();

        const opts = { visitor: isVisitor, nowMs, confirmDeleteId };
        const diff = diffCardList(prevOrder, prevSigs, targets, opts);
        const byId = new Map(targets.map((t) => [t.id, t]));
        const domById = new Map();
        for (const el of listEl.querySelectorAll('article[data-target-id]')) {
          domById.set(el.dataset.targetId, el);
        }

        for (const id of diff.toRemove) {
          const el = domById.get(id);
          if (el) el.remove();
          domById.delete(id);
        }

        for (const id of diff.toUpdate) {
          const el = domById.get(id);
          const target = byId.get(id);
          if (!el || !target) continue;
          const snap = captureCardUi(el);
          const nextEl = createCardElement(renderTargetCardHtml(target, opts));
          el.replaceWith(nextEl);
          restoreCardUi(nextEl, snap);
          domById.set(id, nextEl);
        }

        for (const id of diff.toInsert) {
          const target = byId.get(id);
          if (!target) continue;
          const nextEl = createCardElement(renderTargetCardHtml(target, opts));
          listEl.appendChild(nextEl);
          domById.set(id, nextEl);
        }

        if (diff.orderChanged || diff.toInsert.length > 0) {
          for (let i = 0; i < diff.nextOrder.length; i++) {
            const el = domById.get(diff.nextOrder[i]);
            if (el && listEl.children[i] !== el) {
              listEl.insertBefore(el, listEl.children[i] || null);
            }
          }
        }

        prevOrder = diff.nextOrder;
        prevSigs = diff.nextSigs;
      }

      async function refresh() {
        if (refreshing) return;
        refreshing = true;
        try {
          state = await api('/api/state');
          render();
        } catch (err) {
          showNotice(err.message, true);
        } finally {
          refreshing = false;
        }
      }

      ${visitor ? '' : `
      const addForm = document.getElementById('add-target-form');
      addForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(addForm);
        try {
          await api('/api/targets', { method: 'POST', body: { name: fd.get('name'), url: fd.get('url') } });
          addForm.reset();
          showNotice('已添加监控目标');
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });

      const settingForm = document.getElementById('agent-setting-form');
      settingForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(settingForm);
        try {
          await api('/api/settings', { method: 'PUT', body: { agentName: fd.get('agentName') } });
          showNotice('已保存 agent 设置');
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });

      document.getElementById('check-all-btn')?.addEventListener('click', async () => {
        try {
          await api('/api/check', { method: 'POST' });
          showNotice('已完成全部巡检');
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });

      listEl.addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        if (action === 'delete-request') {
          confirmDeleteId = id;
          render();
          return;
        }
        if (action === 'delete-cancel') {
          confirmDeleteId = '';
          render();
          return;
        }
        try {
          if (action === 'check') {
            await api('/api/targets/' + encodeURIComponent(id) + '/check', { method: 'POST' });
            showNotice('已完成单次检查');
          } else if (action === 'delete-confirm') {
            confirmDeleteId = '';
            await api('/api/targets/' + encodeURIComponent(id), { method: 'DELETE' });
            showNotice('已删除监控目标');
          } else if (action === 'investigate') {
            await api('/api/targets/' + encodeURIComponent(id) + '/investigate', { method: 'POST', body: {} });
            showNotice('已发起 agent 排查，结果会自动更新');
          } else if (action === 'stop') {
            await api('/api/targets/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
            showNotice('已停止排查');
          }
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
          await refresh();
        }
      });

      listEl.addEventListener('submit', async (e) => {
        const form = e.target.closest('form[data-action="followup"]');
        if (!form) return;
        e.preventDefault();
        const id = form.dataset.id;
        const input = form.querySelector('input[name="text"]');
        const text = input ? input.value.trim() : '';
        if (!text) return;
        try {
          await api('/api/targets/' + encodeURIComponent(id) + '/followup', { method: 'POST', body: { text } });
          input.value = '';
          showNotice('已发送追问');
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });
      `}

      setInterval(() => {
        if (shouldPoll(document.visibilityState, refreshing)) {
          void refresh();
        }
      }, 4000);

      document.addEventListener('visibilitychange', () => {
        if (shouldPoll(document.visibilityState, refreshing)) {
          void refresh();
        }
      });
    })();
  </script>
</body>
</html>
`;
}
