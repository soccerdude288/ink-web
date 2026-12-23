// ===========================================================================
// Texture-paint performance primitives shared by Arm3D and Back3D.
//
// The problem: every pointermove during a layer drag repainted
// the FULL 1024x2048 decal canvas with shadowBlur=24 per layer and re-uploaded
// ~8MB to the GPU — per input event, not per displayed frame — and that IS the
// drag lag, on phones where Safari already kills
// tabs that use too much memory.
//
// Two pieces live here:
//
//  1. createPaintScheduler — a rAF dirty-flag scheduler (NOT a throttle). Any
//     number of paint requests inside one animation frame coalesce into ONE
//     paint that always reads the LATEST state (callers read their inputs
//     through a ref at flush time, so the last state always wins). 'full'
//     quality outranks 'fast' when both are requested in the same frame.
//
//  2. SpriteCache — per-layer offscreen sprites with the drop shadow BAKED IN,
//     so the per-frame composite during a gesture is plain drawImage calls
//     with zero shadowBlur work. Keyed by content identity + quantized size;
//     LRU-bounded by BOTH entry count and approximate bytes (conservative on
//     purpose — this cache feeds the same GPU/canvas memory pool that OOM-
//     killed iOS Safari tabs before). Evicted canvases are explicitly zeroed
//     so Safari releases the backing store immediately instead of at GC time.
//
// The fast sprite path is used ONLY while a gesture is live; every gesture
// end (and every non-gesture repaint) goes through the original full-quality
// painter, so any cache shortcut (quantized bake size, shadow rotating with
// the sprite) never persists visually.
// ===========================================================================

export type PaintQuality = 'full' | 'fast';

export type PaintScheduler = {
  /** Mark the texture dirty; the paint runs at most once per animation frame. */
  request: (quality: PaintQuality) => void;
  /** Cancel any pending frame and refuse further requests (unmount). */
  dispose: () => void;
};

export function createPaintScheduler(run: (quality: PaintQuality) => void): PaintScheduler {
  let pending: PaintQuality | null = null;
  let raf = 0;
  let disposed = false;
  return {
    request(quality) {
      if (disposed) return;
      // 'full' sticks: a fast request must never downgrade a same-frame
      // full-quality settle repaint.
      pending = pending === 'full' ? 'full' : quality;
      if (raf !== 0) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const q = pending ?? 'full';
        pending = null;
        run(q);
      });
    },
    dispose() {
      disposed = true;
      if (raf !== 0) cancelAnimationFrame(raf);
      raf = 0;
      pending = null;
    },
  };
}

// ---------------------------------------------------------------------------
// Sprite cache
// ---------------------------------------------------------------------------

// Must cover the baked shadow's reach: shadowBlur 24 + shadowOffsetY 6 (the
// exact values drawLayerOnTexture / drawBackLayer use) never bleeds past
// 24 + 6 = 30px; 32 keeps the arithmetic round.
export const SPRITE_PAD = 32;

// Bake sizes are quantized so a live pinch-resize re-bakes the one resized
// layer every ~32px of growth instead of every frame, and unrelated sizes
// share entries. The composite drawImage scales the sprite to the exact
// destination rect (≤ one quantum of scaling — invisible mid-gesture, and
// gesture end always re-renders at full quality anyway).
const SPRITE_QUANTUM = 32;
// A sprite never needs to out-resolve the texture it composites into
// (1024-wide canvas); capping the bake dimension also caps worst-case entry
// memory at ~(1024+64)^2*4 ≈ 4.7MB.
const SPRITE_MAX_DIM = 1024;

export const quantizeSpriteDim = (px: number): number =>
  Math.max(
    SPRITE_QUANTUM,
    Math.min(SPRITE_MAX_DIM, Math.ceil(px / SPRITE_QUANTUM) * SPRITE_QUANTUM),
  );

export type Sprite = {
  canvas: HTMLCanvasElement;
  /** Content box size in px (canvas is contentW+2·SPRITE_PAD wide, etc.). */
  contentW: number;
  contentH: number;
};

/**
 * Draw the layer's CONTENT into the given rect. The ctx arrives with the
 * standard layer drop shadow pre-set (color/blur/offsetY); the closure may
 * reset ctx.shadowBlur for parts that must not cast (e.g. placeholder labels).
 */
export type SpriteContentPainter = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
) => void;

const MAX_ENTRIES = 20;
const MAX_BYTES = 24 * 1024 * 1024; // ~24MB of RGBA backing store, tops

export class SpriteCache {
  // Map iteration order = insertion order; get() re-inserts to keep it LRU.
  private entries = new Map<string, Sprite>();
  private bytes = 0;
  private maxEntries: number;
  private maxBytes: number;

  constructor(maxEntries = MAX_ENTRIES, maxBytes = MAX_BYTES) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Return the cached sprite for `key`, baking it via `drawContent` on a miss.
   * Returns null only if a 2D context can't be created (caller falls back to
   * the slow path).
   */
  getOrBake(
    key: string,
    contentW: number,
    contentH: number,
    drawContent: SpriteContentPainter,
  ): Sprite | null {
    const hit = this.entries.get(key);
    if (hit) {
      // Refresh recency.
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    const canvas = document.createElement('canvas');
    canvas.width = contentW + 2 * SPRITE_PAD;
    canvas.height = contentH + 2 * SPRITE_PAD;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    // The same shadow drawLayerOnTexture/drawBackLayer set per layer, baked
    // once here instead of re-blurred on every composite frame.
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 6;
    drawContent(ctx, SPRITE_PAD, SPRITE_PAD, contentW, contentH);
    const sprite: Sprite = { canvas, contentW, contentH };
    this.entries.set(key, sprite);
    this.bytes += canvas.width * canvas.height * 4;
    this.evictOverBudget();
    return sprite;
  }

  private evictOverBudget(): void {
    while (
      this.entries.size > this.maxEntries ||
      (this.bytes > this.maxBytes && this.entries.size > 1)
    ) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.release(oldestKey);
    }
  }

  private release(key: string): void {
    const sprite = this.entries.get(key);
    if (!sprite) return;
    this.entries.delete(key);
    this.bytes -= sprite.canvas.width * sprite.canvas.height * 4;
    // Zeroing the dimensions releases the backing store immediately (Safari
    // holds canvas memory until GC otherwise — the known iOS OOM feeder).
    sprite.canvas.width = 0;
    sprite.canvas.height = 0;
  }

  clear(): void {
    for (const key of [...this.entries.keys()]) this.release(key);
    this.bytes = 0;
  }
}
