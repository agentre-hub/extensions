import {
  applyCardAction,
  applyCardValues,
  cardAnswerText,
  cardElementChildren,
  cardPhase,
  cardTitle,
  isCardField,
  parseReply,
  prepareCardActions,
  replyPlainText,
  type Card,
  type CardActionDescriptor,
  type CardActionRequest,
  type CardActionResult,
  type CardElement,
  type CardPhase,
  type CardState,
  type ReplySegment,
} from 'simple-intelligent-ui';

import type { SurfaceClient, SurfaceValues } from './surface-client.mjs';

export const MAX_SURFACE_MESSAGE_LENGTH = 8000;
export const MAX_SURFACE_TEXT_BYTES = 256 * 1024;
export const SURFACE_RECORD_ID = 'agentre-surface-card';
export const MERMAID_ASSET_PATH = 'ui/mermaid.min.js';

export type CardSegment = Extract<ReplySegment, { type: 'card' }>;

export interface ParsedSurfaceCard {
  segment: CardSegment | null;
  prepared: { card: Card; actions: CardActionDescriptor[] } | null;
  pending: boolean;
  unrecognized: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 解析宿主交给插件的一段 `<card>` 正文。
 * 流式阶段未闭合时不报无法识别；完整结束后找不到卡片段则标记 unrecognized。
 */
export function parseSurfaceCard(text: string, complete: boolean): ParsedSurfaceCard {
  const streaming = !complete;
  const parsed = parseReply(text, { streaming });
  const segment =
    parsed.segments.find((item): item is CardSegment => item.type === 'card') ?? null;

  if (!segment) {
    return {
      segment: null,
      prepared: null,
      pending: parsed.pending,
      unrecognized: complete,
    };
  }

  return {
    segment,
    prepared: prepareCardActions(segment.card),
    pending: parsed.pending,
    unrecognized: false,
  };
}

/** 收集卡片中所有密码字段名，避免明文密码写入草稿或回复快照。 */
export function passwordFieldNames(card: Card): Set<string> {
  const names = new Set<string>();
  const walk = (elements: readonly CardElement[]) => {
    for (const el of elements) {
      if (isCardField(el) && el.tag === 'input' && el.input_type === 'password' && el.name) {
        names.add(el.name);
      }
      walk(cardElementChildren(el));
    }
  };
  walk(card.body.elements);
  return names;
}

/** 从草稿里剔除密码字段，防止明文口令落盘。 */
export function stripPasswordFields(
  card: Card,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const secretNames = passwordFieldNames(card);
  if (secretNames.size === 0) return { ...values };
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(values)) {
    if (!secretNames.has(key)) clean[key] = val;
  }
  return clean;
}

/** 把密码字段替换为遮罩，供定格快照持久化展示。 */
function maskPasswordValues(
  card: Card,
  values: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!values) return undefined;
  const secretNames = passwordFieldNames(card);
  if (secretNames.size === 0) return { ...values };
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(values)) {
    if (secretNames.has(key) && val !== undefined && val !== null && val !== '') {
      out[key] = '••••••';
    } else {
      out[key] = val;
    }
  }
  return out;
}

/** 将 `applyCardAction` 产出的结果编码为可经 `surface/send` 发送并由宿主原样返回的 `values`。 */
export function encodeReplyValues(card: Card, record: CardState): SurfaceValues {
  const result = record.result;
  if (!result) {
    return {};
  }
  const maskedValues = maskPasswordValues(card, result.values ?? record.values);
  return {
    action: isPlainRecord(result.action) ? result.action : {},
    ...(typeof result.actionId === 'string' && result.actionId ? { actionId: result.actionId } : {}),
    ...(typeof result.actionName === 'string' && result.actionName
      ? { actionName: result.actionName }
      : {}),
    ...(typeof result.buttonText === 'string' && result.buttonText
      ? { buttonText: result.buttonText }
      : {}),
    ...(typeof result.itemTitle === 'string' && result.itemTitle
      ? { itemTitle: result.itemTitle }
      : {}),
    ...(maskedValues ? { values: maskedValues } : {}),
  };
}

/** 从宿主下发的 `state.reply.values` 还原定格态 `CardState`。同时兼容结构化快照与扁平字段表。 */
export function cardStateFromReply(
  card: Card,
  actions: CardActionDescriptor[],
  replyValues: SurfaceValues,
): CardState {
  const hasEnvelope = isPlainRecord(replyValues.action);
  if (hasEnvelope) {
    const fieldValues = isPlainRecord(replyValues.values)
      ? { ...replyValues.values }
      : undefined;
    const result: CardActionResult = {
      action: replyValues.action as Record<string, unknown>,
      ...(typeof replyValues.actionId === 'string' ? { actionId: replyValues.actionId } : {}),
      ...(typeof replyValues.actionName === 'string' ? { actionName: replyValues.actionName } : {}),
      ...(typeof replyValues.buttonText === 'string' ? { buttonText: replyValues.buttonText } : {}),
      ...(typeof replyValues.itemTitle === 'string' ? { itemTitle: replyValues.itemTitle } : {}),
      ...(fieldValues ? { values: fieldValues, fields: fieldValues } : {}),
    };
    return {
      id: SURFACE_RECORD_ID,
      card,
      actions,
      status: 'done',
      ...(fieldValues ? { values: fieldValues } : {}),
      result,
    };
  }

  const flatValues = { ...replyValues };
  return {
    id: SURFACE_RECORD_ID,
    card,
    actions,
    status: 'done',
    values: flatValues,
    result: {
      action: {},
      values: flatValues,
      fields: flatValues,
    },
  };
}

/** 构造未定格卡片的初始 `CardState`（叠加恢复的草稿值）。 */
export function buildOpenCardRecord(
  card: Card,
  actions: CardActionDescriptor[],
  draft: SurfaceValues | null,
): CardState {
  const base: CardState = {
    id: SURFACE_RECORD_ID,
    card,
    actions,
    status: 'open',
    version: 0,
  };
  if (!draft || Object.keys(draft).length === 0) return base;
  const cleanDraft = stripPasswordFields(card, draft);
  if (Object.keys(cleanDraft).length === 0) return base;
  const applied = applyCardValues(base, card, { values: cleanDraft }, { now: 'initial-draft' });
  if ('record' in applied) {
    return { ...applied.record, id: SURFACE_RECORD_ID, version: 0 };
  }
  return base;
}

/** 安全截断字符串到最大 UTF-16 长度，不拆断代理对。 */
export function truncateMessageText(
  text: string,
  maxLength = MAX_SURFACE_MESSAGE_LENGTH,
): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, maxLength);
  let cut = maxLength - 1;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1;
  }
  return `${text.slice(0, cut)}…`;
}

/** 安全截断字符串到最大 UTF-8 字节数。 */
export function truncateUtf8(text: string, maxBytes = MAX_SURFACE_TEXT_BYTES): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (encoder.encode(text.slice(0, mid)).length <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = lo;
  if (cut > 0) {
    const prev = text.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut);
}

export interface SubmitEvaluation {
  ok: true;
  record: CardState;
  text: string;
  values: SurfaceValues;
}

export interface SubmitEvaluationError {
  ok: false;
  message: string;
  final?: boolean;
}

/** 经库自带的 `applyCardAction` 与 `cardAnswerText` 计算本次提交的定格记录与发往宿主的载荷。 */
export function evaluateCardSubmit(
  openRecord: CardState,
  card: Card,
  request: CardActionRequest,
  locale: 'zh' | 'en',
): SubmitEvaluation | SubmitEvaluationError {
  const outcome = applyCardAction(openRecord, card, request);
  if ('conflict' in outcome) {
    return { ok: false, message: locale === 'zh' ? '卡片已提交' : 'Card already submitted', final: true };
  }
  if ('error' in outcome) {
    return { ok: false, message: outcome.error, final: false };
  }
  const rawAnswer = cardAnswerText(card, outcome.record, { locale }).trim();
  const fallback =
    request.button_text?.trim() || (locale === 'zh' ? '已提交卡片' : 'Submitted card');
  const text = truncateMessageText(rawAnswer || fallback, MAX_SURFACE_MESSAGE_LENGTH);
  const values = encodeReplyValues(card, outcome.record);
  return {
    ok: true,
    record: { ...outcome.record, id: SURFACE_RECORD_ID },
    text,
    values,
  };
}

/** 使用库自带的 `cardPhase` 统一推导卡片生命周期阶段。 */
export function deriveCardPhase(
  segment: CardSegment,
  record: CardState,
  complete: boolean,
): CardPhase {
  return cardPhase(segment, record, { streaming: !complete });
}

/** 计算供复制、搜索与导出的纯文本版（优先反映当前填写值或定格快照）。 */
export function computeSurfacePlainText(
  source: string,
  record: CardState,
  liveValues?: Record<string, unknown>,
): string {
  const effectiveRecord: CardState =
    record.status === 'open' && liveValues && Object.keys(liveValues).length > 0
      ? { ...record, values: { ...(record.values ?? {}), ...liveValues } }
      : record;
  return truncateUtf8(replyPlainText(source, [effectiveRecord]), MAX_SURFACE_TEXT_BYTES);
}

/** 将宿主按 `surface/asset` 返回的二进制载荷解码为 UTF-8 文本。 */
export function decodeAssetText(data: ArrayBuffer | ArrayBufferView): string {
  const bytes = ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * 按需经宿主协议请求 Mermaid 运行时附带文件，供 `simple-intelligent-ui` 的
 * `mermaid={{ loadMermaid }}` 在卡片实际含流程图代码块时才触发。
 * 成功结果在当前页面生命周期内复用，失败后清掉缓存以便重试。
 */
export function createMermaidAssetLoader(
  client: Pick<SurfaceClient, 'loadAsset'>,
  assetPath: string = MERMAID_ASSET_PATH,
): () => Promise<string> {
  let pending: Promise<string> | null = null;
  return () => {
    if (!pending) {
      pending = client
        .loadAsset(assetPath)
        .then((res) => {
          const data = res?.data;
          if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
            throw new Error('Mermaid asset response did not contain binary data');
          }
          const code = decodeAssetText(data);
          if (!code.trim()) {
            throw new Error('Mermaid asset is empty');
          }
          return code;
        })
        .catch((err) => {
          pending = null;
          throw err;
        });
    }
    return pending;
  };
}

/** 为降级/写断的卡片生成用户点击「让 agent 重画」后发出的简短普通消息。 */
export function buildRedrawMessage(card: Card, locale: 'zh' | 'en'): string {
  const rawTitle = cardTitle(card)
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const title = rawTitle.length > 80 ? `${rawTitle.slice(0, 79)}…` : rawTitle;
  const text =
    locale === 'zh'
      ? title
        ? `请把「${title}」这张卡片完整重写一遍。`
        : '请把上面这张卡片完整重写一遍。'
      : title
        ? `Please redraw the "${title}" card completely.`
        : 'Please redraw the card above completely.';
  return truncateMessageText(text, MAX_SURFACE_MESSAGE_LENGTH);
}
