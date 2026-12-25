export const SURFACE_PROTOCOL_VERSION: 1;

export type SurfaceColorScheme = 'light' | 'dark';
export type SurfaceValues = Record<string, unknown>;

export interface SurfaceState {
  content: {
    /** 清单 `claims` 里接管了这段内容的那一项。 */
    claim: { placement: string; name: string };
    text: string;
    complete: boolean;
  };
  theme: { colorScheme: SurfaceColorScheme; tokens: Record<string, string> };
  locale: string;
  layout: {
    displayMode: 'inline' | 'fullscreen';
    width: number;
    height?: number;
  };
  interaction: { canSend: boolean; reason?: string };
  reply: { values: SurfaceValues } | null;
  config: Record<string, unknown>;
}

export interface SurfaceReadyResult {
  protocolVersion: number;
  draft: SurfaceValues | null;
  state: SurfaceState;
}

export class SurfaceProtocolError extends Error {
  readonly reason: string;
  constructor(reason: string, message?: string);
}

export interface SurfaceClient {
  ready(): Promise<SurfaceReadyResult>;
  getState(): SurfaceState | null;
  onState(listener: (state: SurfaceState, patch: Partial<SurfaceState>) => void): () => void;
  send(payload: { text: string; values: SurfaceValues }): Promise<void>;
  saveDraft(values: SurfaceValues | null): Promise<void>;
  openLink(url: string): Promise<void>;
  requestDisplayMode(mode: 'inline' | 'fullscreen'): Promise<{ mode: string }>;
  loadAsset(assetPath: string): Promise<{ path: string; data: ArrayBuffer }>;
  reportUnrecognized(): void;
  reportSize(height: number, width?: number): void;
  reportError(message: string, phase?: 'init' | 'runtime'): void;
  dispose(): void;
}

export interface CreateSurfaceClientOptions {
  targetWindow?: Pick<Window, 'postMessage'> | null;
  listenWindow?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
}

export function createSurfaceClient(options?: CreateSurfaceClientOptions): SurfaceClient;

export interface ContentHeightHandle {
  measure(): void;
  reset(): void;
  disconnect(): void;
}

export function observeContentHeight(
  element: HTMLElement,
  client: Pick<SurfaceClient, 'reportSize'>,
  options?: {
    ResizeObserverImpl?: typeof ResizeObserver | null;
    schedule?: (fn: () => void) => number | void;
    cancelSchedule?: (id: unknown) => void;
    isPaused?: () => boolean;
  },
): ContentHeightHandle;
