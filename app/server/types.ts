import type { ProviderId } from './env.js';

/** What the frontend POSTs to /api/generate. */
export type ServerGenRequest = {
  prompt: string;
  widthCm: number;
  heightCm: number;
  variants?: number;
  /** Optional override; otherwise server picks via env priority. */
  provider?: ProviderId;
  /**
   * Reference images encoded as data URLs (data:image/png;base64,…). In 'text'
   * mode each reference goes through vision-to-prompt enrichment server-side
   * before the image-generation call (order preserved in descriptions output).
   * In 'photo' mode references[0] is the SOURCE image being transformed into
   * linework.
   */
  references?: string[];
  /**
   * Generation mode. 'text' = text→image via the generations endpoint. 'photo' =
   * photo→linework via the image-conditioned edits endpoint (OpenAI) or img2img
   * (fal), using references[0] as the source. Defaults to 'text'.
   */
  mode?: 'text' | 'photo';
  /**
   * Photo-mode fidelity for fal img2img (0.3–0.95, higher = closer to the
   * source). gpt-image-1's edits endpoint has NO strength param, so this is
   * advisory there and simply ignored.
   */
  strength?: number;
  /**
   * Reproducibility seed used by fal. gpt-image-1 has NO seed param — it is
   * accepted but ignored on the OpenAI paths.
   */
  seed?: number;
  /**
   * Per-request render quality override. The default is deliberately 'low'
   * (see server/providers/openai.ts): a bake-off across six cases found 'low'
   * statistically indistinguishable from the default on ink coverage and
   * background separation while running 2.2x faster — and the default peaked
   * at 53.4s against a 58s client abort, which is a coin flip, not a margin.
   *
   * This exists for the deliberate exception: you've picked the variant you
   * want and you're re-rendering that one properly. Ignored by fal.
   *
   * CEILING, measured 2026-07-26 on the same prompt: low 10.3s, high 78.1s.
   * 'high' therefore CANNOT complete through this API — it blows past both the
   * client's 58s abort (lib/ai/providers/server.ts) and Vercel's 60s function
   * maxDuration (vercel.json), and fails as an opaque timeout after you have
   * already paid for the image. Until generation is async, treat 'high' as
   * out-of-band only (a script, a local run with the abort raised). 'medium'
   * is marginal: it averaged 44.7s and peaked at 53.4s.
   */
  quality?: ImageQuality;
};

/** Render qualities the OpenAI image endpoints accept. */
export const IMAGE_QUALITIES = ['low', 'medium', 'high'] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];

/** Narrow untrusted input to a real quality, or undefined to take the default.
 *  'high' is refused here: it can't finish inside the function's time limit, so
 *  a request for it only ever buys an image nobody receives. */
export function coerceQuality(v: unknown): ImageQuality | undefined {
  return v === 'low' || v === 'medium' ? v : undefined;
}

/**
 * One image returned from /api/generate. We send PNGs as base64 so the response
 * is a single JSON blob (no extra blob-URL plumbing on the client). At 1024×1024
 * PNG that's ~1-3MB of base64 per image — fine for a local-only POC.
 */
export type ServerGenResult = {
  id: string;
  pngBase64: string;
  widthCm: number;
  heightCm: number;
  prompt: string;
  provider: 'openai' | 'fal' | 'placeholder';
  createdAt: number;
};

export type HealthResponse = {
  ok: true;
  providers: ProviderId[];
  defaultProvider: ProviderId;
  /** True when the server can run assistant chat turns (OpenAI key present). */
  chat: boolean;
};
