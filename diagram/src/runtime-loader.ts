import type { MermaidLoader } from 'simple-intelligent-ui/mermaid';

import type { SurfaceClient } from '../../cards/src/surface-client.mjs';

export const MERMAID_RUNTIME_ASSET = 'ui/mermaid.js';

export function createMermaidRuntimeLoader(
  client: Pick<SurfaceClient, 'loadAsset'>,
): MermaidLoader {
  let cached: Promise<string> | null = null;
  return () => {
    if (!cached) {
      const pending = client.loadAsset(MERMAID_RUNTIME_ASSET).then(({ data }) => {
        const code = new TextDecoder('utf-8').decode(data);
        if (!code.trim()) {
          throw new Error('Mermaid runtime asset is empty');
        }
        return code;
      });
      cached = pending;
      void pending.catch(() => {
        if (cached === pending) cached = null;
      });
    }
    return cached;
  };
}
