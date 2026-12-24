import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SurfaceProtocolError, type SurfaceClient, type SurfaceState, type SurfaceValues } from '../../cards/src/surface-client.mjs';
import { createMermaidAssetLoader } from '../../cards/src/surface-host';
import { DiagramSurfaceApp, MERMAID_RUNTIME_ASSET } from './diagram-page';

const mockState = vi.hoisted(() => ({
  renders: [] as Array<Record<string, unknown>>,
  loaded: null as string | null,
}));

vi.mock('simple-intelligent-ui/mermaid', async () => {
  const React = await import('react');
  const ReactDOM = await import('react-dom');

  function MockDiagram(props: {
    source: string;
    streaming?: boolean;
    dark?: boolean;
    lang?: string;
    motion?: { preset?: string };
    loadMermaid?: () => Promise<string>;
  }) {
    mockState.renders.push({
      source: props.source,
      streaming: props.streaming,
      dark: props.dark,
      lang: props.lang,
      motion: props.motion,
    });
    const [open, setOpen] = React.useState(false);
    const [copied, setCopied] = React.useState(false);
    const triggerRef = React.useRef<HTMLDivElement | null>(null);
    const wasOpen = React.useRef(false);

    React.useEffect(() => {
      if (open) {
        wasOpen.current = true;
        const closeBtn = document.querySelector<HTMLButtonElement>('[data-mock-viewer-close]');
        closeBtn?.focus();
      } else if (wasOpen.current) {
        wasOpen.current = false;
        triggerRef.current?.focus();
      }
    }, [open]);

    React.useEffect(() => {
      if (props.streaming || !props.source.trim() || !props.loadMermaid) return;
      let active = true;
      void Promise.resolve()
        .then(() => props.loadMermaid!())
        .then(
          (code) => {
            if (active) mockState.loaded = code;
          },
          () => {},
        );
      return () => {
        active = false;
      };
    }, [props.loadMermaid, props.source, props.streaming]);

    const interactive = !props.streaming && Boolean(props.source.trim());
    const zh = props.lang === 'zh';

    return React.createElement(
      'figure',
      {
        className: 'siu-mmd',
        'data-testid': 'mock-diagram',
        'data-theme': props.dark ? 'dark' : 'light',
        'data-streaming': props.streaming ? 'true' : undefined,
      },
      React.createElement(
        'div',
        {
          ref: triggerRef,
          className: `siu-mmd-entry${interactive ? ' is-interactive' : ''}`,
          role: interactive ? 'button' : undefined,
          tabIndex: interactive ? 0 : undefined,
          'aria-label': zh ? '查看大图' : 'View diagram',
          onClick: interactive ? () => setOpen(true) : undefined,
          onKeyDown: interactive
            ? (event: React.KeyboardEvent) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  setOpen(true);
                }
              }
            : undefined,
        },
        React.createElement('div', { className: 'siu-mmd-stage' }),
      ),
      open
        ? ReactDOM.createPortal(
            React.createElement(
              'div',
              {
                className: 'siu-mmd-viewer',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': zh ? '图示' : 'Diagram',
              },
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'siu-mmd-vbtn siu-mmd-vbtn-icon siu-mmd-vbtn-close',
                  'data-mock-viewer-close': 'true',
                  onClick: () => setOpen(false),
                },
                zh ? '关闭' : 'Close',
              ),
              React.createElement(
                'button',
                { type: 'button', onClick: () => setCopied(true) },
                copied ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy',
              ),
              React.createElement(
                'pre',
                null,
                React.createElement('code', null, props.source),
              ),
            ),
            document.body,
          )
        : null,
    );
  }

  return { MermaidDiagram: MockDiagram };
});

interface RecordedCall {
  method: string;
  params: unknown;
}

function makeState(overrides: Partial<SurfaceState> = {}): SurfaceState {
  return {
    content: { text: '', complete: true },
    theme: {
      colorScheme: 'light',
      tokens: {
        foreground: '#18181a',
        'muted-foreground': '#6d6d72',
        primary: '#0969da',
        'primary-soft': '#ddf4ff',
        'field-fill': '#f4f4f2',
        'status-running': '#22a065',
        'status-waiting': '#b45309',
        'status-error': '#d92d20',
      },
    },
    locale: 'zh-CN',
    layout: { displayMode: 'inline', width: 520 },
    interaction: { canSend: false },
    reply: null,
    config: {},
    ...overrides,
  };
}

function createFakeHost(
  initialState: SurfaceState,
  options: {
    asset?: string;
    failAsset?: () => boolean;
  } = {},
) {
  let state = initialState;
  const listeners = new Set<(next: SurfaceState, patch: Partial<SurfaceState>) => void>();
  const calls: RecordedCall[] = [];
  const sizes: number[] = [];

  const client: SurfaceClient = {
    async ready() {
      calls.push({ method: 'surface/ready', params: { protocolVersion: 1 } });
      return { protocolVersion: 1, draft: null, state };
    },
    getState: () => state,
    onState(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(req) {
      calls.push({ method: 'surface/send', params: req });
    },
    async saveDraft(values) {
      calls.push({ method: 'surface/draft', params: { values } });
    },
    async reportText(text) {
      calls.push({ method: 'surface/text', params: { text } });
    },
    async openLink(url) {
      calls.push({ method: 'ui/open-link', params: { url } });
    },
    async requestDisplayMode(mode) {
      calls.push({ method: 'ui/request-display-mode', params: { mode } });
      pushState({
        layout:
          mode === 'fullscreen'
            ? { displayMode: 'expanded', width: 900, height: 700 }
            : { displayMode: 'inline', width: 520 },
      });
      return { mode };
    },
    async loadAsset(assetPath) {
      calls.push({ method: 'surface/asset', params: { path: assetPath } });
      if (options.failAsset?.()) {
        throw new SurfaceProtocolError('asset_unavailable', 'asset_unavailable');
      }
      const text = options.asset ?? '/* mermaid runtime */';
      return { path: assetPath, data: new TextEncoder().encode(text).buffer };
    },
    reportUnrecognized() {
      calls.push({ method: 'surface/unrecognized', params: {} });
    },
    reportSize(height) {
      sizes.push(height);
      calls.push({ method: 'ui/notifications/size-changed', params: { height } });
    },
    reportError(message, phase = 'runtime') {
      calls.push({ method: 'agentre/error', params: { message, phase } });
    },
    dispose() {
      listeners.clear();
    },
  };

  function pushState(patch: Partial<SurfaceState>) {
    state = { ...state, ...patch };
    for (const fn of [...listeners]) {
      fn(state, patch);
    }
  }

  return { client, calls, sizes, pushState };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.documentElement.className = '';
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('style');
  document.documentElement.removeAttribute('lang');
  mockState.renders.length = 0;
  mockState.loaded = null;
});

describe('diagram runtime loader', () => {
  it('requests the declared asset once, decodes UTF-8, and retries after failure', async () => {
    const calls: string[] = [];
    let fail = true;
    const loader = createMermaidAssetLoader(
      {
        async loadAsset(assetPath: string) {
          calls.push(assetPath);
          if (fail) throw new SurfaceProtocolError('asset_unavailable', 'asset_unavailable');
          return { path: assetPath, data: new TextEncoder().encode('运行时源码').buffer };
        },
      },
      MERMAID_RUNTIME_ASSET,
    );

    await expect(loader()).rejects.toBeInstanceOf(SurfaceProtocolError);
    fail = false;
    expect(await loader()).toBe('运行时源码');
    expect(await loader()).toBe('运行时源码');
    expect(calls).toEqual([MERMAID_RUNTIME_ASSET, MERMAID_RUNTIME_ASSET]);
  });
});

describe('DiagramSurfaceApp', () => {
  it('draws while streaming, stops error flicker, reports the source as text only when complete', async () => {
    const partial = 'flowchart TD\n  A[开始] --> B[处理]\n';
    const full = `${partial}  B --> C[完成]\n`;
    const host = createFakeHost(makeState({ content: { text: partial, complete: false } }));

    render(<DiagramSurfaceApp client={host.client} />);

    await waitFor(() => expect(screen.getByTestId('mock-diagram')).toBeTruthy());
    expect(mockState.renders.at(-1)).toMatchObject({ source: partial, streaming: true });
    expect(host.calls.some((c) => c.method === 'surface/text')).toBe(false);
    expect(host.calls.some((c) => c.method === 'surface/unrecognized')).toBe(false);

    act(() => {
      host.pushState({ content: { text: full, complete: false } });
    });
    await waitFor(() =>
      expect(mockState.renders.at(-1)).toMatchObject({ source: full, streaming: true }),
    );
    expect(host.calls.some((c) => c.method === 'surface/text')).toBe(false);

    act(() => {
      host.pushState({ content: { text: full, complete: true } });
    });
    await waitFor(() => expect(mockState.renders.at(-1)).toMatchObject({ streaming: false }));
    await waitFor(() => {
      const textCalls = host.calls.filter((c) => c.method === 'surface/text');
      expect(textCalls).toHaveLength(1);
      expect((textCalls[0]?.params as { text: string }).text).toBe(full);
    });

    // Loading the runtime goes through the host asset RPC, once, and feeds the component loader.
    await waitFor(() => expect(mockState.loaded).toBe('/* mermaid runtime */'));
    expect(
      host.calls.filter(
        (c) =>
          c.method === 'surface/asset' &&
          (c.params as { path: string }).path === MERMAID_RUNTIME_ASSET,
      ),
    ).toHaveLength(1);

    // A changed complete source updates the text version.
    const next = 'flowchart LR\n  X[甲] --> Y[乙]\n';
    act(() => {
      host.pushState({ content: { text: next, complete: true } });
    });
    await waitFor(() => {
      const textCalls = host.calls.filter((c) => c.method === 'surface/text');
      expect(textCalls).toHaveLength(2);
      expect((textCalls[1]?.params as { text: string }).text).toBe(next);
    });
  });

  it('follows the host theme, locale, tokens and reduced motion', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onchange: null,
    })) as unknown as typeof window.matchMedia;

    try {
      const host = createFakeHost(
        makeState({
          content: { text: 'sequenceDiagram\n  用户->>系统: 请求\n', complete: true },
          locale: 'en-US',
          theme: {
            colorScheme: 'dark',
            tokens: { primary: '#58a6ff', foreground: '#f0f6fc' },
          },
        }),
      );

      const { container } = render(<DiagramSurfaceApp client={host.client} />);
      await waitFor(() => expect(screen.getByTestId('mock-diagram')).toBeTruthy());

      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(document.documentElement.style.getPropertyValue('--primary')).toBe('#58a6ff');
      expect(document.documentElement.lang).toBe('en-US');
      expect(mockState.renders.at(-1)).toMatchObject({ dark: true, lang: 'en' });
      expect(mockState.renders.at(-1)?.motion).toMatchObject({ preset: 'none' });
      expect(container.querySelector('[data-reduced-motion="true"]')).toBeTruthy();

      act(() => {
        host.pushState({
          locale: 'zh-CN',
          theme: { colorScheme: 'light', tokens: { primary: '#0969da', foreground: '#18181a' } },
        });
      });
      await waitFor(() => {
        expect(document.documentElement.classList.contains('dark')).toBe(false);
        expect(document.documentElement.dataset.theme).toBe('light');
        expect(mockState.renders.at(-1)).toMatchObject({ dark: false, lang: 'zh' });
      });
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('opens the enlarged viewer through surface expand on click and Enter, then collapses on close', async () => {
    const host = createFakeHost(
      makeState({ content: { text: 'flowchart TD\n  A --> B\n', complete: true } }),
    );

    render(<DiagramSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '查看大图' })).toBeTruthy());

    const entry = screen.getByRole('button', { name: '查看大图' });
    fireEvent.click(entry);

    await waitFor(() =>
      expect(
        host.calls.filter(
          (c) =>
            c.method === 'ui/request-display-mode' &&
            (c.params as { mode: string }).mode === 'fullscreen',
        ),
      ).toHaveLength(1),
    );
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(document.activeElement?.hasAttribute('data-mock-viewer-close')).toBe(true);

    const closeBtn = screen.getByRole('button', { name: '关闭' });
    fireEvent.click(closeBtn);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(
        host.calls.filter(
          (c) =>
            c.method === 'ui/request-display-mode' &&
            (c.params as { mode: string }).mode === 'inline',
        ),
      ).toHaveLength(1),
    );
    await waitFor(() => expect(document.activeElement).toBe(entry));

    entry.focus();
    fireEvent.keyDown(entry, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(
      host.calls.filter(
        (c) =>
          c.method === 'ui/request-display-mode' &&
          (c.params as { mode: string }).mode === 'fullscreen',
      ),
    ).toHaveLength(2);

    // Host collapses on its own (for example via Escape on the outer dialog): the viewer closes.
    act(() => {
      host.pushState({ layout: { displayMode: 'inline', width: 520 } });
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows a short notice with the source area for an empty finished source in both languages', async () => {
    const host = createFakeHost(
      makeState({ content: { text: '   ', complete: true }, locale: 'zh-CN' }),
    );

    render(<DiagramSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(screen.getByRole('status').textContent).toContain('源码为空');
    expect(screen.getByRole('status').closest('figure')?.querySelector('.siu-mmd-src')?.textContent).toBe('   ');

    act(() => {
      host.pushState({ locale: 'en-US', content: { text: '', complete: true } });
    });
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('empty'));
    expect(screen.getByRole('status').closest('figure')?.querySelector('.siu-mmd-src')).toBeTruthy();
  });

  it('reports content height without resize loops, pauses while expanded, and resumes inline', async () => {
    let measuredHeight = 180;
    let observerCallback: (() => void) | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;

    class FakeResizeObserver {
      constructor(callback: () => void) {
        observerCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observerCallback = null;
      }
    }

    const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const offsetHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return this.classList?.contains('agentre-diagram-root') ? measuredHeight : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        return this.classList?.contains('agentre-diagram-root') ? measuredHeight : 0;
      },
    });
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    try {
      const host = createFakeHost(
        makeState({ content: { text: 'flowchart TD\n  A --> B\n', complete: true } }),
      );
      render(<DiagramSurfaceApp client={host.client} />);

      await waitFor(() => expect(host.sizes).toContain(180));
      expect(host.sizes.filter((h) => h === 180)).toHaveLength(1);

      act(() => {
        observerCallback?.();
        observerCallback?.();
      });
      expect(host.sizes.filter((h) => h === 180)).toHaveLength(1);

      measuredHeight = 260;
      act(() => {
        observerCallback?.();
      });
      await waitFor(() => expect(host.sizes).toContain(260));

      const entry = screen.getByRole('button', { name: '查看大图' });
      fireEvent.click(entry);
      await waitFor(() => expect(host.sizes).toContain(700));

      // While expanded, content-size changes are not reported.
      measuredHeight = 300;
      act(() => {
        observerCallback?.();
      });
      expect(host.sizes).not.toContain(300);

      act(() => {
        host.pushState({ layout: { displayMode: 'inline', width: 520 } });
      });
      await waitFor(() => expect(host.sizes).toContain(300));
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
      if (scrollHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeightDescriptor);
      }
      if (offsetHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeightDescriptor);
      }
    }
  });
});
