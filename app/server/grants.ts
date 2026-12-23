// Share grants — the authorization records behind draft sharing.
//
// A grant says "granteeNs may view|edit ownerNs's drafts[draftId]". Two indexes:
//
//   out  ink:grants:out:<ownerNs>   hash field `<draftId>:<granteeNs>` → Grant
//        (fs: ~/.ink/grants-out-<ns>.json)          ← SOURCE OF TRUTH
//   in   ink:grants:in:<granteeNs>  hash field `<ownerNs>:<draftId>` → Grant
//        (fs: ~/.ink/grants-in-<ns>.json)           ← display-only denorm
//
// WHY two: authorization must be a single cheap read keyed by the OWNER (so
// revocation is effective the instant the owner's entry is gone — never cached
// in a session), while "shared with me" must be listable by the GRANTEE
// without scanning every owner. Every enforcement decision reads ONLY
// grants:out (resolveDraftAccess below); the in index FAILS CLOSED — a
// dangling in-entry whose out twin was revoked 404s on access and gets pruned
// the next time the grantee lists their shares.
//
// Writes maintain out THEN in, deletes likewise: a crash in between leaves a
// grant the grantee can't see (harmless — owner re-shares to repair) rather
// than a ghost row suggesting access that doesn't exist.
//
// draftName is captured at share time because the tombstone flow (owner
// deleted the draft, grant intentionally kept until the grantee dismisses it)
// needs a name to show after the draft is gone from the doc.
//
// Composite field keys are unambiguous: draftId matches DRAFT_ID_RE (no ':')
// and an ns is 64-hex (no ':'), both validated before any storage touch.
//
// Storage selection mirrors handles.ts/auth.ts: Redis when running on Vercel,
// the ~/.ink filesystem otherwise (local dev + hermetic e2e).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Redis } from '@upstash/redis';
import { hasVercelStorage } from './storage/vercel.js';
import { isValidHash } from './accounts.js';

/** Path-traversal + key-syntax guard for client-supplied draft ids. */
export const DRAFT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidDraftId(id: unknown): id is string {
  return typeof id === 'string' && DRAFT_ID_RE.test(id);
}

export type GrantRole = 'view' | 'edit';

export type Grant = {
  role: GrantRole;
  /** Draft name at share time — shown by the tombstone flow after deletion. */
  draftName: string;
  createdAt: number;
};

export type OutGrant = Grant & { draftId: string; granteeNs: string };
export type InGrant = Grant & { ownerNs: string; draftId: string };

// --- storage plumbing --------------------------------------------------------

let _redis: Redis | null = null;
function redis(): Redis {
  if (_redis) return _redis;
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('grants: Redis REST env vars missing');
  _redis = new Redis({ url, token });
  return _redis;
}

const outKey = (ownerNs: string) => `ink:grants:out:${ownerNs}`;
const inKey = (granteeNs: string) => `ink:grants:in:${granteeNs}`;

// Same HOME-relative root as storage/fs.ts — the e2e suite points HOME at a
// temp dir before the server loads, so these land in the hermetic sandbox.
// ns is isValidHash-checked before any path is built — no traversal surface.
const ROOT = path.join(os.homedir(), '.ink');
const outFile = (ownerNs: string) => path.join(ROOT, `grants-out-${ownerNs}.json`);
const inFile = (granteeNs: string) => path.join(ROOT, `grants-in-${granteeNs}.json`);

const outField = (draftId: string, granteeNs: string) => `${draftId}:${granteeNs}`;
const inField = (ownerNs: string, draftId: string) => `${ownerNs}:${draftId}`;

async function readMapFile(file: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // missing/corrupt file → empty map (fail closed: no grants)
  }
  return {};
}

/** Atomic-enough JSON write (tmp + rename), matching storage/fs.ts. The fs
 *  path is single-process dev/e2e, so read-modify-write races don't arise;
 *  the multi-instance Vercel deploy uses Redis hash ops instead. */
async function writeMapFile(file: string, map: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(map));
  await fs.rename(tmp, file);
}

/** Defensive parse of a stored grant value (Redis may hand back a parsed
 *  object or a JSON string depending on how it was written). Anything that
 *  doesn't carry a valid role is treated as no-grant — fail closed. */
function coerceGrant(x: unknown): Grant | null {
  let v = x;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (r.role !== 'view' && r.role !== 'edit') return null;
  return {
    role: r.role,
    draftName: typeof r.draftName === 'string' ? r.draftName : '',
    createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
  };
}

async function readOutMap(ownerNs: string): Promise<Record<string, unknown>> {
  if (hasVercelStorage()) {
    return (await redis().hgetall<Record<string, unknown>>(outKey(ownerNs))) ?? {};
  }
  return readMapFile(outFile(ownerNs));
}

async function readInMap(granteeNs: string): Promise<Record<string, unknown>> {
  if (hasVercelStorage()) {
    return (await redis().hgetall<Record<string, unknown>>(inKey(granteeNs))) ?? {};
  }
  return readMapFile(inFile(granteeNs));
}

// --- mutation ------------------------------------------------------------------

/**
 * Create or update (re-share = role change) a grant. Maintains out THEN in.
 * createdAt is preserved across role updates — it's "shared since", not
 * "role last changed".
 */
export async function putGrant(
  ownerNs: string,
  draftId: string,
  granteeNs: string,
  role: GrantRole,
  draftName: string,
): Promise<void> {
  if (!isValidHash(ownerNs) || !isValidHash(granteeNs) || !isValidDraftId(draftId)) {
    throw new Error('grants.putGrant: bad key');
  }
  const existing = await getGrant(ownerNs, draftId, granteeNs);
  const grant: Grant = { role, draftName, createdAt: existing?.createdAt ?? Date.now() };
  if (hasVercelStorage()) {
    await redis().hset(outKey(ownerNs), { [outField(draftId, granteeNs)]: grant });
    await redis().hset(inKey(granteeNs), { [inField(ownerNs, draftId)]: grant });
    return;
  }
  const out = await readMapFile(outFile(ownerNs));
  out[outField(draftId, granteeNs)] = grant;
  await writeMapFile(outFile(ownerNs), out);
  const inn = await readMapFile(inFile(granteeNs));
  inn[inField(ownerNs, draftId)] = grant;
  await writeMapFile(inFile(granteeNs), inn);
}

/** Delete a grant from BOTH indexes (out first — revocation is effective the
 *  moment the source-of-truth entry is gone). Idempotent. */
export async function deleteGrant(
  ownerNs: string,
  draftId: string,
  granteeNs: string,
): Promise<void> {
  if (!isValidHash(ownerNs) || !isValidHash(granteeNs) || !isValidDraftId(draftId)) return;
  if (hasVercelStorage()) {
    await redis().hdel(outKey(ownerNs), outField(draftId, granteeNs));
    await redis().hdel(inKey(granteeNs), inField(ownerNs, draftId));
    return;
  }
  const out = await readMapFile(outFile(ownerNs));
  delete out[outField(draftId, granteeNs)];
  await writeMapFile(outFile(ownerNs), out);
  const inn = await readMapFile(inFile(granteeNs));
  delete inn[inField(ownerNs, draftId)];
  await writeMapFile(inFile(granteeNs), inn);
}

// --- reads ---------------------------------------------------------------------

/** The grant for (owner, draft, grantee), reading ONLY grants:out. Null when
 *  absent/invalid — fail closed. */
export async function getGrant(
  ownerNs: string,
  draftId: string,
  granteeNs: string,
): Promise<Grant | null> {
  if (!isValidHash(ownerNs) || !isValidHash(granteeNs) || !isValidDraftId(draftId)) return null;
  if (hasVercelStorage()) {
    return coerceGrant(await redis().hget(outKey(ownerNs), outField(draftId, granteeNs)));
  }
  return coerceGrant((await readMapFile(outFile(ownerNs)))[outField(draftId, granteeNs)]);
}

/**
 * The enforcement helper every collab/share route funnels through: caller's
 * access to ownerNs's drafts[draftId]. Reads ONLY grants:out — never a cached
 * session value — so revocation takes effect within one poll tick.
 */
export async function resolveDraftAccess(
  callerNs: string,
  ownerNs: string,
  draftId: string,
): Promise<'owner' | 'edit' | 'view' | null> {
  if (!isValidHash(callerNs) || !isValidHash(ownerNs) || !isValidDraftId(draftId)) return null;
  if (callerNs === ownerNs) return 'owner';
  return (await getGrant(ownerNs, draftId, callerNs))?.role ?? null;
}

/** All grants the owner issued for one draft (owner's share list + cap check). */
export async function listGrantsForDraft(
  ownerNs: string,
  draftId: string,
): Promise<OutGrant[]> {
  if (!isValidHash(ownerNs) || !isValidDraftId(draftId)) return [];
  const map = await readOutMap(ownerNs);
  const prefix = `${draftId}:`;
  const out: OutGrant[] = [];
  for (const [field, value] of Object.entries(map)) {
    if (!field.startsWith(prefix)) continue;
    const granteeNs = field.slice(prefix.length);
    const grant = coerceGrant(value);
    if (!grant || !isValidHash(granteeNs)) continue;
    out.push({ ...grant, draftId, granteeNs });
  }
  return out;
}

/** The grantee's denormalized "shared with me" list. DISPLAY-ONLY: callers
 *  must re-check each row against grants:out (getGrant) before trusting it. */
export async function listGrantsIn(granteeNs: string): Promise<InGrant[]> {
  if (!isValidHash(granteeNs)) return [];
  const map = await readInMap(granteeNs);
  const out: InGrant[] = [];
  for (const [field, value] of Object.entries(map)) {
    const idx = field.indexOf(':');
    if (idx < 0) continue;
    const ownerNs = field.slice(0, idx);
    const draftId = field.slice(idx + 1);
    const grant = coerceGrant(value);
    if (!grant || !isValidHash(ownerNs) || !isValidDraftId(draftId)) continue;
    out.push({ ...grant, ownerNs, draftId });
  }
  return out;
}
