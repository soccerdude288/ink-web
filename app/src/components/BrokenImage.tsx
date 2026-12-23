import { ImageOff, RotateCcw } from 'lucide-react';

/**
 * Broken-image placeholder for useImageFromBlobId's 'error' state (missing blobs used to spin forever, indistinguishable from loading).
 *
 * Fills the box the <img> would have occupied; the whole placeholder is the
 * retry button. Standard size guarantees a ≥44px target via min-h/min-w;
 * `compact` (tiny layer thumbs) keeps the visual footprint and relies on the
 * app's `.tap-target` coarse-pointer overlay for the 44px hit area.
 *
 * API kept deliberately small — every call site renders:
 *   {status === 'error' ? <BrokenImage onRetry={retry} /> : …}
 */
export function BrokenImage({
  onRetry,
  compact = false,
  label = 'image failed to load',
}: {
  /** useImageFromBlobId's `retry`. */
  onRetry: () => void;
  /** Icon-only variant for thumbnails smaller than 44px. */
  compact?: boolean;
  /** Accessible-name prefix ("— tap to retry" is appended). */
  label?: string;
}) {
  return (
    <button
      type="button"
      aria-label={`${label} — tap to retry`}
      title="tap to retry"
      onClick={(e) => {
        // Cards/rows behind this placeholder have their own tap actions
        // (select layer, open sheet) — a retry tap means retry, nothing else.
        e.stopPropagation();
        onRetry();
      }}
      className={
        'tap-target flex h-full w-full flex-col items-center justify-center gap-1 text-[var(--text-3)] transition-colors hover:text-[var(--text-1)] active:text-[var(--text-1)] ' +
        (compact ? '' : 'min-h-11 min-w-11')
      }
    >
      <ImageOff size={compact ? 12 : 16} strokeWidth={1.6} />
      {!compact && (
        <span className="inline-flex items-center gap-1 text-[10px]">
          <RotateCcw size={10} strokeWidth={1.6} />
          retry
        </span>
      )}
    </button>
  );
}
