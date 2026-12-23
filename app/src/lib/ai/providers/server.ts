// Server-backed FlashProvider. Calls /api/generate on the local Node API
// (mounted by Vite in dev, served by server/index.ts in prod). All keys live
// on the server; the browser never sees them.

import type { FlashGenOpts, FlashGenRequest, FlashGenResult, FlashProvider } from '../types';
import { newFlashId } from '../flashId';

type ServerProviderId = 'openai' | 'fal' | 'placeholder';

type ServerGenResult = {
  id: string;
  pngBase64: string;
  widthCm: number;
  heightCm: number;
  prompt: string;
  provider: ServerProviderId;
  createdAt: number;
};

// gpt-image-1 — especially the image-conditioned EDITS endpoint (refine /
// photo→linework / convert-upload) — can run right up against the serverless
// function's 60s ceiling. Abort a hair before that so a stalled call fails with
// a clear, actionable message instead of the browser's opaque network error
// (Safari says "Load failed", Chrome "Failed to fetch") after an indeterminate
// wait — and so an iOS tab under memory pressure doesn't just hang.
const GENERATE_TIMEOUT_MS = 58_000;

async function postGenerate(body: unknown, external?: AbortSignal): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GENERATE_TIMEOUT_MS);
  // Caller-supplied cancel (the genJobsStore run chip) folds into the same
  // internal controller the timeout uses, so ONE signal reaches fetch.
  const onExternalAbort = () => ctrl.abort();
  if (external?.aborted) ctrl.abort();
  else external?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    return await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch {
    if (external?.aborted) {
      // User-initiated cancel — name it so runners can tell it from a timeout.
      const err = new Error('generation cancelled');
      err.name = 'AbortError';
      throw err;
    }
    if (ctrl.signal.aborted) {
      throw new Error(
        'the image service took too long to respond (over ~60s). complex edits and slow connections can hit this — please try again.',
      );
    }
    // Network-level failure (offline, connection reset, CORS preflight). The
    // browser words these opaquely; surface something the user can act on.
    throw new Error('could not reach the image service — check your connection and try again.');
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

function b64ToBlob(b64: string, mime = 'image/png'): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  // Convert via base64 rather than FileReader to avoid an extra DOM event
  // round-trip — keeps generateFlash deterministic.
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  const b64 = btoa(bin);
  const mime = blob.type || 'image/png';
  return `data:${mime};base64,${b64}`;
}

export const ServerProvider: FlashProvider = {
  id: 'server',
  async generateFlash(req: FlashGenRequest, opts?: FlashGenOpts): Promise<FlashGenResult[]> {
    const mode = req.mode ?? 'text';
    // Convert any attached reference blobs to data URLs so they survive
    // the JSON POST. Capped at 6 to match the UI; size-capped at ~3MB each
    // to avoid blowing the request budget (data URL ≈ 4/3 × raw bytes).
    // In photo mode references[0] is the SOURCE image and is essential, so we
    // always include it (a normalized 2048px source stays well under the
    // server's 25MB body cap even if it exceeds the 3MB vibe-ref budget).
    const refs: string[] = [];
    const incoming = (req.references ?? []).slice(0, 6);
    for (let i = 0; i < incoming.length; i++) {
      const r = incoming[i];
      const isPhotoSource = mode === 'photo' && i === 0;
      if (isPhotoSource || r.size <= 3 * 1024 * 1024) {
        refs.push(await blobToDataUrl(r));
      }
    }

    const body = {
      prompt: req.prompt,
      widthCm: req.constraints.widthCm,
      heightCm: req.constraints.heightCm,
      variants: req.variants,
      references: refs.length > 0 ? refs : undefined,
      // Photo → linework plumbing. seed is advisory (fal only); strength is
      // advisory for openai edits and used by fal img2img.
      mode,
      strength: req.strength,
      seed: req.seed,
    };
    const res = await postGenerate(body, opts?.signal);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`server: ${res.status} ${text.slice(0, 200)}`);
    }
    const payload = (await res.json()) as { results: ServerGenResult[] };
    return Promise.all(
      payload.results.map(async (r): Promise<FlashGenResult> => {
        // Already keyed and capped server-side (server/imaging.ts). Doing it
        // on-device was the iOS Safari OOM: the decode + canvas + getImageData
        // buffers landed on top of the WebGL arm scene and the tab was killed
        // with no catchable error.
        const imageBlob = b64ToBlob(r.pngBase64);
        return {
          id: newFlashId(),
          imageBlob,
          prompt: r.prompt,
          widthCm: r.widthCm,
          heightCm: r.heightCm,
          createdAt: r.createdAt,
          provider: r.provider,
        };
      }),
    );
  },
};
