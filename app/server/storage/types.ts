// Storage driver contract. Two implementations exist:
//   - fs.ts      filesystem under ~/.ink (local dev + e2e; the original model)
//   - vercel.ts  Vercel Blob (image bytes) + Upstash Redis (index + state)
//
// accounts.ts picks one at startup and keeps ALL the policy on top (hash
// validation, envelope versioning / optimistic concurrency, blob GC, flash-
// prefix normalization). A driver only does raw, dumb I/O — so the subtle
// logic lives in exactly one place regardless of backend.

export type StateEnvelope = {
  version: number;
  updatedAt: number;
  state: unknown | null;
};

export interface StorageDriver {
  /** Human-readable backend name, for logs / health. */
  readonly name: string;

  // --- account index ---
  isKnown(hash: string): Promise<boolean>;
  addAccount(hash: string): Promise<void>;
  /** Every account hash this backend knows about (for the discover feed). */
  listAllAccountHashes(): Promise<string[]>;

  // --- per-account state envelope ---
  /** The stored envelope, or null when nothing has been written yet. */
  getEnvelope(hash: string): Promise<StateEnvelope | null>;
  /** Persist an already-built envelope verbatim (versioning done by caller). */
  putEnvelope(hash: string, env: StateEnvelope): Promise<void>;

  // --- per-account image blobs ---
  putBlob(hash: string, id: string, data: Buffer): Promise<void>;
  getBlob(hash: string, id: string): Promise<Buffer | null>;
  deleteBlob(hash: string, id: string): Promise<void>;
  listBlobIds(hash: string): Promise<string[]>;
  /**
   * GC grace-window probe: was this blob written within the last `graceMs`?
   * A freshly-uploaded blob may not be referenced by any STORED state yet
   * (upload → state push is a two-request client dance, and a collab grantee's
   * blob upload lands before their draft PUT), so gcBlobs must never collect
   * young blobs. fs answers from file mtime; vercel from a short-TTL Redis
   * "pin" key written alongside putBlob (Vercel Blob has no cheap mtime).
   */
  blobPinnedRecently(hash: string, id: string, graceMs: number): Promise<boolean>;
}
