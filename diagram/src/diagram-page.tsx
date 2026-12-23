import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { MermaidDiagram } from 'simple-intelligent-ui/mermaid';

import { getDiagramMessages, isChineseLocale } from './messages';
import { createMermaidRuntimeLoader } from './runtime-loader';
import {
  observeContentHeight,
  type ContentHeightHandle,
  type SurfaceClient,
  type SurfaceState,
} from '../../cards/src/surface-client.mjs';

const INTERACTIVE_ENTRY_SELECTOR = '.siu-mmd-entry.is-interactive';
const VIEWER_SELECTOR = '.siu-mmd-viewer';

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

export interface DiagramSurfaceAppProps {
  client: SurfaceClient;
}

export function DiagramSurfaceApp({ client }: DiagramSurfaceAppProps) {
  const [surfaceState, setSurfaceState] = useState<SurfaceState | null>(null);

  const contentRef = useRef<HTMLDivElement | null>(null);
  const heightHandleRef = useRef<ContentHeightHandle | null>(null);
  const lastReportedTextRef = useRef('');
  const wasExpandedRef = useRef(false);
  const isExpandedRef = useRef(false);
  const requestedExpandRef = useRef(false);
  const viewerWasOpenRef = useRef(false);

  const reducedMotion = usePrefersReducedMotion();
  const loadMermaid = useMemo(() => createMermaidRuntimeLoader(client), [client]);

  useEffect(() => {
    let active = true;
    const unsubscribe = client.onState((nextState) => {
      if (!active) return;
      setSurfaceState(nextState);
    });

    void client.ready().then(
      (result) => {
        if (!active) return;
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

  useEffect(() => {
    if (!surfaceState) return;
    applyHostTheme(surfaceState.theme, surfaceState.locale);
  }, [surfaceState?.theme, surfaceState?.locale]);

  const displayMode = surfaceState?.layout.displayMode ?? 'inline';
  const expandedHeight = surfaceState?.layout.height;
  isExpandedRef.current = displayMode === 'expanded';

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
      requestedExpandRef.current = false;
      heightHandleRef.current?.reset();
      const viewer = document.querySelector(VIEWER_SELECTOR);
      if (viewer) {
        viewer.querySelector<HTMLButtonElement>('.siu-mmd-vbtn-close')?.click();
      }
    }
  }, [client, displayMode, expandedHeight]);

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

  useEffect(() => {
    if (!surfaceState?.content.complete) return;
    const text = surfaceState.content.text;
    if (text === lastReportedTextRef.current) return;
    lastReportedTextRef.current = text;
    void client.reportText(text).catch(() => {
      if (lastReportedTextRef.current === text) {
        lastReportedTextRef.current = '';
      }
    });
  }, [client, surfaceState?.content.text, surfaceState?.content.complete]);

  useEffect(() => {
    if (!surfaceState || typeof MutationObserver === 'undefined') return;
    const syncViewer = () => {
      const open = Boolean(document.querySelector(VIEWER_SELECTOR));
      if (open) {
        viewerWasOpenRef.current = true;
        return;
      }
      if (viewerWasOpenRef.current) {
        viewerWasOpenRef.current = false;
        if (requestedExpandRef.current || isExpandedRef.current) {
          requestedExpandRef.current = false;
          void client.requestDisplayMode('inline').catch(() => {});
        }
      }
    };
    syncViewer();
    const observer = new MutationObserver(syncViewer);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [client, Boolean(surfaceState)]);

  const requestExpand = useCallback(() => {
    if (surfaceState?.layout.displayMode === 'expanded') return;
    requestedExpandRef.current = true;
    void client.requestDisplayMode('fullscreen').catch(() => {
      requestedExpandRef.current = false;
    });
  }, [client, surfaceState?.layout.displayMode]);

  const handleClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(INTERACTIVE_ENTRY_SELECTOR)) return;
      if (target.closest('a')) return;
      requestExpand();
    },
    [requestExpand],
  );

  const handleKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(INTERACTIVE_ENTRY_SELECTOR)) return;
      requestExpand();
    },
    [requestExpand],
  );

  if (!surfaceState) {
    return null;
  }

  const source = surfaceState.content.text;
  const complete = surfaceState.content.complete;
  const dark = surfaceState.theme.colorScheme === 'dark';
  const lang = isChineseLocale(surfaceState.locale) ? 'zh' : 'en';
  const messages = getDiagramMessages(surfaceState.locale);
  const emptySource = complete && !source.trim();
  const rootStyle =
    displayMode === 'expanded' && expandedHeight && expandedHeight > 0
      ? { minHeight: `${expandedHeight}px` }
      : undefined;

  return (
    <div
      ref={contentRef}
      className="agentre-diagram-root"
      data-reduced-motion={reducedMotion ? 'true' : undefined}
      data-expanded={displayMode === 'expanded' ? 'true' : undefined}
      style={rootStyle}
      onClickCapture={handleClickCapture}
      onKeyDownCapture={handleKeyDownCapture}
    >
      {emptySource ? (
        <figure
          className="siu-mmd siu-mmd-failed"
          data-theme={dark ? 'dark' : 'light'}
          data-state="failed"
          aria-label={lang === 'zh' ? 'Mermaid 图表' : 'Mermaid diagram'}
        >
          <div className="siu-mmd-error" role="status">
            <span>{messages.emptySource}</span>
          </div>
          <pre className="siu-mmd-src" tabIndex={0}>
            <code>{source}</code>
          </pre>
        </figure>
      ) : (
        <MermaidDiagram
          source={source}
          loadMermaid={loadMermaid}
          streaming={!complete}
          dark={dark}
          lang={lang}
          motion={reducedMotion ? { preset: 'none' } : undefined}
        />
      )}
    </div>
  );
}
