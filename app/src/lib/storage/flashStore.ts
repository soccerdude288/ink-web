// Per-account flash-piece blob store. Delegates to the same server-backed
// blob store as captures, prefixed so the id used by a Layer is unique even
// if a UUID collision ever happened between flash and capture ids (unlikely
// but cheap to enforce).

import { useDraftsStore } from '../../stores/draftsStore';

// Flash blobs share the same /api/blob/:id endpoint as captures; the only
// constraint is that the id matches `[A-Za-z0-9_-]{1,128}`. We prefix to keep
// flash blobs trivially separable from capture blobs in `~/.ink/blobs/<hash>/`.
// Auth is the session cookie (same-origin), so no header is attached here.
const FLASH_PREFIX = 'flash-';

function serverId(id: string): string {
  return id.startsWith(FLASH_PREFIX) ? id : `${FLASH_PREFIX}${id}`;
}

export async function putFlashBlob(id: string, blob: Blob): Promise<void> {
  const r = await fetch(`/api/blob/${encodeURIComponent(serverId(id))}`, {
    method: 'PUT',
    headers: { 'content-type': blob.type || 'image/png' },
    body: blob,
  });
  if (!r.ok) throw new Error(`putFlashBlob ${id}: ${r.status}`);
}

export async function getFlashBlob(id: string): Promise<Blob | undefined> {
  const r = await fetch(`/api/blob/${encodeURIComponent(serverId(id))}`);
  if (r.status === 404) return undefined;
  if (!r.ok) throw new Error(`getFlashBlob ${id}: ${r.status}`);
  return await r.blob();
}

// --- collab (shared-draft) blob routes ---------------------------------------
// While a draft someone shared with us is open, its layers reference blobs in
// the OWNER's namespace. The grant-checked collab routes proxy them; ids keep
// the flash- prefix so the storage key shape matches own blobs (the server
// normalizes membership checks both ways).

const enc = encodeURIComponent;

export async function getCollabBlob(
  ownerHandle: string,
  draftId: string,
  id: string,
): Promise<Blob | undefined> {
  const r = await fetch(
    `/api/collab/${enc(ownerHandle)}/${enc(draftId)}/blob/${enc(serverId(id))}`,
  );
  if (!r.ok) return undefined;
  return await r.blob();
}

/** Upload a blob into the shared draft OWNER's namespace (edit role) — the
 *  first half of placing an own-library piece on a foreign draft. */
export async function putCollabBlob(
  ownerHandle: string,
  draftId: string,
  id: string,
  blob: Blob,
): Promise<void> {
  const r = await fetch(
    `/api/collab/${enc(ownerHandle)}/${enc(draftId)}/blob/${enc(serverId(id))}`,
    {
      method: 'PUT',
      headers: { 'content-type': blob.type || 'image/png' },
      body: blob,
    },
  );
  if (!r.ok) throw new Error(`putCollabBlob ${id}: ${r.status}`);
}

/**
 * Resolve any blob-id shape used across the app to its raw bytes:
 *   - "<flashId>"                → this account's blob (via getFlashBlob);
 *                                  while a FOREIGN (shared) draft is open, a
 *                                  plain id that isn't ours falls back to the
 *                                  grant-checked collab blob route.
 *   - "shared:<authorHash>/<id>" → another account's blob via /api/shared/...
 *
 * Returns undefined when the blob is missing / unreachable (404 or bad id),
 * matching getFlashBlob. This is the data-level twin of useImageFromBlobId,
 * which builds an <img> from the same id shapes — non-React callers (refine
 * generation, exports) use this to get a Blob to re-POST.
 */
export async function loadImageBlob(blobId: string): Promise<Blob | undefined> {
  if (blobId.startsWith('shared:')) {
    const rest = blobId.slice('shared:'.length);
    const slash = rest.indexOf('/');
    if (slash < 0) return undefined;
    const authorHash = rest.slice(0, slash);
    const id = rest.slice(slash + 1);
    const r = await fetch(
      `/api/shared/${encodeURIComponent(authorHash)}/${encodeURIComponent(id)}`,
    );
    if (!r.ok) return undefined;
    return await r.blob();
  }
  // Own namespace first (library tiles etc. keep resolving with one request),
  // then — only while a shared draft is open — the collab route for the
  // foreign layers' blobs.
  const own = await getFlashBlob(blobId).catch(() => undefined);
  if (own) return own;
  const ref = useDraftsStore.getState().foreignActive;
  if (ref && !ref.tombstone) return getCollabBlob(ref.ownerHandle, ref.draftId, blobId);
  return undefined;
}
