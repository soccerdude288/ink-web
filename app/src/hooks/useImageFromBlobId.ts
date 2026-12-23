import { useCallback, useEffect, useState } from 'react';
import { loadImageBlob } from '../lib/storage/flashStore';

/**
 * Resolve a `Layer.imageBlobId` (or library tile's blob id) to a loaded
 * HTMLImageElement. Supports two id shapes:
 *
 *   - "<flashId>"                 → your own account's blob (server-namespaced)
 *   - "shared:<authorHash>/<id>"  → another account's blob via /api/shared/...
 *
 * Returns { img, status, retry } (the old HTMLImageElement|null
 * shape had NO error path, so missing blobs spun forever):
 *
 *   - status 'loading' → show the caller's spinner/skeleton;
 *   - status 'ready'   → `img` is set. Also the no-blob-id case (img null):
 *     "this layer has no image" is a settled state, callers fall back to
 *     their placeholder shape exactly as before;
 *   - status 'error'   → the blob is missing, the fetch failed, or nothing
 *     resolved within TIMEOUT_MS. Render <BrokenImage onRetry={retry} /> —
 *     never an infinite spinner.
 *
 * `retry` re-runs the load (stable identity; safe to hand straight to
 * onClick).
 */
export type BlobImageStatus = 'loading' | 'ready' | 'error';
export type BlobImage = {
  img: HTMLImageElement | null;
  status: BlobImageStatus;
  retry: () => void;
};

// A blob that hasn't resolved in this long is treated as failed — on a phone
// this is the difference between "loading" and "quietly broken forever".
const TIMEOUT_MS = 12_000;

export function useImageFromBlobId(blobId?: string): BlobImage {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [status, setStatus] = useState<BlobImageStatus>(blobId ? 'loading' : 'ready');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!blobId) {
      setImg(null);
      setStatus('ready');
      return;
    }
    let cancelled = false;
    // One outcome per attempt: whichever of {load, failure, timeout} lands
    // first wins; the others become no-ops.
    let settled = false;
    let objectUrl: string | null = null;
    setImg(null);
    setStatus('loading');
    const fail = () => {
      if (cancelled || settled) return;
      settled = true;
      setStatus('error');
    };
    const timer = setTimeout(fail, TIMEOUT_MS);
    (async () => {
      try {
        // Resolves both "<flashId>" and "shared:<authorHash>/<id>" shapes.
        const blob = await loadImageBlob(blobId);
        if (cancelled || settled) return;
        if (!blob) return fail(); // missing blob — the classic forever-spinner
        objectUrl = URL.createObjectURL(blob);
        const next = new Image();
        next.onload = () => {
          if (cancelled || settled) return;
          settled = true;
          clearTimeout(timer);
          setImg(next);
          setStatus('ready');
        };
        next.onerror = fail; // undecodable blob
        next.src = objectUrl;
      } catch {
        fail(); // loadImageBlob threw (network, storage)
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [blobId, attempt]);

  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  return { img, status, retry };
}
