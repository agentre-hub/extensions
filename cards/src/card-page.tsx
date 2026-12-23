import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  CardThemeProvider,
  CardView,
  type CardActionOutcome,
  type CardImageOpen,
  type CardTheme,
} from 'simple-intelligent-ui/react';
import type { CardActionRequest, CardState } from 'simple-intelligent-ui';

import {
  buildOpenCardRecord,
  cardStateFromReply,
  computeSurfacePlainText,
  deriveCardPhase,
  evaluateCardSubmit,
  parseSurfaceCard,
  stripPasswordFields,
} from './card-state';
import { ExpandedImageViewer } from './image-viewer';
import { getSurfaceMessages } from './messages';
import {
  observeContentHeight,
  SurfaceProtocolError,
  type ContentHeightHandle,
  type SurfaceClient,
  type SurfaceState,
  type SurfaceValues,
} from './surface-client.mjs';

const SAFE_URL_RE = /^https?:\/\//i;
const NARROW_WIDTH_PX = 480;

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    return undefined;
  }, []);

  return reduced;
}

function applyHostTheme(theme: SurfaceState['theme'], locale: string): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const scheme = theme.colorScheme === 'dark' ? 'dark' : 'light';
  root.classList.toggle('dark', scheme === 'dark');
  root.dataset.theme = scheme;
  root.style.colorScheme = scheme;
  if (locale) root.lang = locale;
  if (theme.tokens && typeof theme.tokens === 'object') {
    for (const [key, val] of Object.entries(theme.tokens)) {
      if (typeof val !== 'string' || !val.trim()) continue;
      const prop = key.startsWith('--') ? key : `--${key}`;
      root.style.setProperty(prop, val);
    }
  }
}

export interface CardSurfaceAppProps {
  client: SurfaceClient;
}

export function CardSurfaceApp({ client }: CardSurfaceAppProps) {
  const [surfaceState, setSurfaceState] = useState<SurfaceState | null>(null);
  const [initialDraft, setInitialDraft] = useState<SurfaceValues | null>(null);
  const [localSubmitted, setLocalSubmitted] = useState<CardState | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const [viewerDetail, setViewerDetail] = useState<CardImageOpen | null>(null);

  const contentRef = useRef<HTMLDivElement | null>(null);
  const heightHandleRef = useRef<ContentHeightHandle | null>(null);
  const draftValuesRef = useRef<Record<string, unknown>>({});
  const lastReportedTextRef = useRef<string>('');
  const reportedUnrecognizedRef = useRef<string | null>(null);
  const hadHostReplyRef = useRef(false);
  const wasExpandedRef = useRef(false);
  const isExpandedRef = useRef(false);

  const reducedMotion = usePrefersReducedMotion();

  useEffect(() => {
    let active = true;
    const unsubscribe = client.onState((nextState) => {
      if (!active) return;
      setSurfaceState(nextState);
    });

    void client.ready().then(
      (result) => {
        if (!active) return;
        const draft = result.draft && typeof result.draft === 'object' ? { ...result.draft } : null;
        draftValuesRef.current = draft ? { ...draft } : {};
        setInitialDraft(draft);
        setSurfaceState(result.state);
      },
      (error) => {
        if (!active) return;
        client.reportError(error instanceof Error ? error.message : String(error), 'init');
      },
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, [client]);

  // 同步宿主明暗主题、令牌与文档语言
  useEffect(() => {
    if (!surfaceState) return;
    applyHostTheme(surfaceState.theme, surfaceState.locale);
  }, [surfaceState?.theme, surfaceState?.locale]);

  // 当宿主撤回定格（reply 从有值变为 null）时恢复可编辑
  useEffect(() => {
    const hasReply = Boolean(surfaceState?.reply);
    if (hadHostReplyRef.current && !hasReply) {
      setLocalSubmitted(null);
    }
    hadHostReplyRef.current = hasReply;
  }, [surfaceState?.reply]);

  const displayMode = surfaceState?.layout.displayMode ?? 'inline';
  const expandedHeight = surfaceState?.layout.height;
  isExpandedRef.current = displayMode === 'expanded';

  // 宿主收起（expanded → inline）时同步关闭图片查看器并重置内容高度测量
  useEffect(() => {
    if (displayMode === 'expanded') {
      wasExpandedRef.current = true;
      if (expandedHeight && expandedHeight > 0) {
        client.reportSize(expandedHeight);
      }
      return;
    }
    if (wasExpandedRef.current) {
      wasExpandedRef.current = false;
      setViewerDetail(null);
      heightHandleRef.current?.reset();
    }
  }, [client, displayMode, expandedHeight]);

  // 监听内容容器高度变化并去重上报（不产生尺寸循环）
  useEffect(() => {
    const el = contentRef.current;
    if (!el || !surfaceState) return;
    const handle = observeContentHeight(el, client, {
      isPaused: () => isExpandedRef.current,
    });
    heightHandleRef.current = handle;
    return () => {
      handle.disconnect();
      if (heightHandleRef.current === handle) {
        heightHandleRef.current = null;
      }
    };
  }, [client, Boolean(surfaceState)]);

  const parsed = useMemo(() => {
    if (!surfaceState) return null;
    return parseSurfaceCard(surfaceState.content.text, surfaceState.content.complete);
  }, [surfaceState?.content.text, surfaceState?.content.complete]);

  // 内容完整结束后仍无法解析为卡片 → 通知宿主无法识别
  useEffect(() => {
    if (!surfaceState || !parsed) return;
    if (!parsed.unrecognized) {
      reportedUnrecognizedRef.current = null;
      return;
    }
    if (reportedUnrecognizedRef.current === surfaceState.content.text) return;
    reportedUnrecognizedRef.current = surfaceState.content.text;
    client.reportUnrecognized();
  }, [client, parsed, surfaceState]);

  const messages = useMemo(
    () => getSurfaceMessages(surfaceState?.locale),
    [surfaceState?.locale],
  );

  const openRecord = useMemo<CardState | null>(() => {
    if (!parsed?.prepared) return null;
    return buildOpenCardRecord(parsed.prepared.card, parsed.prepared.actions, initialDraft);
  }, [parsed?.prepared, initialDraft]);

  const effectiveRecord = useMemo<CardState | null>(() => {
    if (!parsed?.prepared || !openRecord) return null;
    if (surfaceState?.reply) {
      return cardStateFromReply(
        parsed.prepared.card,
        parsed.prepared.actions,
        surfaceState.reply.values,
      );
    }
    if (localSubmitted) return localSubmitted;
    return openRecord;
  }, [parsed?.prepared, openRecord, surfaceState?.reply, localSubmitted]);

  const phase = useMemo(() => {
    if (!parsed?.segment || !effectiveRecord || !surfaceState) return null;
    return deriveCardPhase(parsed.segment, effectiveRecord, surfaceState.content.complete);
  }, [parsed?.segment, effectiveRecord, surfaceState?.content.complete]);

  // 内容完整结束后持续同步纯文本版供宿主复制、搜索与导出（流式结束后、字段编辑与定格时均更新）
  useEffect(() => {
    if (!surfaceState || !surfaceState.content.complete || !parsed?.segment || !effectiveRecord) {
      return;
    }
    const plain = computeSurfacePlainText(
      surfaceState.content.text,
      effectiveRecord,
      draftValuesRef.current,
    );
    if (!plain || plain === lastReportedTextRef.current) return;
    lastReportedTextRef.current = plain;
    void client.reportText(plain).catch(() => {
      // 文本上报失败时清掉缓存，下次状态变化可重试
      if (lastReportedTextRef.current === plain) {
        lastReportedTextRef.current = '';
      }
    });
  }, [
    client,
    surfaceState?.content.text,
    surfaceState?.content.complete,
    effectiveRecord,
    draftRevision,
    parsed?.segment,
  ]);

  const cardTheme = useMemo<CardTheme>(
    () => ({
      messages: messages.card,
      mermaid: false,
      ...(reducedMotion ? { motion: { preset: 'none' } } : {}),
    }),
    [messages.card, reducedMotion],
  );

  const handleOpenUrl = useCallback(
    (url: string) => {
      if (!SAFE_URL_RE.test(url.trim())) return;
      void client.openLink(url.trim()).catch(() => {
        // 取消或拒绝打开链接由宿主处理
      });
    },
    [client],
  );

  // 拦截卡片 Markdown 中渲染出的 <a href="https://...">，改走宿主 open-link
  const handleContainerClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest('a[href]');
      if (!anchor) return;
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (!SAFE_URL_RE.test(href)) return;
      event.preventDefault();
      handleOpenUrl(href);
    },
    [handleOpenUrl],
  );

  const handleOpenImage = useCallback(
    (detail: CardImageOpen) => {
      void client.requestDisplayMode('fullscreen').then(
        () => {
          setViewerDetail(detail);
        },
        () => {
          // 宿主拒绝放大时不弹出被裁切的浮层
        },
      );
    },
    [client],
  );

  const handleCloseViewer = useCallback(() => {
    setViewerDetail(null);
    void client.requestDisplayMode('inline').catch(() => {});
  }, [client]);

  const handleValuesChange = useCallback(
    async (delta: Record<string, unknown>) => {
      if (!parsed?.prepared) return { ok: true as const };
      const cleanDelta = stripPasswordFields(parsed.prepared.card, delta);
      if (Object.keys(cleanDelta).length === 0) return { ok: true as const };
      const merged = { ...draftValuesRef.current, ...cleanDelta };
      draftValuesRef.current = merged;
      setDraftRevision((n) => n + 1);
      try {
        await client.saveDraft(merged);
      } catch {
        // 草稿保存失败不影响继续填写
      }
      return { ok: true as const };
    },
    [client, parsed?.prepared],
  );

  const handleAction = useCallback(
    async (request: CardActionRequest): Promise<CardActionOutcome> => {
      if (!parsed?.prepared || !openRecord) {
        return { ok: false, message: messages.sendFailed, final: false };
      }
      const evaluated = evaluateCardSubmit(
        openRecord,
        parsed.prepared.card,
        request,
        messages.locale,
      );
      if (!evaluated.ok) {
        return { ok: false, message: evaluated.message, final: evaluated.final };
      }

      try {
        await client.send({ text: evaluated.text, values: evaluated.values });
      } catch (error) {
        if (error instanceof SurfaceProtocolError) {
          if (error.reason === 'already_sent') {
            return { ok: false, message: messages.alreadySent, final: true };
          }
          if (error.reason === 'sending_unavailable') {
            return {
              ok: false,
              message:
                surfaceState?.interaction.reason?.trim() ||
                error.message ||
                messages.sendingUnavailable,
              final: false,
            };
          }
          if (error.reason === 'user_activation_required') {
            return { ok: false, message: messages.userActivationRequired, final: false };
          }
          return {
            ok: false,
            message: error.message && error.message !== error.reason ? error.message : messages.sendFailed,
            final: false,
          };
        }
        return {
          ok: false,
          message: error instanceof Error && error.message ? error.message : messages.sendFailed,
          final: false,
        };
      }

      draftValuesRef.current = {};
      setLocalSubmitted(evaluated.record);
      void client.saveDraft(null).catch(() => {});
      return { ok: true };
    },
    [client, messages, openRecord, parsed?.prepared, surfaceState?.interaction.reason],
  );

  if (!surfaceState || !parsed) {
    return null;
  }

  if (!parsed.segment || !effectiveRecord || !phase) {
    return null;
  }

  const isNarrow =
    surfaceState.layout.width > 0 && surfaceState.layout.width < NARROW_WIDTH_PX;
  const isStreaming = phase === 'streaming';
  const readOnly = Boolean(isStreaming || phase === 'degraded' || !parsed.segment.closed);
  const isFrozen = phase === 'submitted' || phase === 'frozen';
  const disabledReason =
    !isFrozen && !readOnly && !surfaceState.interaction.canSend
      ? surfaceState.interaction.reason?.trim() || messages.sendingUnavailable
      : undefined;

  return (
    <div
      ref={contentRef}
      className="agentre-cards-root"
      data-narrow={isNarrow ? 'true' : undefined}
      data-reduced-motion={reducedMotion ? 'true' : undefined}
      onClick={handleContainerClick}
    >
      <div className="agentre-card-slot" hidden={Boolean(viewerDetail)}>
        <CardThemeProvider value={cardTheme}>
          <CardView
            record={effectiveRecord}
            readOnly={readOnly}
            skeleton={Boolean(isStreaming || parsed.segment.streaming)}
            formulas={isStreaming || !parsed.segment.closed ? false : undefined}
            imagePolicy="click"
            disabledReason={disabledReason}
            onOpenUrl={handleOpenUrl}
            onOpenImage={handleOpenImage}
            onValuesChange={isFrozen || readOnly ? undefined : handleValuesChange}
            onAction={isFrozen || readOnly ? undefined : handleAction}
          />
        </CardThemeProvider>
      </div>
      {viewerDetail ? (
        <ExpandedImageViewer
          detail={viewerDetail}
          messages={messages}
          height={expandedHeight}
          onClose={handleCloseViewer}
        />
      ) : null}
    </div>
  );
}
