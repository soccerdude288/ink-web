// Server-side per-account storage. Each account is keyed by a SHA-256 hash
// that the server derives from the Google user id (see auth.ts).
//
// This module owns all the POLICY — hash/id validation, state envelope
// versioning (optimistic concurrency), and blob garbage collection. The raw
// I/O is delegated to a StorageDriver, chosen once at load:
//   - vercelDriver (Blob + Upstash Redis) when its env vars are present,
//   - fsDriver (~/.ink) otherwise — local dev and the e2e suite.
//
// PUT /api/state replaces the whole document. The `expectedVersion` check stops
// a stale device from overwriting a newer one. It is a read, a compare and a
// write, not one atomic step, so two writes within the same few milliseconds
// can still race: fine for one user with two devices.

import type { StateEnvelope } from './storage/types.js';
import { fsDriver } from './storage/fs.js';
import { vercelDriver, hasVercelStorage } from './storage/vercel.js';

export type { StateEnvelope };

const driver = hasVercelStorage() ? vercelDriver : fsDriver;

/** Which backend is active — surfaced in the startup log. */
export function storageBackend(): string {
  return driver.name;
}

const HASH_RE = /^[a-f0-9]{64}$/;

/** Guard against path-traversal: only accept lowercase 64-hex strings. */
export function isValidHash(h: unknown): h is string {
  return typeof h === 'string' && HASH_RE.test(h);
}

export async function isKnown(hash: string): Promise<boolean> {
  if (!isValidHash(hash)) return false;
  return driver.isKnown(hash);
}

export async function addAccount(hash: string): Promise<void> {
  if (!isValidHash(hash)) throw new Error('accounts.addAccount: bad hash');
  await driver.addAccount(hash);
}

/** The inner state document (unwrapped). Used by /api/state GET and /api/discover. */
export async function getState(hash: string): Promise<unknown | null> {
  if (!isValidHash(hash)) return null;
  const env = await driver.getEnvelope(hash);
  return env ? env.state : null;
}

/** The full versioned envelope; {version:0, state:null} when nothing is stored. */
export async function getStateEnvelope(hash: string): Promise<StateEnvelope> {
  if (!isValidHash(hash)) return { version: 0, updatedAt: 0, state: null };
  return (await driver.getEnvelope(hash)) ?? { version: 0, updatedAt: 0, state: null };
}

// --- v2 (multi-draft) wire awareness -----------------------------------------
// Wire v2 wraps the old flat doc in a drafts map (schema:2, drafts, draftOrder,
// mirrorDraftId) while keeping top-level arm/design/sessions as a legacy MIRROR
// of drafts[mirrorDraftId]. The server NEVER migrates on read — GET returns the
// stored doc verbatim — so the only migration logic here is the write-fold shim
// below, which stops an old-bundle client's flat PUT from erasing drafts.

type AnyRecord = Record<string, unknown>;

const asRecord = (v: unknown): AnyRecord | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as AnyRecord) : null;

/** v2 detection per the locked migration plan: schema>=2 AND a drafts map.
 *  Anything else (today's flat docs, null, garbage) is treated as v1. */
export function isV2State(s: unknown): boolean {
  const r = asRecord(s);
  return (
    r !== null &&
    typeof r.schema === 'number' &&
    r.schema >= 2 &&
    asRecord(r.drafts) !== null
  );
}

// The three per-draft sections an old client edits (mirrored at top level in
// v2 docs), vs the sections that stay account-level in both schemas.
const MIRROR_KEYS = ['arm', 'design', 'sessions'] as const;
const ACCOUNT_KEYS = ['capture', 'settings', 'library', 'refine', 'assistant'] as const;

/**
 * Fold a flat v1 body (old-bundle client) over a stored v2 doc. The old client
 * only ever "sees" the mirror draft, so its arm/design/sessions land inside
 * drafts[mirrorDraftId] (rev bumped — collaborators' conditional GETs notice),
 * the top-level mirror keys track the same write, and account-level sections
 * come from the body when present. drafts/draftOrder/mirrorDraftId are ALWAYS
 * preserved: an archaeological client can never erase other drafts.
 */
function foldLegacyWrite(stored: AnyRecord, body: AnyRecord): AnyRecord {
  const drafts = { ...(asRecord(stored.drafts) ?? {}) };
  const mirrorId =
    typeof stored.mirrorDraftId === 'string' ? stored.mirrorDraftId : null;
  if (mirrorId !== null) {
    // Splice only the keys the body actually carries — a partial legacy write
    // must not blank sections of the draft it didn't mention.
    const existing = asRecord(drafts[mirrorId]) ?? {};
    const spliced: AnyRecord = { ...existing };
    for (const k of MIRROR_KEYS) if (k in body) spliced[k] = body[k];
    spliced.updatedAt = Date.now();
    spliced.rev = (typeof existing.rev === 'number' ? existing.rev : 0) + 1;
    drafts[mirrorId] = spliced;
  }
  const folded: AnyRecord = { ...stored, drafts };
  for (const k of [...MIRROR_KEYS, ...ACCOUNT_KEYS]) {
    if (k in body) folded[k] = body[k];
  }
  return folded;
}

export type PutStateResult =
  | { ok: true; version: number; updatedAt: number }
  | { ok: false; conflict: true; current: StateEnvelope };

/**
 * Write state with an optional optimistic-concurrency check. When
 * expectedVersion is a number, the write is REFUSED (ok:false) if the stored
 * version has moved on — the caller re-pulls and merges instead of silently
 * clobbering a newer blob (the core data-loss vector this guards against).
 */
export async function putState(
  hash: string,
  data: unknown,
  expectedVersion: number | null = null,
): Promise<PutStateResult> {
  if (!isValidHash(hash)) throw new Error('accounts.putState: bad hash');
  const cur = await driver.getEnvelope(hash);
  const curVersion = cur ? cur.version : 0;
  // CAS FIRST, fold second: a stale old-bundle writer still 409s exactly as
  // today — the fold only rescues flat writes that legitimately won the
  // version race, it never bypasses concurrency control.
  if (expectedVersion !== null && expectedVersion !== curVersion) {
    return {
      ok: false,
      conflict: true,
      current: cur ?? { version: 0, updatedAt: 0, state: null },
    };
  }
  let body = data;
  const storedState = cur ? cur.state : null;
  if (isV2State(storedState) && !isV2State(body)) {
    const bodyRec = asRecord(body);
    if (bodyRec) body = foldLegacyWrite(storedState as AnyRecord, bodyRec);
  }
  const version = curVersion + 1;
  const updatedAt = Date.now();
  await driver.putEnvelope(hash, { version, updatedAt, state: body });
  return { ok: true, version, updatedAt };
}

// --- Blob storage -----------------------------------------------------------

const BLOB_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/** Path-traversal guard for the client-supplied blob id. */
export function isValidBlobId(id: unknown): id is string {
  return typeof id === 'string' && BLOB_ID_RE.test(id);
}

export async function putBlob(hash: string, id: string, data: Buffer): Promise<void> {
  if (!isValidHash(hash)) throw new Error('accounts.putBlob: bad hash');
  if (!isValidBlobId(id)) throw new Error('accounts.putBlob: bad id');
  await driver.putBlob(hash, id, data);
}

export async function getBlob(hash: string, id: string): Promise<Buffer | null> {
  if (!isValidHash(hash) || !isValidBlobId(id)) return null;
  return driver.getBlob(hash, id);
}

export async function deleteBlob(hash: string, id: string): Promise<void> {
  if (!isValidHash(hash) || !isValidBlobId(id)) return;
  await driver.deleteBlob(hash, id);
}

export async function listBlobIds(hash: string): Promise<string[]> {
  if (!isValidHash(hash)) return [];
  return driver.listBlobIds(hash);
}

// Flash blobs are stored under a `flash-` prefix (see flashStore on the client),
// but the ids the client keeps in tiles/layers are usually the un-prefixed form.
// Normalize to the un-prefixed form so a kept id matches regardless of which
// shape either side used. Exported: the collab blob routes (api.ts) need the
// SAME normalization for their membership checks and dual-prefix lookups.
export function stripFlashPrefix(id: string): string {
  return id.startsWith('flash-') ? id.slice('flash-'.length) : id;
}

// --- GC keep-walk ------------------------------------------------------------

/** Push v onto the keep set iff it's a plausible local blob ref. `shared:`-
 *  prefixed ids point at ANOTHER account's store and are never ours to keep
 *  (or collect). */
function addBlobRef(keep: Set<string>, v: unknown): void {
  if (typeof v === 'string' && v !== '' && !v.startsWith('shared:')) keep.add(v);
}

/** Collect design.layers[].imageBlobId from one design section (defensive —
 *  server blobs can carry any historical shape). */
function walkDesignLayers(keep: Set<string>, design: unknown): void {
  const layers = asRecord(design)?.layers;
  if (!Array.isArray(layers)) return;
  for (const l of layers) addBlobRef(keep, asRecord(l)?.imageBlobId);
}

/**
 * Blob ids referenced by ONE draft's placed layers. Exported as the membership
 * set for the collab blob routes: a grantee may only read blobs the shared
 * draft's layers actually reference (flash-prefix normalization is the
 * caller's concern — these are the raw stored ids).
 */
export function draftReferencedBlobIds(draft: unknown): Set<string> {
  const keep = new Set<string>();
  walkDesignLayers(keep, asRecord(draft)?.design);
  return keep;
}

/**
 * The server-authoritative GC keep set: every blob id a stored state doc can
 * reach. Must cover EVERY reference path or GC eats live images:
 *   - all drafts' placed layers (v2) + the top-level legacy mirror (v1/compat)
 *   - library tiles: active image + BOTH background-strip variants (the
 *     inactive variant isn't any layer's imageBlobId but must survive)
 *   - capture photos, refine-thread turns, assistant images/variants
 * Defensive throughout — a stored doc can be any historical (or hand-rolled)
 * shape, and a walk that throws would fail the whole GC request.
 */
export function computeKeepSet(state: unknown): Set<string> {
  const keep = new Set<string>();
  const root = asRecord(state);
  if (!root) return keep;

  const drafts = asRecord(root.drafts);
  if (drafts) {
    for (const d of Object.values(drafts)) walkDesignLayers(keep, asRecord(d)?.design);
  }
  walkDesignLayers(keep, root.design);

  const tiles = asRecord(root.library)?.tiles;
  if (Array.isArray(tiles)) {
    for (const t of tiles) {
      const tile = asRecord(t);
      if (!tile) continue;
      addBlobRef(keep, tile.imageBlobId);
      addBlobRef(keep, tile.origBlobId);
      addBlobRef(keep, tile.strippedBlobId);
    }
  }

  const caps = asRecord(root.capture)?.capturedBlobs;
  if (Array.isArray(caps)) {
    for (const cp of caps) addBlobRef(keep, asRecord(cp)?.blobKey);
  }

  const turns = asRecord(root.refine)?.turns;
  if (Array.isArray(turns)) {
    for (const t of turns) addBlobRef(keep, asRecord(t)?.imageBlobId);
  }

  const messages = asRecord(root.assistant)?.messages;
  if (Array.isArray(messages)) {
    for (const m of messages) {
      const msg = asRecord(m);
      if (!msg) continue;
      addBlobRef(keep, msg.imageBlobId);
      if (Array.isArray(msg.variants)) {
        for (const v of msg.variants) addBlobRef(keep, asRecord(v)?.imageBlobId);
      }
    }
  }

  return keep;
}

/** Fresh-blob immunity window. A just-uploaded blob may not be referenced by
 *  any STORED state yet (upload → state push is two requests; a collab
 *  grantee's blob upload lands before their draft PUT), so GC skips anything
 *  younger than this. INK_GC_GRACE_MS overrides it — the e2e suite sets 0 so
 *  backup-gc stays deterministic. Read per-call so tests can vary it. */
const DEFAULT_GC_GRACE_MS = 3_600_000;
function gcGraceMs(): number {
  const raw = process.env.INK_GC_GRACE_MS;
  if (raw != null && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_GC_GRACE_MS;
}

/**
 * Garbage-collect blobs: delete every stored blob whose id isn't in the keep
 * set, and return how many were deleted / kept. Stops the blob store from
 * growing without bound as designs/tiles are deleted.
 *
 * SERVER-AUTHORITATIVE: the keep set is the walk of the freshly-read stored
 * state (computeKeepSet — all drafts + legacy mirror + tile variants +
 * captures + refine + assistant) UNIONED with the client's advisory list. A
 * stale old-bundle client that computed its keep from active stores only
 * (no drafts awareness) can therefore never trick GC into deleting blobs
 * another draft still references.
 *
 * Prefix normalization runs BOTH ways: a kept `xyz` protects a stored
 * `flash-xyz` and vice-versa.
 *
 * CRITICAL SAFETY: an empty keep UNION is a NO-OP — we delete nothing and
 * report everything as kept. An empty union only ever means a brand-new/empty
 * account or a failed load, so it must never be allowed to wipe the store.
 */
export async function gcBlobs(
  hash: string,
  clientKeepIds: string[],
): Promise<{ deleted: number; kept: number }> {
  const all = await listBlobIds(hash);
  const serverKeep = computeKeepSet((await getStateEnvelope(hash)).state);
  const keep = new Set<string>();
  for (const id of serverKeep) keep.add(stripFlashPrefix(id));
  for (const id of clientKeepIds) keep.add(stripFlashPrefix(id));
  // Empty union → no-op (never wipe everything; see note above).
  if (keep.size === 0) {
    return { deleted: 0, kept: all.length };
  }
  const grace = gcGraceMs();
  let deleted = 0;
  for (const id of all) {
    if (keep.has(stripFlashPrefix(id))) continue;
    // Grace window: never collect a blob younger than `grace` (see gcGraceMs).
    if (grace > 0 && (await driver.blobPinnedRecently(hash, id, grace))) continue;
    await deleteBlob(hash, id);
    deleted++;
  }
  return { deleted, kept: all.length - deleted };
}

/** Enumerate every known account's hash (for the discover feed). */
export async function listAllAccountHashes(): Promise<string[]> {
  return driver.listAllAccountHashes();
}
