// Typed fetch wrappers for the identity + sharing API (handles, per-draft
// grants, incoming shares). Kept out of the components so the share dialog,
// the drafts menu, settings, and collabSync all speak one dialect —
// and so error mapping happens once, off a typed ApiError instead of ad-hoc
// response probing. Auth is the httpOnly session cookie on same-origin
// requests; nothing here ever handles a credential.

export type ShareRole = 'view' | 'edit';

/** GET /api/handle/check result (mirrors server handles.checkHandle). */
export type HandleCheck = {
  valid: boolean;
  available: boolean;
  reason?: 'invalid' | 'reserved' | 'taken';
};

/** One grant on a draft I own (GET /api/drafts/:id/shares row). */
export type ShareGrant = {
  handle: string;
  displayName: string | null;
  role: ShareRole;
  createdAt: number;
};

/** One draft shared TO me (GET /api/shares/in row). */
export type IncomingShare = {
  ownerHandle: string;
  draftId: string;
  draftName: string;
  role: ShareRole;
  /** Owner deleted the draft; the row lingers until I dismiss it. */
  tombstone?: boolean;
};

/** Non-2xx API response, with the parsed body kept for error mapping. */
export class ApiError extends Error {
  status: number;
  /** The server's `error` string when the body carried one. */
  code?: string;
  /** Handle-rename cooldown remainder (403 cooldown responses only). */
  retryAfterDays?: number;
  constructor(status: number, body: { error?: string; retryAfterDays?: number } | null) {
    super(body?.error ?? `request failed (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.error;
    this.retryAfterDays = body?.retryAfterDays;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { credentials: 'same-origin', ...init });
  let body: unknown = null;
  try {
    body = await r.json();
  } catch {
    // Non-JSON body (proxy error page etc.) — the status alone has to do.
  }
  if (!r.ok) {
    throw new ApiError(r.status, (body ?? null) as { error?: string; retryAfterDays?: number } | null);
  }
  return body as T;
}

const enc = encodeURIComponent;

// --- handles -----------------------------------------------------------------

export function checkHandle(h: string): Promise<HandleCheck> {
  return req<HandleCheck>(`/api/handle/check?h=${enc(h)}`);
}

/** Claim (or rename to) `h`. Throws ApiError: 400 invalid/reserved,
 *  403 cooldown (carries retryAfterDays), 409 taken. */
export function claimHandle(h: string): Promise<{ handle: string }> {
  return req<{ handle: string }>('/api/handle/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: h }),
  });
}

/** Handle → public identity. Throws ApiError 404 when unclaimed. */
export function resolveUser(handle: string): Promise<{ handle: string; displayName: string | null }> {
  return req(`/api/users/resolve?handle=${enc(handle)}`);
}

// --- grants on drafts I own ----------------------------------------------------

export function listShares(draftId: string): Promise<ShareGrant[]> {
  return req<ShareGrant[]>(`/api/drafts/${enc(draftId)}/shares`);
}

/** Create a grant, or change an existing grantee's role (same POST — the
 *  server upserts by handle). Throws ApiError: 404 unclaimed handle,
 *  400 self-share / grant limit. */
export function addShare(draftId: string, handle: string, role: ShareRole): Promise<unknown> {
  return req(`/api/drafts/${enc(draftId)}/shares`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle, role }),
  });
}

export function removeShare(draftId: string, handle: string): Promise<unknown> {
  return req(`/api/drafts/${enc(draftId)}/shares/${enc(handle)}`, { method: 'DELETE' });
}

// --- drafts shared with me ------------------------------------------------------

export function listSharesIn(): Promise<IncomingShare[]> {
  return req<IncomingShare[]>('/api/shares/in');
}

/** Leave a shared draft / dismiss a tombstone — the grantee's only
 *  grant-mutation surface (it names only themselves). */
export function leaveShare(ownerHandle: string, draftId: string): Promise<unknown> {
  return req(`/api/shares/in/${enc(ownerHandle)}/${enc(draftId)}`, { method: 'DELETE' });
}
