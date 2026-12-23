import { useEffect, useState } from 'react';
import { X } from 'lucide-react';

/**
 * Full-screen preview for a flash piece. Tattoo flash is transparent-background
 * linework whose tone varies wildly (bright white, mid grey, near-black), so a
 * single backdrop can't make every piece legible — on the dark grid a grey/dark
 * piece all but disappears. The lightbox shows it big AND lets you swap the
 * backing: dark for bright linework, paper for dark linework, and a skin tone
 * because "how does this read on skin" is the whole point of previewing a
 * tattoo. Defaults to a mid grey, on which both light and dark ink stay visible.
 */
/**
 * Default backing for flash art — a muted warm paper (a notch dimmer than a
 * bright flash-sheet white so it doesn't glare). Most pieces are dark linework
 * on transparent, so paper makes them legible where the dark grid hid them.
 * Exported so the grid thumbnails use the exact same tone as the lightbox.
 */
export const PAPER_BG = '#e9e3d5';

// Exported so PieceSheet (the pieces-grid detail sheet) offers the exact same
// backdrop set — same ids drive the shared `lightbox-bd-{id}` testids.
export const BACKDROPS = [
  { id: 'paper', label: 'paper', css: PAPER_BG },
  { id: 'dark', label: 'dark', css: '#111317' },
  { id: 'grey', label: 'grey', css: '#8b8f96' },
  { id: 'skin', label: 'skin', css: '#c9a07e' },
] as const;

export type Backdrop = (typeof BACKDROPS)[number];

/**
 * Full-screen flash-art lightbox: shows one piece large on a swappable
 * paper / dark / grey / skin backdrop, with caption and close.
 * @category overlays
 */
export function ImageLightbox({
  src,
  caption,
  onClose,
}: {
  src: string;
  caption?: string;
  onClose: () => void;
}) {
  const [bd, setBd] = useState<(typeof BACKDROPS)[number]>(BACKDROPS[0]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // The lightbox often opens ON TOP of another modal (e.g. the assistant)
        // whose own Escape handler would otherwise also fire and tear down the
        // whole conversation. Consume the event in the capture phase so only the
        // lightbox closes.
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    // Lock background scroll while the overlay is open.
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[120] flex flex-col items-center justify-center gap-3 bg-black/80 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="flash preview"
      data-testid="flash-lightbox"
    >
      <button
        className="tap-target absolute right-4 top-4 flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--bg-1)]/85 text-[var(--text-1)] backdrop-blur transition-colors hover:text-[var(--text-0)] active:text-[var(--text-0)]"
        onClick={onClose}
        aria-label="close preview"
        title="close (Esc)"
        data-testid="lightbox-close"
      >
        <X size={18} strokeWidth={1.8} />
      </button>

      <div
        className="flex max-h-[78vh] max-w-[92vw] items-center justify-center overflow-hidden rounded-lg shadow-xl"
        style={{ background: bd.css }}
      >
        <img
          src={src}
          // `||` not `??`: an empty caption must still yield a real alt so the
          // image keeps role="img" (an empty alt makes it decorative).
          alt={caption || 'flash preview'}
          className="max-h-[78vh] max-w-[92vw] object-contain"
          draggable={false}
        />
      </div>

      {caption && (
        <p className="max-w-[92vw] truncate text-center text-xs text-[var(--text-2)]">{caption}</p>
      )}

      <div className="flex items-center gap-2" role="group" aria-label="preview backdrop">
        {BACKDROPS.map((b) => (
          <button
            key={b.id}
            onClick={() => setBd(b)}
            aria-label={`${b.label} backdrop`}
            aria-pressed={bd.id === b.id}
            title={b.label}
            data-testid={`lightbox-bd-${b.id}`}
            className={
              'h-7 w-7 rounded-full border transition-transform ' +
              (bd.id === b.id
                ? 'scale-110 border-[var(--accent)]'
                : 'border-[var(--border)] hover:scale-105')
            }
            style={{ background: b.css }}
          />
        ))}
      </div>
    </div>
  );
}
