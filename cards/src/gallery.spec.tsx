import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import galleryFixtures from '../test/fixtures/gallery-0.6.0.json';
import { CardSurfaceApp } from './card-page';
import type { SurfaceClient, SurfaceState } from './surface-client.mjs';

interface GalleryEntry {
  id: string;
  tag: string;
  diagramGroup: string | null;
  en: string;
  zh: string;
}

const GALLERY = galleryFixtures as GalleryEntry[];

function createSilentHost(text: string, locale: string) {
  const errors: string[] = [];
  let unrecognized = false;
  let plainText = '';

  const state: SurfaceState = {
    content: { text, complete: true },
    theme: { colorScheme: 'light', tokens: {} },
    locale,
    layout: { displayMode: 'inline', width: 540 },
    interaction: { canSend: true },
    reply: null,
    config: {},
  };

  const client: SurfaceClient = {
    async ready() {
      return { protocolVersion: 1, draft: null, state };
    },
    getState: () => state,
    onState: () => () => {},
    async send() {},
    async saveDraft() {},
    async reportText(value) {
      plainText = value;
    },
    async openLink() {},
    async requestDisplayMode(mode) {
      return { mode };
    },
    async loadAsset() {
      throw new Error('not implemented');
    },
    reportUnrecognized() {
      unrecognized = true;
    },
    reportSize() {},
    reportError(message) {
      errors.push(message);
    },
    dispose() {},
  };

  return {
    client,
    get errors() {
      return errors;
    },
    get unrecognized() {
      return unrecognized;
    },
    get plainText() {
      return plainText;
    },
  };
}

afterEach(() => {
  cleanup();
});

describe('simple-intelligent-ui v0.6.0 gallery samples', () => {
  const cardSamples = GALLERY.filter((item) => item.en.includes('<card'));
  const nonCardSamples = GALLERY.filter((item) => !item.en.includes('<card'));

  it('covers all 63 gallery items from v0.6.0', () => {
    expect(GALLERY.length).toBe(63);
    expect(cardSamples.length).toBeGreaterThanOrEqual(40);
  });

  for (const item of cardSamples) {
    for (const lang of ['en', 'zh'] as const) {
      it(`renders card gallery sample "${item.id}" (${lang}) without error`, async () => {
        const host = createSilentHost(item[lang], lang === 'zh' ? 'zh-CN' : 'en-US');
        const { container } = render(<CardSurfaceApp client={host.client} />);

        await waitFor(() => {
          expect(container.querySelector('.hc')).toBeTruthy();
          expect(host.plainText.trim().length).toBeGreaterThan(0);
        });
        expect(host.errors).toEqual([]);
        expect(host.unrecognized).toBe(false);
      });
    }
  }

  for (const item of nonCardSamples) {
    it(`reports unrecognized for non-card diagram sample "${item.id}"`, async () => {
      const host = createSilentHost(item.en, 'en-US');
      render(<CardSurfaceApp client={host.client} />);

      await waitFor(() => {
        expect(host.unrecognized).toBe(true);
      });
      expect(host.errors).toEqual([]);
    });
  }
});
