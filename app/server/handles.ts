// Handles + account records — the identity layer for sharing.
//
// WHY a separate registry: a handle is the PUBLIC name other users type to
// share a draft with you, so it must be (a) unique across all accounts and
// (b) never leak the account namespace it maps to (the ns is a storage key,
// not a secret credential, but exposing it would widen the grandfathered
// Discover authorHash surface — see security invariants). Two small stores:
//
//   account record  ink:account:<ns>   / ~/.ink/account-<ns>.json
//                   { handle, displayName, handleChangedAt, createdAt }
//   handle registry ink:handle:<h>     / ~/.ink/handles/<h>
//                   { ns } while claimed; { ns:null, releasedAt, prevNs }
//                   while a renamed-away handle sits in quarantine.
//
// Claims are ATOMIC (Redis SET NX / fs open 'wx'; a Lua compare-and-set for
// quarantine takeover — no read-then-write TOCTOU on the multi-instance
// Vercel deploy; the fs read+unlink+'wx' path is single-process dev/e2e).
// Renames are limited to 1 per 30 days and the released handle is quarantined
// for 30 days so a follower can't be impersonated the moment a handle frees up.
//
// Storage selection mirrors auth.ts sessions: Redis when running on Vercel,
// the ~/.ink filesystem otherwise (local dev + hermetic e2e).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Redis } from '@upstash/redis';
import { hasVercelStorage } from './storage/vercel.js';
import { isValidHash } from './accounts.js';

export const HANDLE_RE = /^[a-z0-9-]{3,20}$/;

// Words that would collide with routes, read as official, or enable
// impersonation of the app itself. Checked after the regex, before storage.
export const RESERVED = new Set([
  'admin',
  'ink',
  'api',
  'support',
  'me',
  'all',
  'shared',
  'discover',
  'settings',
  'studio',
  'pieces',
  'sessions',
  'capture',
  'system',
  'mod',
  'help',
]);

const DAY_MS = 24 * 60 * 60 * 1000;

// 30-day defaults. Env overrides exist ONLY so the e2e
// suite can exercise the takeover/cooldown-expiry paths without time travel
// (same pattern as INK_GC_GRACE_MS); production never sets them.
function quarantineMs(): number {
  const v = Number(process.env.INK_HANDLE_QUARANTINE_MS);
  return Number.isFinite(v) && v >= 0 ? v : 30 * DAY_MS;
}
function renameCooldownMs(): number {
  const v = Number(process.env.INK_HANDLE_COOLDOWN_MS);
  return Number.isFinite(v) && v >= 0 ? v : 30 * DAY_MS;
}

export type AccountRecord = {
  handle: string | null;
  displayName: string | null;
  handleChangedAt: number | null; // last RENAME time — null until the first rename
  createdAt: number;
};

// Registry entry: `ns` is the owning account while claimed; ns:null +
// releasedAt marks a renamed-away handle sitting in quarantine (prevNs kept
// for debugging only — it never authorizes anything).
type HandleEntry = { ns: string | null; releasedAt?: number; prevNs?: string };

export function isValidHandle(h: unknown): h is string {
  return typeof h === 'string' && HANDLE_RE.test(h);
}

// --- storage plumbing --------------------------------------------------------

let _redis: Redis | null = null;
function redis(): Redis {
  if (_redis) return _redis;
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('handles: Redis REST env vars missing');
  _redis = new Redis({ url, token });
  return _redis;
}

const accountKey = (ns: string) => `ink:account:${ns}`;
const handleKey = (h: string) => `ink:handle:${h}`;

// Same HOME-relative root as storage/fs.ts — the e2e suite points HOME at a
// temp dir before the server loads, so these land in the hermetic sandbox.
const ROOT = path.join(os.homedir(), '.ink');
const HANDLES_DIR = path.join(ROOT, 'handles');
// Handle names are HANDLE_RE-validated (no '/', no '.') and ns is 64-hex
// (isValidHash) before any path is built — no traversal surface.
const accountFile = (ns: string) => path.join(ROOT, `account-${ns}.json`);
const handleFile = (h: string) => path.join(HANDLES_DIR, h);

async function readJsonFile(file: string): Promise<unknown | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/** Atomic-enough JSON write (tmp + rename), matching storage/fs.ts. */
async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value));
  await fs.rename(tmp, file);
}

function coerceEntry(x: unknown): HandleEntry | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as Record<string, unknown>;
  return {
    ns: typeof r.ns === 'string' ? r.ns : null,
    releasedAt: typeof r.releasedAt === 'number' ? r.releasedAt : undefined,
    prevNs: typeof r.prevNs === 'string' ? r.prevNs : undefined,
  };
}

function coerceRecord(x: unknown): AccountRecord | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as Record<string, unknown>;
  return {
    handle: typeof r.handle === 'string' ? r.handle : null,
    displayName: typeof r.displayName === 'string' ? r.displayName : null,
    handleChangedAt: typeof r.handleChangedAt === 'number' ? r.handleChangedAt : null,
    createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
  };
}

// --- account records ---------------------------------------------------------

export async function getAccountRecord(ns: string): Promise<AccountRecord | null> {
  if (!isValidHash(ns)) return null;
  if (hasVercelStorage()) {
    return coerceRecord(await redis().get<AccountRecord>(accountKey(ns)));
  }
  return coerceRecord(await readJsonFile(accountFile(ns)));
}

export async function putAccountRecord(ns: string, rec: AccountRecord): Promise<void> {
  if (!isValidHash(ns)) throw new Error('handles.putAccountRecord: bad ns');
  if (hasVercelStorage()) {
    await redis().set(accountKey(ns), rec);
    return;
  }
  await writeJsonFile(accountFile(ns), rec);
}

/**
 * Called on every login (establishSession): keep displayName fresh from the
 * identity provider and make sure a record EXISTS so createdAt is stamped.
 * Never touches handle/handleChangedAt — login must not clobber a claim.
 */
export async function upsertDisplayName(ns: string, displayName: string | undefined): Promise<void> {
  const rec = await getAccountRecord(ns);
  if (!rec) {
    await putAccountRecord(ns, {
      handle: null,
      displayName: displayName ?? null,
      handleChangedAt: null,
      createdAt: Date.now(),
    });
    return;
  }
  // Skip the write when nothing changed — this runs on every login/poll-relogin.
  if (!displayName || rec.displayName === displayName) return;
  await putAccountRecord(ns, { ...rec, displayName });
}

// --- handle registry ---------------------------------------------------------

async function readEntry(h: string): Promise<HandleEntry | null> {
  if (hasVercelStorage()) {
    return coerceEntry(await redis().get<HandleEntry>(handleKey(h)));
  }
  return coerceEntry(await readJsonFile(handleFile(h)));
}

/** Registry lookup: handle → owning ns, or null when free/quarantined. */
export async function resolveHandle(h: string): Promise<string | null> {
  if (!isValidHandle(h) || RESERVED.has(h)) return null;
  const entry = await readEntry(h);
  return entry && typeof entry.ns === 'string' ? entry.ns : null;
}

// The entire occupied-key decision (already ours / quarantine expired / taken)
// runs INSIDE Redis so two racing claimers can't both pass a read-then-write
// check. Returns 1 = the key now belongs to ARGV[2], 0 = taken.
//   KEYS[1] = ink:handle:<h>
//   ARGV[1] = new entry JSON, ARGV[2] = claimer ns,
//   ARGV[3] = now (ms), ARGV[4] = quarantine window (ms)
const TAKEOVER_LUA = `
local cur = redis.call('GET', KEYS[1])
if not cur then
  redis.call('SET', KEYS[1], ARGV[1])
  return 1
end
local ok, val = pcall(cjson.decode, cur)
if not ok or type(val) ~= 'table' then return 0 end
if val.ns == ARGV[2] then return 1 end
if val.ns == cjson.null or val.ns == nil then
  local rel = tonumber(val.releasedAt) or 0
  if tonumber(ARGV[3]) - rel >= tonumber(ARGV[4]) then
    redis.call('SET', KEYS[1], ARGV[1])
    return 1
  end
end
return 0
`;

// Compare-and-release: quarantine the handle ONLY if it still points at the
// renamer — never blind-overwrite a key someone else validly claimed.
//   ARGV[1] = expected owner ns, ARGV[2] = quarantine entry JSON
const RELEASE_LUA = `
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local ok, val = pcall(cjson.decode, cur)
if not ok or type(val) ~= 'table' or val.ns ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

/** Atomically claim the registry key for `ns`. True = ours now (fresh claim,
 *  idempotent re-claim, or quarantine takeover); false = someone else holds it. */
async function registryClaim(ns: string, h: string): Promise<boolean> {
  const fresh: HandleEntry = { ns };
  if (hasVercelStorage()) {
    // Fast path: SET NX wins the empty key atomically.
    if ((await redis().set(handleKey(h), fresh, { nx: true })) === 'OK') return true;
    // Occupied: the takeover CAS re-reads and decides inside Redis.
    const res = await redis().eval<(string | number)[], number>(
      TAKEOVER_LUA,
      [handleKey(h)],
      [JSON.stringify(fresh), ns, Date.now(), quarantineMs()],
    );
    return res === 1;
  }
  // Filesystem (single-process dev/e2e): open 'wx' is the atomic NX claim.
  await fs.mkdir(HANDLES_DIR, { recursive: true });
  try {
    const fh = await fs.open(handleFile(h), 'wx');
    try {
      await fh.writeFile(JSON.stringify(fresh));
    } finally {
      await fh.close();
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
  }
  const cur = await readEntry(h);
  if (cur?.ns === ns) return true; // already ours (retry after a partial rename)
  const quarantineExpired =
    cur?.ns === null &&
    typeof cur.releasedAt === 'number' &&
    Date.now() - cur.releasedAt >= quarantineMs();
  if (!quarantineExpired) return false;
  // Takeover: unlink + re-open 'wx'. Single-process, so no second claimer can
  // slip between the two syscalls (the Redis path is the multi-instance one).
  await fs.unlink(handleFile(h)).catch(() => {});
  try {
    const fh = await fs.open(handleFile(h), 'wx');
    try {
      await fh.writeFile(JSON.stringify(fresh));
    } finally {
      await fh.close();
    }
    return true;
  } catch {
    return false;
  }
}

/** Put a renamed-away handle into 30-day quarantine (only if `ns` still owns it). */
async function registryRelease(h: string, ns: string): Promise<void> {
  const entry: HandleEntry = { ns: null, releasedAt: Date.now(), prevNs: ns };
  if (hasVercelStorage()) {
    await redis().eval<(string | number)[], number>(
      RELEASE_LUA,
      [handleKey(h)],
      [ns, JSON.stringify(entry)],
    );
    return;
  }
  const cur = await readEntry(h);
  if (cur?.ns !== ns) return;
  await writeJsonFile(handleFile(h), entry);
}

// --- public claim/check API ----------------------------------------------------

export type ClaimResult =
  | { ok: true; handle: string }
  | { ok: false; reason: 'invalid' | 'reserved' | 'taken' }
  | { ok: false; reason: 'cooldown'; retryAfterDays: number };

/**
 * Claim `h` for account `ns` — first claim or rename.
 *
 * Order matters: the NEW handle is claimed first, so a mid-rename crash can
 * never leave the account with no handle at all; a retry of the same claim is
 * idempotent (the registry already points at us). Only after the new claim
 * succeeds is the old handle quarantined and the account record updated.
 */
export async function claimHandle(ns: string, h: string): Promise<ClaimResult> {
  if (!isValidHandle(h)) return { ok: false, reason: 'invalid' };
  if (RESERVED.has(h)) return { ok: false, reason: 'reserved' };

  const rec = await getAccountRecord(ns);
  if (rec?.handle === h) return { ok: true, handle: h }; // no-op re-claim

  // Rename cooldown: handleChangedAt is stamped on RENAMES only, so a brand-new
  // account can fix a typo'd first handle immediately — after that, 1 per 30d.
  const isRename = Boolean(rec?.handle);
  if (isRename && rec!.handleChangedAt !== null) {
    const remaining = renameCooldownMs() - (Date.now() - rec!.handleChangedAt!);
    if (remaining > 0) {
      return { ok: false, reason: 'cooldown', retryAfterDays: Math.ceil(remaining / DAY_MS) };
    }
  }

  if (!(await registryClaim(ns, h))) return { ok: false, reason: 'taken' };

  if (isRename) await registryRelease(rec!.handle!, ns);
  await putAccountRecord(ns, {
    handle: h,
    displayName: rec?.displayName ?? null,
    handleChangedAt: isRename ? Date.now() : (rec?.handleChangedAt ?? null),
    createdAt: rec?.createdAt ?? Date.now(),
  });
  return { ok: true, handle: h };
}

export type CheckResult = {
  valid: boolean;
  available: boolean;
  reason?: 'invalid' | 'reserved' | 'taken';
};

/** Availability probe for the claim UI. Never mutates anything. */
export async function checkHandle(ns: string, h: string): Promise<CheckResult> {
  if (!isValidHandle(h)) return { valid: false, available: false, reason: 'invalid' };
  if (RESERVED.has(h)) return { valid: false, available: false, reason: 'reserved' };
  const entry = await readEntry(h);
  if (!entry || entry.ns === ns) return { valid: true, available: true };
  const quarantineExpired =
    entry.ns === null &&
    typeof entry.releasedAt === 'number' &&
    Date.now() - entry.releasedAt >= quarantineMs();
  if (quarantineExpired) return { valid: true, available: true };
  return { valid: true, available: false, reason: 'taken' };
}
