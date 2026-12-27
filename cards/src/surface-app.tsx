import { useEffect, useState } from 'react';

import { CardSurfaceApp } from './card-page.tsx';
import { DiagramSurfaceApp } from './diagram-page.tsx';
import type { SurfaceClient, SurfaceState } from './surface-client.ts';

/** 每段内容是一个独立页面：标签画成卡片，代码块画成流程图。 */
export function SurfaceApp({ client }: { client: SurfaceClient }) {
  const [claim, setClaim] = useState<SurfaceState['content']['claim'] | null>(null);

  useEffect(() => {
    let active = true;
    client.ready().then(
      ({ state }) => {
        if (active) setClaim(state.content.claim);
      },
      (error) => {
        if (active) client.reportError(error instanceof Error ? error.message : String(error), 'init');
      },
    );
    return () => {
      active = false;
    };
  }, [client]);

  if (!claim) return null;
  return claim.placement === 'fence' ? (
    <DiagramSurfaceApp client={client} />
  ) : (
    <CardSurfaceApp client={client} />
  );
}
