// Filesystem storage driver. Blobs and the known-hashes index live under
// ~/.ink/ — the original single-host model, used for local dev and the e2e
// suite (which points HOME at a temp dir). Unchanged behavior from the
// pre-Vercel accounts.ts; only reshaped to the StorageDriver interface.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { StateEnvelope, StorageDriver } from './types.js';

const ROOT = path.join(os.homedir(), '.ink');
const INDEX_FILE = path.join(ROOT, 'accounts.json');

const HASH_RE = /^[a-f0-9]{64}$/;
const isValidHash = (h: unknown): h is string =>
  typeof h === 'string' && HASH_RE.test(h);

// State is wrapped in a versioned envelope so concurrent writers can be
// detected. Files written before versioning existed are plain state objects
// with no marker — treated as version 0; the next write upgrades them.
const ENVELOPE_MARKER = '__inkStateEnvelope';

async function ensureRoot(): Promise<void> {
  await fs.mkdir(ROOT, { recursive: true });
}

function stateFile(hash: string): string {
  return path.join(ROOT, `state-${hash}.json`);
}

function blobDir(hash: string): string {
  return path.join(ROOT, 'blobs', hash);
}

function blobFile(hash: string, id: string): string {
  return path.join(blobDir(hash), id);
}

export const fsDriver: StorageDriver = {
  name: 'filesystem (~/.ink)',

  async isKnown(hash) {
    try {
      const raw = await fs.readFile(INDEX_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) && parsed.includes(hash);
    } catch {
      return false;
    }
  },

  async addAccount(hash) {
    await ensureRoot();
    let list: string[] = [];
    try {
      const raw = await fs.readFile(INDEX_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.filter(isValidHash);
    } catch {
      /* no index yet */
    }
    if (!list.includes(hash)) {
      await fs.writeFile(INDEX_FILE, JSON.stringify([...list, hash], null, 2));
    }
  },

  async listAllAccountHashes() {
    // Scan state-*.json so an account surfaces in discover once it has state.
    try {
      const entries = await fs.readdir(ROOT);
      const hashes: string[] = [];
      for (const e of entries) {
        const m = e.match(/^state-([a-f0-9]{64})\.json$/);
        if (m) hashes.push(m[1]);
      }
      return hashes;
    } catch {
      return [];
    }
  },

  async getEnvelope(hash) {
    try {
      const raw = await fs.readFile(stateFile(hash), 'utf8');
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed as Record<string, unknown>)[ENVELOPE_MARKER]
      ) {
        const p = parsed as Record<string, unknown>;
        return {
          version: Number.isInteger(p.version) ? (p.version as number) : 0,
          updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : 0,
          state: (p.state as unknown) ?? null,
        };
      }
      // Legacy plain-state file: the whole document IS the state, version 0.
      return { version: 0, updatedAt: 0, state: parsed };
    } catch {
      return null;
    }
  },

  async putEnvelope(hash, env: StateEnvelope) {
    await ensureRoot();
    const doc = {
      [ENVELOPE_MARKER]: 1,
      version: env.version,
      updatedAt: env.updatedAt,
      state: env.state,
    };
    // Re-ensure right before writing: a flush during a fast teardown (or a
    // wiped temp HOME in tests) can race the mkdir, leaving rename to ENOENT.
    await ensureRoot();
    const tmp = stateFile(hash) + '.tmp';
    try {
      await fs.writeFile(tmp, JSON.stringify(doc));
      await fs.rename(tmp, stateFile(hash));
    } catch (err) {
      // The root can vanish mid-write if the process is being torn down while
      // a keepalive flush is still in flight (e.g. Playwright wiping its temp
      // HOME). Benign — no live client to serve — so swallow the vanished dir.
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
  },

  async putBlob(hash, id, data) {
    await fs.mkdir(blobDir(hash), { recursive: true });
    const tmp = blobFile(hash, id) + '.tmp';
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, blobFile(hash, id));
  },

  async getBlob(hash, id) {
    try {
      return await fs.readFile(blobFile(hash, id));
    } catch {
      return null;
    }
  },

  async deleteBlob(hash, id) {
    try {
      await fs.unlink(blobFile(hash, id));
    } catch {
      /* already gone */
    }
  },

  async listBlobIds(hash) {
    try {
      const entries = await fs.readdir(blobDir(hash));
      // Skip half-written .tmp files from interrupted PUTs.
      return entries.filter((e) => !e.endsWith('.tmp'));
    } catch {
      return [];
    }
  },

  async blobPinnedRecently(hash, id, graceMs) {
    // The file's mtime IS the write time here (putBlob rename lands atomically),
    // so no extra bookkeeping is needed on this backend.
    try {
      const st = await fs.stat(blobFile(hash, id));
      return Date.now() - st.mtimeMs < graceMs;
    } catch {
      // Missing/unstatable → not pinned; GC's keep-set is the real safety net.
      return false;
    }
  },
};
