/**
 * SHA-256 hex digest of a string, using the browser's SubtleCrypto.
 */
export async function sha256Hex(input: string): Promise<string> {
  const buf = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * SHA-256 hex digest of raw bytes. Used to fingerprint normalized image blobs
 * for dedup — re-uploading the same picture mints the same hash, so we can
 * skip minting a duplicate blob/tile. Sibling to sha256Hex (which hashes a
 * string); this one takes the bytes directly so we don't round-trip an image
 * through a string encoding.
 */
export async function sha256HexBytes(
  buf: ArrayBuffer | Uint8Array,
): Promise<string> {
  // Copy into a fresh Uint8Array backed by a plain ArrayBuffer. This sidesteps
  // the lib.dom BufferSource/ArrayBufferLike strictness (a SharedArrayBuffer-
  // backed view isn't assignable) and matches how sha256Hex feeds digest.
  const view = new Uint8Array(buf instanceof Uint8Array ? buf.byteLength : buf.byteLength);
  view.set(buf instanceof Uint8Array ? buf : new Uint8Array(buf));
  const digest = await crypto.subtle.digest('SHA-256', view);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
