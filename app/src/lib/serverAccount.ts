// Thin HTTP wrappers around the Hono server's per-account state endpoints.
// All requests go to /api/* on the same origin that served the app, so the
// session cookie rides along automatically — no auth header needed. The `hash`
// argument is the account namespace, used only as the sync identity key (the
// server authenticates from the cookie, not from this value).

export type ServerState = {
  // Wire v2 (multi-draft). A doc is v2 iff `schema >= 2 && typeof drafts ===
  // 'object'`; anything else is a legacy flat v1 doc. New clients always write
  // schema:2 AND keep the flat arm/design/sessions below as a live MIRROR of
  // drafts[mirrorDraftId], so old bundles keep reading a superset doc
  // unchanged (mirror sunsets release N+2). The server never migrates on read.
  schema?: number;
  drafts?: unknown;
  draftOrder?: unknown;
  mirrorDraftId?: unknown;
  arm?: unknown;
  design?: unknown;
  capture?: unknown;
  settings?: unknown;
  library?: unknown;
  sessions?: unknown;
  refine?: unknown;
  assistant?: unknown;
  plans?: unknown;
};

export type StatePull = {
  state: ServerState | null;
  /** Monotonic version the server holds for this account (0 = nothing stored). */
  version: number;
  updatedAt: number;
};

export async function fetchState(_hash: string): Promise<StatePull> {
  const r = await fetch('/api/state');
  if (!r.ok) throw new Error(`state GET: ${r.status}`);
  const json = (await r.json()) as {
    state: ServerState | null;
    version?: number;
    updatedAt?: number;
  };
  return {
    state: json.state ?? null,
    version: json.version ?? 0,
    updatedAt: json.updatedAt ?? 0,
  };
}

export type StatePoll =
  | { changed: false; version: number }
  | { changed: true; state: ServerState | null; version: number; updatedAt: number };

/**
 * Conditional GET for the realtime poll. Sends the version we last saw as
 * If-None-Match; a 304 means nothing changed (cheap, no body), a 200 carries the
 * newer state the caller should adopt.
 */
export async function fetchStateIfNewer(sinceVersion: number): Promise<StatePoll> {
  const r = await fetch('/api/state', {
    headers: { 'If-None-Match': String(sinceVersion) },
    // Don't let the browser serve a cached 200 — we rely on the server's 304.
    cache: 'no-store',
  });
  if (r.status === 304) return { changed: false, version: sinceVersion };
  if (!r.ok) throw new Error(`state GET: ${r.status}`);
  const json = (await r.json()) as {
    state: ServerState | null;
    version?: number;
    updatedAt?: number;
  };
  return {
    changed: true,
    state: json.state ?? null,
    version: json.version ?? 0,
    updatedAt: json.updatedAt ?? 0,
  };
}

export type PushResult =
  | { ok: true; version: number; updatedAt: number }
  | { ok: false; conflict: true; version: number; updatedAt: number; state: ServerState | null };

/**
 * PUT state with optional optimistic-concurrency. When `expectedVersion` is a
 * number it's sent as If-Match; a 409 resolves to `{ok:false, conflict}` with
 * the server's current state (so the caller can merge) rather than throwing.
 * `keepalive` lets an unload-time flush survive the page going away.
 */
export async function pushState(
  _hash: string,
  state: ServerState,
  expectedVersion: number | null = null,
  keepalive = false,
): Promise<PushResult> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (expectedVersion !== null) headers['If-Match'] = String(expectedVersion);
  const r = await fetch('/api/state', {
    method: 'PUT',
    headers,
    body: JSON.stringify(state),
    keepalive,
  });
  if (r.status === 409) {
    const j = (await r.json().catch(() => ({}))) as {
      version?: number;
      updatedAt?: number;
      state?: ServerState | null;
    };
    return {
      ok: false,
      conflict: true,
      version: j.version ?? 0,
      updatedAt: j.updatedAt ?? 0,
      state: j.state ?? null,
    };
  }
  if (!r.ok) throw new Error(`state PUT: ${r.status}`);
  const j = (await r.json()) as { version?: number; updatedAt?: number };
  return { ok: true, version: j.version ?? 0, updatedAt: j.updatedAt ?? 0 };
}
