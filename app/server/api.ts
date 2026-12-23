// The shared Hono app. Mounted via Vite middleware in dev (vite.config.ts) AND
// served standalone by server/index.ts in production. The two modes use the
// SAME app — no fork, no duplicated routing code.

import { Hono } from 'hono';
import type { Context } from 'hono';
import { loadEnv, availableProviders, defaultProvider } from './env.js';
import { generateWithOpenAI, generateWithOpenAIEdit } from './providers/openai.js';
import { generateWithFal } from './providers/fal.js';
import { generateWithPlaceholder } from './providers/placeholder.js';
import { chromakeyPng } from './imaging.js';

import type { ServerGenRequest, HealthResponse, ServerGenResult } from './types.js';
import { coerceQuality } from './types.js';
import * as accounts from './accounts.js';
import * as grants from './grants.js';
import { getAccountRecord, isValidHandle, resolveHandle } from './handles.js';
import { registerAuthRoutes, requireSession, rateLimitOk } from './auth.js';
import { runAssistantTurn } from './assistant.js';
import { describeReferences } from './vision.js';
import {
  MAX_PROMPT_CHARS,
  MAX_REFERENCES,
  clampVariants,
  dailyBudgetOk,
  inlineImages,
  publicError,
  uploadBudgetOk,
} from './limits.js';

// Long edge of the PNG handed back to the client. The 3D arm uploads every
// piece as a live WebGL texture, so this bounds the DEVICE's texture memory,
// not the server's working set — keeping it matches today's behaviour exactly.
// Lifting it for print/stencil output is a separate change: it needs a second,
// full-resolution blob rather than a bigger one for everything.
const GENERATED_MAX_DIM = 1024;


const app = new Hono<{ Variables: { accountHash: string } }>();

// Stored blobs are whatever bytes a client uploaded. Never let a browser guess
// a type for them.
app.use('/api/*', async (c, next) => {
  await next();
  c.res.headers.set('X-Content-Type-Options', 'nosniff');
});

// Google sign-in + session-cookie auth. Mounts /api/auth/* (see server/auth.ts).
registerAuthRoutes(app);

// Auth gate for routes that read/write per-account data. Authentication is the
// httpOnly session cookie (set on Google login); `requireSession` resolves it
// to the account namespace and sets `c.get('accountHash')` for the handlers
// below.
const requireAccount = requireSession;

app.get('/api/health', (c) => {
  const env = loadEnv();
  // `chat` = can the conversational assistant run at all (server/assistant.ts
  // needs an OpenAI key)? The client uses it to pick the Flash lane default,
  // and it's the e2e safety net: keyless test servers report chat:false so the
  // UI lands on the form lane instead of a chat that can only 503.
  // (Intersection type keeps this additive without touching HealthResponse.)
  const body: HealthResponse & { chat: boolean } = {
    ok: true,
    providers: availableProviders(env),
    defaultProvider: defaultProvider(env),
    chat: Boolean(process.env.OPENAI_API_KEY),
  };
  return c.json(body);
});

// Image generation is metered (it calls OpenAI/Fal and bills the owner), so it
// MUST be authenticated. A per-minute limit stops one account hammering it, and
// daily ceilings (server/limits.ts) bound the bill.
app.post('/api/generate', requireAccount, async (c) => {
  if (!(await rateLimitOk(c.get('accountHash')))) {
    return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
  }
  let req: ServerGenRequest;
  try {
    req = (await c.req.json()) as ServerGenRequest;
  } catch {
    return c.json({ error: 'invalid json body' }, 400);
  }
  if (!req.prompt || typeof req.prompt !== 'string') {
    return c.json({ error: 'missing prompt' }, 400);
  }
  if (req.prompt.length > MAX_PROMPT_CHARS) {
    return c.json({ error: 'prompt too long' }, 400);
  }
  if (!Number.isFinite(req.widthCm) || !Number.isFinite(req.heightCm)) {
    return c.json({ error: 'widthCm and heightCm required' }, 400);
  }

  // Bound the fan-out: every reference is a paid vision call and every variant a
  // paid image, and neither array length nor count can be trusted.
  req.references = inlineImages(req.references, MAX_REFERENCES);
  req.variants = clampVariants(req.variants);

  // Photo → linework needs a source image in references[0] to transform.
  const mode = req.mode === 'photo' ? 'photo' : 'text';
  if (mode === 'photo' && req.references.length === 0) {
    return c.json({ error: 'photo mode requires a source image' }, 400);
  }

  // Never trust a client-supplied quality: an unrecognised value is a 400 from
  // the image API, and 'high' on every request is a real bill. Narrow it, and
  // let undefined fall through to the server default.
  req.quality = coerceQuality(req.quality);

  const env = loadEnv();
  const provider = req.provider ?? defaultProvider(env);

  // Only the paid providers count against the daily ceilings.
  if (
    ((provider === 'openai' && env.openaiKey) || (provider === 'fal' && env.falKey)) &&
    !(await dailyBudgetOk(c.get('accountHash'), 'image'))
  ) {
    return c.json({ error: 'daily image limit reached — try again tomorrow' }, 429);
  }

  try {
    let results: ServerGenResult[];
    if (provider === 'openai') {
      if (!env.openaiKey) return c.json({ error: 'OPENAI_API_KEY not set' }, 503);
      // Photo → linework uses the image-conditioned edits endpoint; text → image
      // uses the generations endpoint.
      results =
        mode === 'photo'
          ? await generateWithOpenAIEdit(req, env.openaiKey)
          : await generateWithOpenAI(req, env.openaiKey);
    } else if (provider === 'fal') {
      if (!env.falKey) return c.json({ error: 'FAL_KEY not set' }, 503);
      results = await generateWithFal(req, env.falKey);
    } else {
      results = await generateWithPlaceholder(req);
      // Placeholder PNGs are already clean; keying them is pure waste.
      return c.json({ results });
    }

    // Key the background HERE rather than on the device. Models (gpt-image-1
    // especially) bake a tinted vignette on top of the alpha channel, and the
    // browser-side fix for that was the iOS Safari OOM: three full RGBA buffers
    // live at once, on top of the WebGL scene, silently killing the tab. See
    // server/imaging.ts.
    results = await Promise.all(
      results.map(async (r) => {
        try {
          const { png } = await chromakeyPng(Buffer.from(r.pngBase64, 'base64'), {
            maxDim: GENERATED_MAX_DIM,
          });
          return { ...r, pngBase64: png.toString('base64') };
        } catch (err) {
          // A keying failure must not cost the user the image they paid for —
          // hand back the original bytes and log it.
          console.error(
            `[api/generate] chromakey failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return r;
        }
      }),
    );
    return c.json({ results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Log so the cause is visible in Vercel runtime logs — the error is returned
    // to the client but a 502 line alone tells us nothing about WHY it failed.
    console.error(`[api/generate] ${provider}/${mode}: ${msg}`);
    return c.json({ error: publicError(msg) }, 502);
  }
});

// Conversational design assistant. One GPT-4o turn per call (see
// server/assistant.ts). Client-orchestrated: this NEVER calls the image model —
// it returns either a chat message or a structured action the client executes
// against /api/generate. Cheap text turns get their own (more generous) rate
// bucket so they don't eat the image-generation budget. Same OPENAI_API_KEY the
// vision + image paths already use.
//
// `mode` ('piece' | 'sleeve', defaults 'piece') picks which system prompt +
// tool set runAssistantTurn uses — 'sleeve' is the whole-arm planning
// conversation (propose_sleeve_plan) instead of the single-flash one.
app.post('/api/chat', requireAccount, async (c) => {
  if (!(await rateLimitOk(c.get('accountHash'), 40, 60, 'chat'))) {
    return c.json({ error: 'rate limited — give it a moment and try again' }, 429);
  }
  let body: { messages?: unknown; mode?: unknown };
  try {
    body = (await c.req.json()) as { messages?: unknown; mode?: unknown };
  } catch {
    return c.json({ error: 'invalid json body' }, 400);
  }
  if (!Array.isArray(body.messages)) {
    return c.json({ error: 'missing messages array' }, 400);
  }
  // Anything but the literal 'sleeve' is treated as 'piece' — an unset,
  // malformed, or stale-client value must fall back to today's behaviour
  // rather than 400ing or silently doing the wrong thing.
  const mode = body.mode === 'sleeve' ? 'sleeve' : 'piece';
  const env = loadEnv();
  if (!env.openaiKey) {
    return c.json({ error: 'the design assistant needs OPENAI_API_KEY set on the server' }, 503);
  }
  if (!(await dailyBudgetOk(c.get('accountHash'), 'chat'))) {
    return c.json({ error: 'daily chat limit reached — try again tomorrow' }, 429);
  }
  try {
    const turn = await runAssistantTurn(body.messages, env.openaiKey, mode);
    return c.json(turn);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[api/chat] ${msg}`);
    return c.json({ error: publicError(msg) }, 502);
  }
});

// One-line descriptions for reference images the user attaches mid-conversation.
// Reuses the same gpt-4o-mini vision path as the Flash drawer (server/vision.ts)
// so the assistant can "see" a reference as text without us shipping pixels to
// the chat model every turn. Shares the cheap 'chat' rate bucket.
app.post('/api/describe', requireAccount, async (c) => {
  if (!(await rateLimitOk(c.get('accountHash'), 40, 60, 'chat'))) {
    return c.json({ error: 'rate limited — give it a moment' }, 429);
  }
  const body = (await c.req.json().catch(() => ({}))) as { images?: unknown };
  const images = inlineImages(body.images, 4);
  if (images.length === 0) return c.json({ descriptions: [] });
  const env = loadEnv();
  if (!env.openaiKey) return c.json({ error: 'OPENAI_API_KEY not set' }, 503);
  if (!(await dailyBudgetOk(c.get('accountHash'), 'chat'))) {
    return c.json({ error: 'daily chat limit reached — try again tomorrow' }, 429);
  }
  try {
    const descriptions = await describeReferences(images, env.openaiKey);
    return c.json({ descriptions });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[api/describe] ${msg}`);
    return c.json({ error: publicError(msg) }, 502);
  }
});

// --- Per-account cross-device sync ------------------------------------------
// Accounts are created implicitly on first Google login (server/auth.ts).

// Mount auth as middleware on the /api/state prefix so the handlers below
// can rely on c.get('accountHash') being set.
app.use('/api/state', requireAccount);

app.get('/api/state', async (c) => {
  const hash = c.get('accountHash');
  const env = await accounts.getStateEnvelope(hash);
  // Conditional GET powers the realtime poll: when the client already holds the
  // current version it sends If-None-Match and we answer 304 (no body) instead
  // of re-shipping the whole state blob every couple of seconds.
  const inm = c.req.header('if-none-match');
  c.header('ETag', String(env.version));
  if (inm && inm === String(env.version)) {
    return c.body(null, 304);
  }
  return c.json({ state: env.state, version: env.version, updatedAt: env.updatedAt });
});

app.put('/api/state', async (c) => {
  const hash = c.get('accountHash');
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'body must be a JSON object' }, 400);
  }
  // Optimistic concurrency: the client sends the version it last saw in
  // If-Match. A mismatch means another device wrote in between → 409 with the
  // current state attached so the client can merge instead of clobbering.
  // If-Match absent (or '*') means an unconditional write (first seed / legacy).
  const ifMatch = c.req.header('if-match');
  const expected =
    ifMatch != null && ifMatch !== '' && ifMatch !== '*' ? Number(ifMatch) : null;
  if (expected !== null && !Number.isInteger(expected)) {
    return c.json({ error: 'If-Match must be an integer version' }, 400);
  }
  const result = await accounts.putState(hash, body, expected);
  if (!result.ok) {
    return c.json(
      {
        error: 'version conflict',
        version: result.current.version,
        updatedAt: result.current.updatedAt,
        state: result.current.state,
      },
      409,
    );
  }
  return c.json({ ok: true, version: result.version, updatedAt: result.updatedAt });
});

// --- Per-account blob storage ----------------------------------------------

// Blob garbage collection. Registered BEFORE the `/api/blob/:id` routes so the
// literal `gc` segment is matched here (POST) rather than swallowed by the
// param routes. Auth is applied inline. The client's keep list is ADVISORY:
// accounts.gcBlobs recomputes the authoritative keep set from the stored state
// (all drafts + legacy mirror + tile variants + captures + refine + assistant)
// and unions this list, so a stale old-bundle client can't cause data loss.
// Empty-union no-op + fresh-blob grace-window safety also live in
// accounts.gcBlobs — the wire signature here is unchanged for clients.
app.post('/api/blob/gc', requireAccount, async (c) => {
  const hash = c.get('accountHash');
  const body = (await c.req.json().catch(() => ({}))) as { keep?: unknown };
  const keep = Array.isArray(body.keep)
    ? body.keep.filter((k): k is string => typeof k === 'string')
    : [];
  const result = await accounts.gcBlobs(hash, keep);
  return c.json(result);
});

app.use('/api/blob/:id', requireAccount);

app.get('/api/blob/:id', async (c) => {
  const hash = c.get('accountHash');
  const id = c.req.param('id');
  if (!accounts.isValidBlobId(id)) return c.json({ error: 'bad id' }, 400);
  const buf = await accounts.getBlob(hash, id);
  if (!buf) return c.json({ error: 'not found' }, 404);
  return new Response(buf, {
    headers: {
      'content-type': 'application/octet-stream',
      // Blobs are content-addressed by id → safe to cache aggressively
      // within the user's session.
      'cache-control': 'private, max-age=3600',
    },
  });
});

app.put('/api/blob/:id', async (c) => {
  const hash = c.get('accountHash');
  const id = c.req.param('id');
  if (!accounts.isValidBlobId(id)) return c.json({ error: 'bad id' }, 400);
  const ab = await c.req.arrayBuffer();
  if (ab.byteLength === 0) return c.json({ error: 'empty body' }, 400);
  // Soft cap to avoid a wedged client filling the disk.
  if (ab.byteLength > 25 * 1024 * 1024) {
    return c.json({ error: 'too large (>25MB)' }, 413);
  }
  if (!(await uploadBudgetOk(hash))) return c.json({ error: 'daily upload limit reached' }, 429);
  await accounts.putBlob(hash, id, Buffer.from(ab));
  return c.json({ ok: true });
});

app.delete('/api/blob/:id', async (c) => {
  const hash = c.get('accountHash');
  const id = c.req.param('id');
  if (!accounts.isValidBlobId(id)) return c.json({ error: 'bad id' }, 400);
  await accounts.deleteBlob(hash, id);
  return c.json({ ok: true });
});

app.get('/api/blobs', requireAccount, async (c) => {
  const hash = c.get('accountHash');
  return c.json({ ids: await accounts.listBlobIds(hash) });
});

// --- Discover ---------------------------------------------------------------
// Walks every account's state file and returns library.tiles the owner has
// explicitly opted into sharing (tile.shared === true). Each entry carries the
// author's truncated hash so consumers can fetch the blob via
// /api/shared/:hash/:id.

type LibraryTile = {
  id: string;
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  swatch?: string;
  prompt?: string;
  fullPrompt?: string;
  style?: string;
  motifs?: string[];
  orientation?: string;
  fill?: string;
  provider?: string;
  authorName?: string;
  /** Opt-in flag: only tiles with shared===true are published to Discover. */
  shared?: boolean;
  /** Archived tiles are hidden everywhere (including Discover) but the owner's
   *  archive section. */
  archived?: boolean;
  createdAt: number;
};

type DiscoverEntry = LibraryTile & {
  authorHash: string;
  /** The author's claimed handle (null until they claim one) — lets Discover
   *  show '@handle' and link into sharing without ever widening the
   *  grandfathered authorHash exposure. */
  authorHandle: string | null;
};

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * One stored tile → what Discover may publish, or null to leave it out.
 *
 * State docs are client-written JSON, so this checks every field instead of
 * passing the tile through: one account storing a malformed library must not
 * break the feed for everyone, and only these fields are ever made public.
 */
function publicTile(v: unknown): LibraryTile | null {
  const t = asObj(v);
  // Opt-in only: skip anything the owner hasn't explicitly shared.
  if (!t || t.shared !== true) return null;
  // Archived pieces are hidden everywhere but the owner's archive section.
  if (t.archived === true) return null;
  // `shared:` refs were saved from someone else and would duplicate the feed.
  if (typeof t.id !== 'string' || !accounts.isValidBlobId(t.imageBlobId)) return null;
  if (!Number.isFinite(t.widthCm) || !Number.isFinite(t.heightCm)) return null;
  const swatch = str(t.swatch);
  return {
    id: t.id,
    imageBlobId: t.imageBlobId,
    widthCm: t.widthCm as number,
    heightCm: t.heightCm as number,
    swatch: swatch && /^#[0-9a-f]{3,8}$/i.test(swatch) ? swatch : undefined,
    prompt: str(t.prompt),
    fullPrompt: str(t.fullPrompt),
    style: str(t.style),
    motifs: Array.isArray(t.motifs)
      ? t.motifs.filter((m): m is string => typeof m === 'string')
      : undefined,
    orientation: str(t.orientation),
    fill: str(t.fill),
    provider: str(t.provider),
    authorName: str(t.authorName),
    shared: true,
    createdAt: Number.isFinite(t.createdAt) ? (t.createdAt as number) : 0,
  };
}

/** The raw library tiles of a stored state doc, or [] for any other shape. */
function storedTiles(state: unknown): unknown[] {
  const tiles = asObj(asObj(state)?.library)?.tiles;
  return Array.isArray(tiles) ? tiles : [];
}

app.get('/api/discover', requireAccount, async (c) => {
  // Reads every account's state, so keep one caller from looping it.
  if (!(await rateLimitOk(c.get('accountHash'), 30, 60, 'discover'))) {
    return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
  }
  const hashes = await accounts.listAllAccountHashes();
  const all: DiscoverEntry[] = [];
  for (const h of hashes) {
    // Resolved lazily (once per account, and only for accounts that actually
    // contribute a tile) — the walk already reads every state doc; don't add
    // an account-record read for the silent majority.
    let authorHandle: string | null | undefined;
    for (const stored of storedTiles(await accounts.getState(h))) {
      const t = publicTile(stored);
      if (!t) continue;
      if (authorHandle === undefined) {
        authorHandle = (await getAccountRecord(h))?.handle ?? null;
      }
      all.push({ ...t, authorHash: h, authorHandle });
    }
  }
  // Most recent first.
  all.sort((a, b) => b.createdAt - a.createdAt);
  return c.json({ tiles: all });
});

/** Does this account currently share a tile showing blob `id`? */
async function isPubliclyShared(authorHash: string, id: string): Promise<boolean> {
  const want = accounts.stripFlashPrefix(id);
  return storedTiles(await accounts.getState(authorHash)).some((v) => {
    const t = asObj(v);
    return (
      t?.shared === true &&
      typeof t.imageBlobId === 'string' &&
      accounts.stripFlashPrefix(t.imageBlobId) === want
    );
  });
}

// Proxy a SHARED piece's image from another account's blob store. Being signed
// in is not enough: anyone can sign in, Discover publishes authorHash, and blob
// ids are not secrets. So the author must be sharing this exact image right
// now. Anything else is a plain 404, and unsharing cuts off saved copies too.
app.get('/api/shared/:authorHash/:id', requireAccount, async (c) => {
  const authorHash = c.req.param('authorHash');
  const id = c.req.param('id');
  if (!accounts.isValidHash(authorHash)) return c.json({ error: 'bad authorHash' }, 400);
  if (!accounts.isValidBlobId(id)) return c.json({ error: 'bad id' }, 400);
  if (!(await isPubliclyShared(authorHash, id))) return c.json({ error: 'not found' }, 404);
  // Flash blobs are stored under the `flash-` prefix on disk; the discover
  // entry's `imageBlobId` is the raw id without the prefix, so try both.
  const buf =
    (await accounts.getBlob(authorHash, `flash-${id}`)) ??
    (await accounts.getBlob(authorHash, id));
  if (!buf) return c.json({ error: 'not found' }, 404);
  return new Response(buf, {
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'private, max-age=3600',
    },
  });
});

// --- Draft sharing: grants ----------------------------------------------------
// The owner-side surface: create/list/revoke grants on the owner's own drafts,
// plus the grantee-side "shared with me" list. Authorization is re-derived
// from grants:out on EVERY request (grants.resolveDraftAccess) — never cached.
//
// IDOR posture (see security invariants): anything the caller isn't entitled
// to — unknown/unshared draft, revoked grant, non-member blob, even a
// syntactically invalid id — answers 404, never 403, so probing can't confirm
// existence. The ONE 403 in this whole surface is a view-role grantee
// attempting a mutation: their grant is already known to them, so the status
// leaks nothing and tells the client to render read-only.

/** Narrow an unknown to a plain object (stored docs can be any shape). */
const asObj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** drafts[draftId] out of a stored (v2) state doc, or null (v1/missing). */
function draftOf(state: unknown, draftId: string): Record<string, unknown> | null {
  return asObj(asObj(asObj(state)?.drafts)?.[draftId]);
}

const draftRev = (draft: Record<string, unknown>): number =>
  typeof draft.rev === 'number' ? draft.rev : 0;

const draftName = (draft: Record<string, unknown>): string =>
  typeof draft.name === 'string' ? draft.name : '';

// Share a draft: owner grants @handle view|edit access. Upsert — re-sharing
// the same person updates the role in place.
app.post('/api/drafts/:draftId/shares', requireAccount, async (c) => {
  const ownerNs = c.get('accountHash');
  const draftId = c.req.param('draftId');
  // Invalid id → 404 (a draft with this id cannot exist; keep posture uniform).
  if (!grants.isValidDraftId(draftId)) return c.json({ error: 'not found' }, 404);
  // Own bucket so share spam can't drain the metered 'gen' budget.
  if (!(await rateLimitOk(ownerNs, 10, 60, 'share'))) {
    return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
  }
  // Owner-only by construction: the draft must exist in the CALLER's envelope.
  const state = (await accounts.getStateEnvelope(ownerNs)).state;
  const draft = draftOf(state, draftId);
  if (!draft) return c.json({ error: 'not found' }, 404);

  let body: { handle?: unknown; role?: unknown };
  try {
    body = (await c.req.json()) as { handle?: unknown; role?: unknown };
  } catch {
    return c.json({ error: 'invalid json body' }, 400);
  }
  const role = body.role;
  if (role !== 'view' && role !== 'edit') {
    return c.json({ error: "role must be 'view' or 'edit'" }, 400);
  }
  // Tolerate '@handle' + stray case/whitespace from the share dialog.
  const h =
    typeof body.handle === 'string' ? body.handle.trim().replace(/^@/, '').toLowerCase() : '';
  const granteeNs = isValidHandle(h) ? await resolveHandle(h) : null;
  if (!granteeNs) return c.json({ error: `no one has claimed @${h || '?'} yet` }, 404);
  if (granteeNs === ownerNs) {
    return c.json({ error: "that's you — share with someone else" }, 400);
  }
  // The grantee needs a name to attribute edits to ('last edit by @…'), so the
  // OWNER must be addressable too before they can share anything.
  const ownerRec = await getAccountRecord(ownerNs);
  if (!ownerRec?.handle) return c.json({ error: 'claim a handle first' }, 428);
  const existing = await grants.listGrantsForDraft(ownerNs, draftId);
  const already = existing.some((g) => g.granteeNs === granteeNs);
  if (!already && existing.length >= 10) {
    return c.json({ error: 'share limit reached (10 people per draft)' }, 400);
  }
  await grants.putGrant(ownerNs, draftId, granteeNs, role, draftName(draft));
  return c.json({ ok: true, handle: h, role });
});

// Owner's share list for one draft.
app.get('/api/drafts/:draftId/shares', requireAccount, async (c) => {
  const ownerNs = c.get('accountHash');
  const draftId = c.req.param('draftId');
  if (!grants.isValidDraftId(draftId)) return c.json({ error: 'not found' }, 404);
  const state = (await accounts.getStateEnvelope(ownerNs)).state;
  if (!draftOf(state, draftId)) return c.json({ error: 'not found' }, 404);
  const rows: { handle: string; displayName: string | null; role: string; createdAt: number }[] =
    [];
  for (const g of await grants.listGrantsForDraft(ownerNs, draftId)) {
    const rec = await getAccountRecord(g.granteeNs);
    // A grantee with no CURRENT handle can't be displayed or revoked-by-handle;
    // hide the row (the grant itself still enforces — they keep access).
    if (!rec?.handle) continue;
    rows.push({
      handle: rec.handle,
      displayName: rec.displayName,
      role: g.role,
      createdAt: g.createdAt,
    });
  }
  return c.json(rows);
});

// Revoke a grant. Owner-only by construction (only the caller's own grants:out
// index is touched). Idempotent — revoking a non-existent grant is a 200.
app.delete('/api/drafts/:draftId/shares/:handle', requireAccount, async (c) => {
  const ownerNs = c.get('accountHash');
  const draftId = c.req.param('draftId');
  const h = c.req.param('handle').toLowerCase();
  if (!grants.isValidDraftId(draftId) || !isValidHandle(h)) {
    return c.json({ error: 'not found' }, 404);
  }
  const granteeNs = await resolveHandle(h);
  if (!granteeNs) return c.json({ error: 'not found' }, 404);
  await grants.deleteGrant(ownerNs, draftId, granteeNs);
  return c.json({ ok: true });
});

// "Shared with me" — the grantee's list. Each denormalized in-entry is
// re-checked against grants:out (the source of truth): revoked ghosts are
// pruned here and never shown, and a grant whose draft is gone from the
// owner's doc becomes a TOMBSTONE row (name from share time) rather than
// disappearing silently.
app.get('/api/shares/in', requireAccount, async (c) => {
  const callerNs = c.get('accountHash');
  const entries = await grants.listGrantsIn(callerNs);
  const stateCache = new Map<string, unknown>();
  const handleCache = new Map<string, string | null>();
  const rows: {
    ownerHandle: string;
    draftId: string;
    draftName: string;
    role: string;
    createdAt: number;
    tombstone?: boolean;
  }[] = [];
  for (const e of entries) {
    const live = await grants.getGrant(e.ownerNs, e.draftId, callerNs);
    if (!live) {
      // Dangling in-entry (owner revoked): prune the denorm and move on.
      await grants.deleteGrant(e.ownerNs, e.draftId, callerNs);
      continue;
    }
    let ownerHandle = handleCache.get(e.ownerNs);
    if (ownerHandle === undefined) {
      ownerHandle = (await getAccountRecord(e.ownerNs))?.handle ?? null;
      handleCache.set(e.ownerNs, ownerHandle);
    }
    // An owner with no current handle can't be addressed by the collab routes;
    // hide (don't prune — the row comes back if they re-claim).
    if (!ownerHandle) continue;
    if (!stateCache.has(e.ownerNs)) {
      stateCache.set(e.ownerNs, (await accounts.getStateEnvelope(e.ownerNs)).state);
    }
    const draft = draftOf(stateCache.get(e.ownerNs), e.draftId);
    rows.push(
      draft
        ? {
            ownerHandle,
            draftId: e.draftId,
            draftName: draftName(draft) || e.draftName,
            role: live.role,
            createdAt: live.createdAt,
          }
        : {
            ownerHandle,
            draftId: e.draftId,
            draftName: live.draftName,
            role: live.role,
            createdAt: live.createdAt,
            tombstone: true,
          },
    );
  }
  return c.json(rows);
});

// Grantee leaves a share / dismisses a tombstone. The ONLY grant mutation a
// grantee has: deleting grants that name themselves (granteeNs is forced to
// the session's own ns — no parameter can widen it).
app.delete('/api/shares/in/:ownerHandle/:draftId', requireAccount, async (c) => {
  const callerNs = c.get('accountHash');
  const ownerHandle = c.req.param('ownerHandle').toLowerCase();
  const draftId = c.req.param('draftId');
  if (!isValidHandle(ownerHandle) || !grants.isValidDraftId(draftId)) {
    return c.json({ error: 'not found' }, 404);
  }
  const ownerNs = await resolveHandle(ownerHandle);
  if (!ownerNs) return c.json({ error: 'not found' }, 404);
  await grants.deleteGrant(ownerNs, draftId, callerNs);
  return c.json({ ok: true });
});

// --- Collab facade --------------------------------------------------------------
// A per-draft window over the OWNER's account envelope: the grantee reads and
// writes exactly state.drafts[draftId] (+ its referenced blobs) and can reach
// nothing beside it — not the owner's library, capture (body photos), refine,
// assistant, settings, or other drafts. The account envelope version stays the
// authoritative serializer: grantee writes go through accounts.putState with
// the read version, so the owner's normal 2s poll picks them up with ZERO
// owner-client changes.

/** Resolve @ownerHandle + draftId to (ownerNs, caller's role). Null on ANY
 *  failure — bad syntax, unclaimed handle, no grant — mapped to a uniform 404
 *  by every caller (probing posture). */
async function collabAccess(
  callerNs: string,
  ownerHandle: string,
  draftId: string,
): Promise<{ ownerNs: string; role: 'owner' | 'edit' | 'view' } | null> {
  if (!isValidHandle(ownerHandle) || !grants.isValidDraftId(draftId)) return null;
  const ownerNs = await resolveHandle(ownerHandle);
  if (!ownerNs) return null;
  const role = await grants.resolveDraftAccess(callerNs, ownerNs, draftId);
  return role ? { ownerNs, role } : null;
}

/** 404 for a live grant whose draft is gone from the owner's doc. Carries
 *  ONLY ownerHandle + the share-time draft name — never draft content. */
async function tombstone404(
  c: Context,
  callerNs: string,
  ownerNs: string,
  ownerHandle: string,
  draftId: string,
) {
  const g = await grants.getGrant(ownerNs, draftId, callerNs);
  return c.json(
    { error: 'not found', tombstone: true, ownerHandle, draftName: g?.draftName ?? null },
    404,
  );
}

// Read the shared draft. ETag/If-None-Match on the DRAFT rev powers the
// grantee's 2s conditional poll, mirroring /api/state's version semantics.
app.get('/api/collab/:ownerHandle/:draftId', requireAccount, async (c) => {
  const callerNs = c.get('accountHash');
  const ownerHandle = c.req.param('ownerHandle').toLowerCase();
  const draftId = c.req.param('draftId');
  const ctx = await collabAccess(callerNs, ownerHandle, draftId);
  if (!ctx) return c.json({ error: 'not found' }, 404);
  const state = (await accounts.getStateEnvelope(ctx.ownerNs)).state;
  const draft = draftOf(state, draftId);
  if (!draft) return tombstone404(c, callerNs, ctx.ownerNs, ownerHandle, draftId);
  const rev = draftRev(draft);
  const inm = c.req.header('if-none-match');
  c.header('ETag', String(rev));
  if (inm && inm === String(rev)) return c.body(null, 304);
  return c.json({
    draft,
    rev,
    lastEditor: typeof draft.lastEditedBy === 'string' ? draft.lastEditedBy : null,
    updatedAt: typeof draft.updatedAt === 'number' ? draft.updatedAt : null,
  });
});

// The four draft fields a collab write may replace — everything else
// (id, createdAt, rev, lastEditedBy, forkedFrom) is server-owned here.
const COLLAB_SPLICE_KEYS = ['name', 'arm', 'design', 'sessions'] as const;

// Write the shared draft (edit role). If-Match MUST be the concrete integer
// rev the grantee last saw — '*'/absent gets 428, a stale rev gets 409 with
// the current draft attached (adopt-and-retry, same shape philosophy as
// /api/state). The server stamps rev/updatedAt/lastEditedBy itself; client
// attribution is never trusted.
app.put('/api/collab/:ownerHandle/:draftId', requireAccount, async (c) => {
  const callerNs = c.get('accountHash');
  const ownerHandle = c.req.param('ownerHandle').toLowerCase();
  const draftId = c.req.param('draftId');
  const ctx = await collabAccess(callerNs, ownerHandle, draftId);
  if (!ctx) return c.json({ error: 'not found' }, 404);
  if (ctx.role === 'view') return c.json({ error: 'view only' }, 403);
  // Keyed (grantee, owner): one hostile grantee can't starve the owner's other
  // collaborators, and can't drain any other bucket of their own.
  if (!(await rateLimitOk(`${callerNs}:${ctx.ownerNs}`, 60, 60, 'collab-put'))) {
    return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
  }
  const ifMatch = c.req.header('if-match');
  if (ifMatch == null || ifMatch === '' || ifMatch === '*') {
    // 428 Precondition Required: a grantee can never blind-overwrite.
    return c.json({ error: 'If-Match with the draft rev is required' }, 428);
  }
  const expectedRev = Number(ifMatch);
  if (!Number.isInteger(expectedRev)) {
    return c.json({ error: 'If-Match must be an integer rev' }, 400);
  }
  const body = asObj(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: 'body must be a JSON object' }, 400);
  const editorHandle = (await getAccountRecord(callerNs))?.handle ?? null;

  // The rev CAS serializes collab writers; the account-envelope version CAS
  // serializes against the OWNER's own pushes. An owner push between our read
  // and write bumps the envelope version without touching this draft's rev,
  // so that conflict is retried (×3) rather than surfaced to the grantee.
  for (let attempt = 0; attempt < 3; attempt++) {
    const env = await accounts.getStateEnvelope(ctx.ownerNs);
    const state = asObj(env.state);
    const drafts = asObj(state?.drafts);
    const stored = asObj(drafts?.[draftId]);
    if (!state || !drafts || !stored) {
      return tombstone404(c, callerNs, ctx.ownerNs, ownerHandle, draftId);
    }
    const rev = draftRev(stored);
    if (rev !== expectedRev) {
      return c.json(
        {
          error: 'rev conflict',
          rev,
          draft: stored,
          lastEditor: typeof stored.lastEditedBy === 'string' ? stored.lastEditedBy : null,
          updatedAt: typeof stored.updatedAt === 'number' ? stored.updatedAt : null,
        },
        409,
      );
    }
    const next: Record<string, unknown> = { ...stored };
    // Splice only the fields the body carries — a partial write must not blank
    // sections it didn't mention (same rule as the legacy fold shim).
    for (const k of COLLAB_SPLICE_KEYS) if (k in body) next[k] = body[k];
    next.rev = rev + 1;
    next.updatedAt = Date.now();
    next.lastEditedBy = editorHandle; // server-stamped — see route comment
    const nextState: Record<string, unknown> = {
      ...state,
      drafts: { ...drafts, [draftId]: next },
    };
    // Keep the legacy top-level mirror in step when the grantee edited the
    // mirror draft — old-bundle OWNER tabs read only the mirror.
    if (state.mirrorDraftId === draftId) {
      for (const k of COLLAB_SPLICE_KEYS) {
        if (k !== 'name' && k in next) nextState[k] = next[k];
      }
    }
    const put = await accounts.putState(ctx.ownerNs, nextState, env.version);
    if (put.ok) {
      c.header('ETag', String(next.rev));
      return c.json({ ok: true, rev: next.rev, updatedAt: next.updatedAt });
    }
    // Envelope version moved (owner pushed) — loop re-reads and re-checks.
  }
  // Three straight envelope races — surface as a rev conflict with the latest
  // draft so the client adopts and retries like any other 409.
  const latest = draftOf((await accounts.getStateEnvelope(ctx.ownerNs)).state, draftId);
  return c.json(
    {
      error: 'rev conflict',
      rev: latest ? draftRev(latest) : 0,
      draft: latest,
      lastEditor:
        latest && typeof latest.lastEditedBy === 'string' ? latest.lastEditedBy : null,
      updatedAt: latest && typeof latest.updatedAt === 'number' ? latest.updatedAt : null,
    },
    409,
  );
});

/** Is `id` referenced by this draft's layers? Flash-prefix normalized BOTH
 *  ways (stored refs are raw ids; blobs may live under `flash-`). */
function draftHasBlob(draft: Record<string, unknown>, id: string): boolean {
  const want = accounts.stripFlashPrefix(id);
  for (const ref of accounts.draftReferencedBlobIds(draft)) {
    if (accounts.stripFlashPrefix(ref) === want) return true;
  }
  return false;
}

/** Fetch a draft-referenced blob from the owner's store, trying the same
 *  dual-prefix candidates as /api/shared. Returns the KEY it was found under
 *  so fork can re-create the identical storage shape in the caller's ns. */
async function findOwnerBlob(
  ownerNs: string,
  id: string,
): Promise<{ key: string; buf: Buffer } | null> {
  const bare = accounts.stripFlashPrefix(id);
  for (const key of new Set([`flash-${bare}`, id, bare])) {
    const buf = await accounts.getBlob(ownerNs, key);
    if (buf) return { key, buf };
  }
  return null;
}

// Read a blob the shared draft references. Grant check THEN membership check:
// a leaked blob id from any other draft or account is a plain 404.
app.get('/api/collab/:ownerHandle/:draftId/blob/:id', requireAccount, async (c) => {
  const callerNs = c.get('accountHash');
  const ownerHandle = c.req.param('ownerHandle').toLowerCase();
  const draftId = c.req.param('draftId');
  const id = c.req.param('id');
  const ctx = await collabAccess(callerNs, ownerHandle, draftId);
  if (!ctx) return c.json({ error: 'not found' }, 404);
  if (!accounts.isValidBlobId(id)) return c.json({ error: 'not found' }, 404);
  // Membership is judged against the FRESHLY READ stored envelope — never a
  // cached draft — so un-placing an image revokes read access on the next poll.
  const draft = draftOf((await accounts.getStateEnvelope(ctx.ownerNs)).state, draftId);
  if (!draft || !draftHasBlob(draft, id)) return c.json({ error: 'not found' }, 404);
  const hit = await findOwnerBlob(ctx.ownerNs, id);
  if (!hit) return c.json({ error: 'not found' }, 404);
  return new Response(hit.buf, {
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'private, max-age=3600',
    },
  });
});

// Upload a blob into the OWNER's ns (edit role) — the first half of a grantee
// placing an image (blob first, then the draft PUT that references it; the GC
// grace window covers the gap). No membership requirement here — the blob
// can't be referenced yet — and NO delete/GC counterpart exists on any collab
// route: a grantee can add owner data but never destroy it.
app.put('/api/collab/:ownerHandle/:draftId/blob/:id', requireAccount, async (c) => {
  const callerNs = c.get('accountHash');
  const ownerHandle = c.req.param('ownerHandle').toLowerCase();
  const draftId = c.req.param('draftId');
  const id = c.req.param('id');
  const ctx = await collabAccess(callerNs, ownerHandle, draftId);
  if (!ctx) return c.json({ error: 'not found' }, 404);
  if (ctx.role === 'view') return c.json({ error: 'view only' }, 403);
  if (!(await rateLimitOk(`${callerNs}:${ctx.ownerNs}`, 20, 60, 'collab-blob'))) {
    return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
  }
  if (!accounts.isValidBlobId(id)) return c.json({ error: 'bad id' }, 400);
  // The draft must still exist — no uploading into a tombstoned share.
  const draft = draftOf((await accounts.getStateEnvelope(ctx.ownerNs)).state, draftId);
  if (!draft) return c.json({ error: 'not found' }, 404);
  const ab = await c.req.arrayBuffer();
  if (ab.byteLength === 0) return c.json({ error: 'empty body' }, 400);
  // Same cap as the own-account blob route.
  if (ab.byteLength > 25 * 1024 * 1024) {
    return c.json({ error: 'too large (>25MB)' }, 413);
  }
  // Add, never replace: the grantee picks the id, and overwriting an existing one
  // would destroy the owner's image. The same bytes again is a harmless retry.
  const buf = Buffer.from(ab);
  const existing = await findOwnerBlob(ctx.ownerNs, id);
  if (existing) {
    return existing.buf.equals(buf)
      ? c.json({ ok: true })
      : c.json({ error: 'an image with this id already exists' }, 409);
  }
  if (!(await uploadBudgetOk(callerNs))) {
    return c.json({ error: 'daily upload limit reached' }, 429);
  }
  await accounts.putBlob(ctx.ownerNs, id, buf);
  return c.json({ ok: true });
});

// Fork: server-side copy of the shared draft's referenced blobs into the
// CALLER's ns (skip missing, cap 100, sequential — Vercel Blob URLs never
// leave the server). Returns the draft JSON; the client inserts it as its own
// draft with a fresh id / '<name> copy' / forkedFrom.
app.post('/api/collab/:ownerHandle/:draftId/fork', requireAccount, async (c) => {
  const callerNs = c.get('accountHash');
  const ownerHandle = c.req.param('ownerHandle').toLowerCase();
  const draftId = c.req.param('draftId');
  const ctx = await collabAccess(callerNs, ownerHandle, draftId);
  if (!ctx) return c.json({ error: 'not found' }, 404);
  if (ctx.role === 'view') return c.json({ error: 'view only' }, 403);
  // Forks bulk-copy blobs — cheap enough sequentially, but not free. Modest
  // dedicated bucket keyed like the other collab writes.
  if (!(await rateLimitOk(`${callerNs}:${ctx.ownerNs}`, 5, 60, 'fork'))) {
    return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
  }
  const draft = draftOf((await accounts.getStateEnvelope(ctx.ownerNs)).state, draftId);
  if (!draft) return tombstone404(c, callerNs, ctx.ownerNs, ownerHandle, draftId);
  const refs = [...accounts.draftReferencedBlobIds(draft)].slice(0, 100);
  for (const ref of refs) {
    // draftReferencedBlobIds already excludes `shared:` refs; belt and braces.
    if (ref.startsWith('shared:') || !accounts.isValidBlobId(ref)) continue;
    const hit = await findOwnerBlob(ctx.ownerNs, ref);
    if (!hit) continue; // skip missing — the layer will just render as absent
    // Re-create under the SAME storage key so the forked layers' ids resolve
    // in the caller's ns exactly as they did in the owner's.
    await accounts.putBlob(callerNs, hit.key, hit.buf);
  }
  return c.json({ draft });
});

export default app;
