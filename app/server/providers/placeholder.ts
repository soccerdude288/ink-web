// Server-side placeholder: a tiny generated PNG so the full request→blob→addLayer
// pipeline is exercised even without any AI keys configured.

import type { ServerGenRequest, ServerGenResult } from '../types.js';

const PALETTE = ['#e7563a', '#6e8fd9', '#4ea672', '#d4a24a', '#b06ad9', '#3aa8c8'];

/** 1×1 PNG in the given hex color — small, valid, alpha-aware. */
function tinyPng(hex: string): string {
  // Build a minimal PNG with a single colored pixel. This is intentionally
  // small (~70 bytes base64) — the client sees a real PNG it can place onto
  // the canvas, which proves the wiring without any provider call.
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  // Solid 64×64 image fits inside ~1.5KB base64 — enough resolution to look
  // like a placeholder swatch when stretched.
  const size = 64;
  const px = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    px[i * 4] = r;
    px[i * 4 + 1] = g;
    px[i * 4 + 2] = b;
    px[i * 4 + 3] = 0xdd;
  }
  return rawToPngBase64(px, size, size);
}

/**
 * Distinct "linework" placeholder for photo mode: a white field framed by a
 * black outline rectangle, so the photo→linework flow + e2e can run end-to-end
 * with no API key. Deterministic and dependency-free.
 */
function lineworkPng(): string {
  const size = 64;
  const border = 4;
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      // Black outline rectangle on a pure white interior — reads as linework.
      const onBorder =
        x < border || x >= size - border || y < border || y >= size - border;
      const v = onBorder ? 0x00 : 0xff;
      px[i] = v;
      px[i + 1] = v;
      px[i + 2] = v;
      px[i + 3] = 0xff;
    }
  }
  return rawToPngBase64(px, size, size);
}

export async function generateWithPlaceholder(
  req: ServerGenRequest,
): Promise<ServerGenResult[]> {
  // Photo → linework: simulate a single converted image so the UI flow + e2e
  // can exercise photo mode without any provider key.
  if (req.mode === 'photo') {
    return [
      {
        id: `ph_edit_${Date.now()}_0`,
        pngBase64: lineworkPng(),
        widthCm: req.widthCm,
        heightCm: req.heightCm,
        prompt: req.prompt,
        provider: 'placeholder',
        createdAt: Date.now(),
      },
    ];
  }

  const n = req.variants ?? 6;
  const out: ServerGenResult[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: `ph_${Date.now()}_${i}`,
      pngBase64: tinyPng(PALETTE[i % PALETTE.length]),
      widthCm: req.widthCm,
      heightCm: req.heightCm,
      prompt: req.prompt,
      provider: 'placeholder',
      createdAt: Date.now(),
    });
  }
  return out;
}

// --- Minimal PNG encoder (no deps) ------------------------------------------
// Stdlib zlib is available in Node so we lean on it for IDAT compression.
import { deflateSync } from 'node:zlib';

function crc32(buf: Uint8Array): number {
  let c = ~0 >>> 0;
  for (let n = 0; n < buf.length; n++) {
    c = c ^ buf[n];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (~c) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const len = data.length;
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(len, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function rawToPngBase64(rgba: Buffer, w: number, h: number): string {
  // PNG signature
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // IHDR: w, h, bit-depth 8, colour-type 6 (RGBA), compression 0, filter 0, interlace 0
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // IDAT: each scanline prefixed with filter byte 0 (none)
  const rowSize = w * 4;
  const filtered = Buffer.alloc((rowSize + 1) * h);
  for (let y = 0; y < h; y++) {
    filtered[(rowSize + 1) * y] = 0;
    rgba.copy(filtered, (rowSize + 1) * y + 1, rowSize * y, rowSize * (y + 1));
  }
  const idat = deflateSync(filtered);
  // IEND
  const iend = Buffer.alloc(0);
  const png = Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', iend),
  ]);
  return png.toString('base64');
}
