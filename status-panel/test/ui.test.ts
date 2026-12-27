import test from 'node:test';
import assert from 'node:assert/strict';

import {
  renderPageHtml,
  renderTargetCardHtml,
  renderUptimeSvg,
  computeUptimeSlots,
  stateBadgeText,
  formatIntervalText,
  cardSignature,
  diffCardList,
  shouldPoll,
} from '../src/ui.ts';
import type { PublicTarget, Target } from '../src/store.ts';

const HALF_HOUR_MS = 30 * 60 * 1000;

type Badge = Pick<Target, 'lastState' | 'previousState' | 'stateChangedAt'>;

test('ui: 48 个半小时槽位对齐 now，区分无数据/正常/异常/部分异常，含 title 与时间轴标签', () => {
  const nowMs = Math.floor(1_700_000_000_000 / HALF_HOUR_MS) * HALF_HOUR_MS + 10 * 60 * 1000;
  const endSlot = Math.floor(nowMs / HALF_HOUR_MS) * HALF_HOUR_MS;
  const history = [
    { at: endSlot - 2 * HALF_HOUR_MS, up: 6, down: 0, latencyMs: 20 },
    { at: endSlot - HALF_HOUR_MS, up: 3, down: 2, latencyMs: 50 },
    { at: endSlot, up: 0, down: 4, latencyMs: 80 },
  ];

  const slots = computeUptimeSlots(history, nowMs);
  assert.equal(slots.length, 48);
  assert.equal(slots[44].status, 'empty');
  assert.equal(slots[45].status, 'up');
  assert.equal(slots[46].status, 'partial');
  assert.equal(slots[47].status, 'down');

  const svgHtml = renderUptimeSvg(history, nowMs);
  assert.equal((svgHtml.match(/<rect /g) || []).length, 48);
  assert.equal((svgHtml.match(/<title>/g) || []).length, 48);
  assert.match(svgHtml, /bar-partial/);
  assert.match(svgHtml, /24 小时前/);
  assert.match(svgHtml, /现在/);
});

test('ui: 「刚刚恢复」「刚刚异常」仅在状态变更后 10 分钟内显示', () => {
  const changedAt = 1_700_000_000_000;
  const recovered: Badge = { lastState: 'up', previousState: 'down', stateChangedAt: changedAt };
  const broken: Badge = { lastState: 'down', previousState: 'up', stateChangedAt: changedAt };

  assert.equal(stateBadgeText(recovered, changedAt + 9 * 60 * 1000), '刚刚恢复');
  assert.equal(stateBadgeText(recovered, changedAt + 10 * 60 * 1000), '运行正常');
  assert.equal(stateBadgeText(broken, changedAt + 5 * 60 * 1000), '刚刚异常');
  assert.equal(stateBadgeText(broken, changedAt + 10 * 60 * 1000), '访问异常');
});

test('ui: 纯 diff 逻辑仅更新数据变化的卡片，隐藏标签页或进行中时跳过轮询', () => {
  const nowMs = 1_700_000_000_000;
  const t1: PublicTarget = { id: 'a', name: 'A', url: 'https://a.example', createdAt: nowMs, lastState: 'up', previousState: null, stateChangedAt: null, lastCheck: { at: nowMs, ok: true, status: 200, latencyMs: 10, error: '' }, history: [] };
  const t2Check = { at: nowMs, ok: true, status: 200, latencyMs: 20, error: '' };
  const t2: PublicTarget = { id: 'b', name: 'B', url: 'https://b.example', createdAt: nowMs, lastState: 'up', previousState: null, stateChangedAt: null, lastCheck: t2Check, history: [] };

  const opts = { visitor: false, nowMs, confirmDeleteId: '' };
  const prevOrder = ['a', 'b'];
  const prevSigs = { a: cardSignature(t1, opts), b: cardSignature(t2, opts) };

  // 仅 t2 延迟变化：t1 不应被标记为更新
  const t2Updated = { ...t2, lastCheck: { ...t2Check, latencyMs: 35 } };
  const diff = diffCardList(prevOrder, prevSigs, [t1, t2Updated], opts);
  assert.deepEqual(diff.toUpdate, ['b']);
  assert.deepEqual(diff.toInsert, []);
  assert.deepEqual(diff.toRemove, []);
  assert.equal(diff.orderChanged, false);

  assert.equal(shouldPoll('visible', false), true);
  assert.equal(shouldPoll('hidden', false), false);
  assert.equal(shouldPoll('visible', true), false);
});

test('ui: 文案、可访问性、内联删除确认、无访客横幅与脚本 XSS 转义', () => {
  assert.equal(formatIntervalText(60), '每 1 分钟检查一次');
  assert.equal(formatIntervalText(3600), '每 1 小时检查一次');
  assert.equal(formatIntervalText(30), '每 30 秒检查一次');

  const nowMs = 1_700_000_000_000;
  const xssName = '</script><script>alert(1)</script>\u2028\u2029';
  const target: PublicTarget = {
    id: 't-xss',
    name: xssName,
    url: 'https://example.com',
    createdAt: nowMs,
    lastState: 'down',
    previousState: null,
    stateChangedAt: null,
    lastCheck: { at: nowMs, ok: false, status: 500, latencyMs: 10, error: 'HTTP 500' },
    history: [],
    investigation: {
      conversationId: 'c1',
      agentName: 'ops',
      status: 'running',
      updatedAt: nowMs,
      lastError: '',
      lastResult: '',
      messages: [],
    },
  };

  // 运行中且无正文时只显示「进行中」，不出现杜撰句；排查按钮禁用；追问 label 与 input 关联
  const card = renderTargetCardHtml(target, { visitor: false, nowMs, confirmDeleteId: '' });
  assert.doesNotMatch(card, /正在分析监控数据与定位原因/);
  assert.match(card, /进行中/);
  assert.match(card, /data-action="investigate"[^>]*disabled/);
  assert.match(card, /<label for="followup-t-xss">追问<\/label><input id="followup-t-xss"/);

  // 两步确认删除
  const confirmCard = renderTargetCardHtml(target, { visitor: false, nowMs, confirmDeleteId: 't-xss' });
  assert.match(confirmCard, /确认删除/);
  assert.match(confirmCard, /取消/);

  // 页面 JSON 正确转义 </script> 和 U+2028/U+2029，且内嵌脚本语法合法
  const ownerHtml = renderPageHtml({
    visitor: false,
    config: { checkIntervalSeconds: 60, timeoutSeconds: 10 },
    settings: { agentName: 'ops' },
    targets: [target],
  }, { nowMs });
  assert.match(ownerHtml, /每 1 分钟检查一次/);
  assert.doesNotMatch(ownerHtml, /<\/script><script>alert\(1\)<\/script>/);
  const scriptMatch = ownerHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, '页面应包含单个内嵌 script');
  assert.doesNotMatch(scriptMatch[1], /\u2028|\u2029/);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  // 访客页面无「只读访客视图」横幅
  const visitorHtml = renderPageHtml({
    visitor: true,
    config: { checkIntervalSeconds: 60, timeoutSeconds: 10 },
    targets: [{ ...target, investigation: undefined }],
  }, { nowMs });
  assert.doesNotMatch(visitorHtml, /只读访客视图/);
  assert.doesNotMatch(visitorHtml, /visitor-banner/);
});
