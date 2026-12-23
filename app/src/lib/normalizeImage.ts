// Shared image normalization for every user upload (Flash custom uploads,
// Flash references, Capture uploads). Raw user Files are unreliable:
//   - iPhone photos carry an EXIF orientation flag; drawn naively they render
//     rotated/mirrored and width/height come out transposed.
//   - Originals are huge (12MP+), which bloats the server blob store (it 413s
//     above 25MB) and inflates any data-URL we hand the AI vision endpoint.
//   - Re-uploading the same picture mints duplicate blobs/tiles.
//
// normalizeImage() solves all three: it bakes EXIF orientation into the
// pixels, downscales to a max edge, re-encodes to a compact format, and
// returns a content hash so call sites can dedup.

import { sha256HexBytes } from './hash';

// Minimal structural type covering the drawImage overload we use, shared by
// CanvasRenderingContext2D and OffscreenCanvasRenderingContext2D. Declared up
// top so both the decode() return type and the canvas helper can reference it.
type CanvasDrawImage = {
  drawImage: (
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ) => void;
};

export type NormalizedImage = {
  /** Re-encoded bytes: EXIF orientation baked in, downscaled, recompressed. */
  blob: Blob;
  /** Corrected pixel width (post-orientation, post-downscale). */
  width: number;
  /** Corrected pixel height. */
  height: number;
  /** sha-256 hex of the OUTPUT blob bytes — stable fingerprint for dedup. */
  hash: string;
  /** Size of the output blob in bytes. */
  bytes: number;
};

export type NormalizeOptions = {
  /** Longest side in px. Never upscales. Default 2048. */
  maxEdge?: number;
  /** Output encoding. Default: see alpha heuristic below. */
  format?: 'image/png' | 'image/jpeg' | 'image/webp';
  /** Quality for lossy formats (jpeg/webp). Default 0.9. */
  quality?: number;
};

// References only feed a text describer (vision → prompt), so they can be
// scaled harder than design-layer uploads, which get composited onto the arm.
export const REFERENCE_MAX_EDGE = 1024;
export const UPLOAD_MAX_EDGE = 2048;

const DEFAULT_MAX_EDGE = 2048;
const DEFAULT_QUALITY = 0.9;

function friendlyDecodeError(): Error {
  // HEIC decodes only on Safari; on Chrome createImageBitmap throws here. We
  // intentionally do NOT pull in a heic polyfill — instead we surface a clear,
  // actionable message and let the call site show it to the user.
  return new Error('Could not read image — try a JPG or PNG');
}

/**
 * Decode `input` to a bitmap with EXIF orientation already applied. The
 * createImageBitmap path is primary; if the browser doesn't support the
 * `imageOrientation` option (it throws), we fall back to an <img> decode,
 * which also honours EXIF orientation in modern browsers.
 */
async function decode(
  input: Blob,
): Promise<{ width: number; height: number; draw: (ctx: CanvasDrawImage, w: number, h: number) => void; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(input, {
        imageOrientation: 'from-image',
      });
      return {
        width: bmp.width,
        height: bmp.height,
        draw: (ctx: CanvasDrawImage, w: number, h: number) =>
          ctx.drawImage(bmp, 0, 0, w, h),
        close: () => bmp.close(),
      };
    } catch {
      // Fall through to the <img> path. Either the option is unsupported or
      // the bytes aren't a decodable image — the <img> attempt disambiguates.
    }
  }

  // Fallback: <img> + object URL. Honours EXIF orientation by default in
  // current browsers (image-orientation: from-image is the CSS initial value).
  const url = URL.createObjectURL(input);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(friendlyDecodeError());
      el.src = url;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) throw friendlyDecodeError();
    return {
      width,
      height,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      close: () => {},
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Structural shape covering both canvas kinds' encode methods. We type the
// canvas loosely (rather than `OffscreenCanvas | HTMLCanvasElement`) because
// some toolchains end up with two unrelated DOM lib declarations of those
// classes, which makes the union impossible to pass to a function.
type EncodableCanvas = {
  getContext(contextId: '2d'): CanvasDrawImage | null;
  convertToBlob?: (opts?: { type?: string; quality?: number }) => Promise<Blob>;
  toBlob?: (cb: (b: Blob | null) => void, type?: string, quality?: number) => void;
};

async function encodeCanvas(
  canvas: EncodableCanvas,
  type: string,
  quality: number,
): Promise<Blob> {
  if (typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type, quality });
  }
  const toBlob = canvas.toBlob;
  if (typeof toBlob !== 'function') throw friendlyDecodeError();
  return new Promise<Blob>((resolve, reject) => {
    toBlob.call(
      canvas,
      (b: Blob | null) => (b ? resolve(b) : reject(friendlyDecodeError())),
      type,
      quality,
    );
  });
}

/**
 * Normalize an uploaded image: EXIF-correct, downscaled, re-encoded, hashed.
 *
 * Format heuristic (when `opts.format` is unset): if the source type is PNG or
 * WebP we output PNG to preserve any alpha channel (flash art is frequently
 * transparent); otherwise we output JPEG, which is much smaller for opaque
 * photos. This is the simpler-but-safe heuristic — we don't sample pixels for
 * real transparency, we trust the source container.
 */
export async function normalizeImage(
  input: Blob,
  opts: NormalizeOptions = {},
): Promise<NormalizedImage> {
  const maxEdge = opts.maxEdge ?? DEFAULT_MAX_EDGE;
  const quality = opts.quality ?? DEFAULT_QUALITY;

  const srcType = (input.type || '').toLowerCase();
  const format =
    opts.format ??
    (srcType.includes('png') || srcType.includes('webp')
      ? 'image/png'
      : 'image/jpeg');

  const decoded = await decode(input);
  try {
    const { width: srcW, height: srcH } = decoded;
    if (!srcW || !srcH) throw friendlyDecodeError();

    // Scale so the longest edge <= maxEdge. Never upscale.
    const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));

    let canvas: EncodableCanvas;
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(outW, outH) as unknown as EncodableCanvas;
    } else {
      const el = document.createElement('canvas');
      el.width = outW;
      el.height = outH;
      canvas = el as unknown as EncodableCanvas;
    }
    const ctx: CanvasDrawImage | null = canvas.getContext('2d');
    if (ctx === null) throw friendlyDecodeError();
    decoded.draw(ctx, outW, outH);

    const blob = await encodeCanvas(canvas, format, quality);
    const buf = await blob.arrayBuffer();
    const hash = await sha256HexBytes(buf);

    return { blob, width: outW, height: outH, hash, bytes: blob.size };
  } finally {
    decoded.close();
  }
}
