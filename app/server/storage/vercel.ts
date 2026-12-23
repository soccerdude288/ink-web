// Vercel storage driver — for the serverless deploy where the filesystem is
// ephemeral. Two managed backends:
//
//   Upstash Redis  account index, per-account state envelopes, and a
//                  blob-id -> blob-URL map (so reads never enumerate Blob).
//   Vercel Blob    the actual image bytes (generated PNGs, capture frames).
//
// Blobs are stored with a random suffix so their public URLs are unguessable;
// we always resolve a (hash,id) to its URL through Redis, never by guessing a
// path. Selected by accounts.ts only when hasVercelStorage() is true.

import { Redis } from '@upstash/redis';
import { put as blobPut, del as blobDel } from '@vercel/blob';
import type { StateEnvelope, StorageDriver } from './types.js';

const ACCOUNTS_KEY = 'ink:accounts';
const stateKey = (hash: string) => `ink:state:${hash}`;
const blobMapKey = (hash: string) => `ink:blobs:${hash}`; // Redis hash: id -> url
// Short-lived "freshly written" marker per blob — Vercel Blob has no cheap
// mtime lookup, so putBlob drops this key and blobPinnedRecently checks it.
// The TTL is the grace window (1h, matching accounts.ts's default).
const gcPinKey = (hash: string, id: string) => `ink:gcpin:${hash}:${id}`;
const GC_PIN_TTL_S = 3600;

/**
 * True when this driver should be active. Requires BOTH the storage creds AND
 * actually running on Vercel (`VERCEL=1`, set in build + function runtime).
 *
 * The `VERCEL` gate is load-bearing for safety: `vercel link` / `vercel env
 * pull` leaves the real KV/Blob creds in `.env.local`, which Vite's loadEnv
 * pulls into process.env. Without this gate, `npm run dev`, `npm start`, AND
 * the e2e suite would silently read/write PRODUCTION storage. Gating on VERCEL
 * keeps every local context on the filesystem driver (~/.ink) while the
 * deployed function uses the cloud backend. Set INK_FORCE_VERCEL_STORAGE=1 to
 * opt a local process into cloud storage deliberately.
 */
export function hasVercelStorage(): boolean {
  if (!process.env.VERCEL && !process.env.INK_FORCE_VERCEL_STORAGE) return false;
  const hasRedis = Boolean(
    (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) ||
      (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN),
  );
  const hasBlob = Boolean(process.env.BLOB_READ_WRITE_TOKEN);
  return hasRedis && hasBlob;
}

let _redis: Redis | null = null;
function redis(): Redis {
  if (_redis) return _redis;
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!url || !token) {
    throw new Error('vercel storage driver: Redis REST env vars missing');
  }
  _redis = new Redis({ url, token });
  return _redis;
}

const blobToken = () => process.env.BLOB_READ_WRITE_TOKEN;

export const vercelDriver: StorageDriver = {
  name: 'vercel (blob + upstash redis)',

  async isKnown(hash) {
    return (await redis().sismember(ACCOUNTS_KEY, hash)) === 1;
  },

  async addAccount(hash) {
    await redis().sadd(ACCOUNTS_KEY, hash);
  },

  async listAllAccountHashes() {
    return await redis().smembers(ACCOUNTS_KEY);
  },

  async getEnvelope(hash) {
    // @upstash/redis JSON-deserializes on read, so this comes back as an object.
    const env = await redis().get<StateEnvelope>(stateKey(hash));
    if (!env || typeof env !== 'object') return null;
    return {
      version: Number.isInteger(env.version) ? env.version : 0,
      updatedAt: typeof env.updatedAt === 'number' ? env.updatedAt : 0,
      state: env.state ?? null,
    };
  },

  async putEnvelope(hash, env: StateEnvelope) {
    await redis().set(stateKey(hash), env);
  },

  async putBlob(hash, id, data) {
    // Overwrite semantics: drop any prior blob for this id first so we don't
    // orphan bytes in Blob storage when the same id is re-PUT.
    const prior = (await redis().hget<string>(blobMapKey(hash), id)) ?? null;
    const { url } = await blobPut(`blobs/${hash}/${id}`, data, {
      access: 'public',
      addRandomSuffix: true,
      contentType: 'application/octet-stream',
      token: blobToken(),
    });
    await redis().hset(blobMapKey(hash), { [id]: url });
    // Best-effort GC pin: marks the blob as freshly written so gcBlobs skips
    // it during the grace window even before any stored state references it.
    // A failed pin only narrows the grace protection — never blocks the upload.
    await redis()
      .set(gcPinKey(hash, id), 1, { ex: GC_PIN_TTL_S })
      .catch(() => {});
    if (prior && prior !== url) {
      await blobDel(prior, { token: blobToken() }).catch(() => {});
    }
  },

  async getBlob(hash, id) {
    const url = await redis().hget<string>(blobMapKey(hash), id);
    if (!url) return null;
    const res = await fetch(url);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  },

  async deleteBlob(hash, id) {
    const url = await redis().hget<string>(blobMapKey(hash), id);
    if (!url) return;
    await blobDel(url, { token: blobToken() }).catch(() => {});
    await redis().hdel(blobMapKey(hash), id);
  },

  async listBlobIds(hash) {
    return await redis().hkeys(blobMapKey(hash));
  },

  async blobPinnedRecently(hash, id) {
    // The pin key's TTL (1h) is the grace window on this backend — graceMs is
    // expressed by the key's expiry, not compared here. accounts.gcBlobs
    // bypasses this call entirely when the grace is overridden to 0 (e2e).
    try {
      return (await redis().exists(gcPinKey(hash, id))) === 1;
    } catch {
      // Fail CLOSED for GC: if we can't tell, treat the blob as fresh and keep
      // it — an extra orphan for an hour beats deleting a just-uploaded image.
      return true;
    }
  },
};
