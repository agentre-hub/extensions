import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SurfaceApp } from './surface-app.tsx';
import type { SurfaceClient, SurfaceState } from './surface-client.ts';

vi.mock('./card-page', () => ({ CardSurfaceApp: () => <p>card page</p> }));
vi.mock('./diagram-page', () => ({ DiagramSurfaceApp: () => <p>diagram page</p> }));

function clientFor(ready: () => Promise<{ state: { content: Pick<SurfaceState['content'], 'claim'> } }>) {
  return { ready, reportError: vi.fn() } as unknown as SurfaceClient & {
    reportError: ReturnType<typeof vi.fn>;
  };
}

const claimed = (placement: string, name: string) =>
  clientFor(async () => ({ state: { content: { claim: { placement, name } } } }));

afterEach(cleanup);

describe('SurfaceApp', () => {
  it.each([
    ['tag', 'card', 'card page'],
    ['fence', 'mermaid', 'diagram page'],
    ['fence', 'mmd', 'diagram page'],
  ])('接管的是 %s:%s 时显示 %s', async (placement, name, shown) => {
    const { container } = render(<SurfaceApp client={claimed(placement, name)} />);
    await waitFor(() => expect(screen.getByText(shown)).toBeTruthy());
    expect(container.querySelectorAll('p')).toHaveLength(1);
  });

  it('握手失败时上报错误，不画任何一种页面', async () => {
    const client = clientFor(() => Promise.reject(new Error('unsupported_version')));
    const { container } = render(<SurfaceApp client={client} />);
    await waitFor(() =>
      expect(client.reportError).toHaveBeenCalledWith('unsupported_version', 'init'),
    );
    expect(container.querySelector('p')).toBeNull();
  });
});
