import { useEffect, useRef, useState } from 'react';
import { CardIcon, type CardImageOpen } from 'simple-intelligent-ui/react';

import type { SurfacePluginMessages } from './messages.ts';

export interface ExpandedImageViewerProps {
  detail: CardImageOpen;
  messages: SurfacePluginMessages;
  height?: number;
  onClose: () => void;
}

export function ExpandedImageViewer({
  detail,
  messages,
  height,
  onClose,
}: ExpandedImageViewerProps) {
  const [index, setIndex] = useState(detail.index);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const { images } = detail;
  const current = images[index] ?? images[0];

  useEffect(() => {
    setIndex(detail.index);
  }, [detail]);

  useEffect(() => {
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      if (detail.trigger && detail.trigger.isConnected) {
        detail.trigger.focus({ preventScroll: true });
      }
    };
  }, [detail.trigger]);

  if (!current) return null;

  const move = (delta: number) => {
    const next = index + delta;
    if (next < 0 || next >= images.length) return;
    if (next === 0 || next === images.length - 1) {
      closeButtonRef.current?.focus({ preventScroll: true });
    }
    setIndex(next);
  };

  return (
    <div
      ref={rootRef}
      className="agentre-image-viewer"
      style={height && height > 0 ? { height: `${height}px` } : undefined}
      role="dialog"
      aria-modal="true"
      aria-label={current.alt || messages.imageViewerLabel}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          move(-1);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          move(1);
        } else if (event.key === 'Tab') {
          const buttons = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
          );
          if (buttons.length === 0) return;
          const pos = buttons.indexOf(document.activeElement as HTMLButtonElement);
          event.preventDefault();
          const nextIdx = (pos + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
          buttons[nextIdx]?.focus();
        }
      }}
    >
      <button
        ref={closeButtonRef}
        type="button"
        className="agentre-image-viewer-close"
        aria-label={messages.closeImageViewer}
        onClick={onClose}
      >
        <CardIcon name="close" size={18} />
      </button>
      <div className="agentre-image-viewer-stage">
        <img
          key={current.src}
          src={current.src}
          alt={current.alt}
          referrerPolicy="no-referrer"
          className="agentre-image-viewer-img"
        />
      </div>
      <div className="agentre-image-viewer-nav">
        {images.length > 1 ? (
          <button
            type="button"
            className="agentre-image-viewer-btn"
            aria-label={messages.previousImage}
            disabled={index <= 0}
            onClick={() => move(-1)}
          >
            ‹
          </button>
        ) : null}
        <span className="agentre-image-viewer-caption" aria-live="polite">
          {images.length > 1 ? `${index + 1}/${images.length}` : ''}
          {images.length > 1 && current.alt ? ' · ' : ''}
          {current.alt}
        </span>
        {images.length > 1 ? (
          <button
            type="button"
            className="agentre-image-viewer-btn"
            aria-label={messages.nextImage}
            disabled={index >= images.length - 1}
            onClick={() => move(1)}
          >
            ›
          </button>
        ) : null}
      </div>
    </div>
  );
}
