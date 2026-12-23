// Server-backed blob storage. All reads/writes go through /api/blob/:id; the
// httpOnly session cookie authenticates each same-origin request, so no auth
// header is attached here. Both of a user's devices see the same blobs because
// they hit the same server-side per-account store.
//
// We deliberately do NOT keep an IndexedDB cache here — the server is the
// source of truth and the browser's HTTP cache already handles repeat reads
// (we set `cache-control: private, max-age=3600` on the server response).
// Adding an IDB tier reintroduces "phone shows different image than Mac"
// drift that the whole sync push was meant to eliminate.

function uid(): string {
  const g = globalThis as unknown as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  return (
    Date.now().toString(36) +
    '-' +
    Math.random().toString(36).slice(2, 10)
  );
}

/** Upload a blob and return its server-side id. */
export async function putBlob(blob: Blob): Promise<string> {
  const id = uid();
  const r = await fetch(`/api/blob/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'content-type': blob.type || 'application/octet-stream' },
    body: blob,
  });
  if (!r.ok) throw new Error(`putBlob ${id}: ${r.status}`);
  return id;
}

export async function getBlob(id: string): Promise<Blob | undefined> {
  const r = await fetch(`/api/blob/${encodeURIComponent(id)}`);
  if (r.status === 404) return undefined;
  if (!r.ok) throw new Error(`getBlob ${id}: ${r.status}`);
  return await r.blob();
}

export async function deleteBlob(id: string): Promise<void> {
  await fetch(`/api/blob/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * Ask the server to delete every blob whose id isn't in `keepIds` (blob GC).
 * Best-effort: network errors are swallowed with a warn — GC re-runs on the
 * next hydrate. The server treats an empty keep set as a no-op, but callers
 * should still guard against it (see stateSync.scheduleBlobGc). Returns the
 * parsed {deleted,kept}, or null on any failure.
 */
export async function gcBlobs(
  keepIds: string[],
): Promise<{ deleted: number; kept: number } | null> {
  try {
    const r = await fetch('/api/blob/gc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keep: keepIds }),
    });
    if (!r.ok) return null;
    return (await r.json()) as { deleted: number; kept: number };
  } catch (err) {
    console.warn('gcBlobs (best-effort) failed:', err);
    return null;
  }
}

/** Create a transient object URL for a stored blob. Caller revokes it. */
export async function objectUrlFor(id: string): Promise<string | null> {
  const b = await getBlob(id);
  if (!b) return null;
  return URL.createObjectURL(b);
}
