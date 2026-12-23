/**
 * Id for a freshly generated image, also used as its blob id. The random part
 * matters: ids made only of a timestamp and a counter can be guessed by anyone
 * who knows roughly when an image was made.
 */
export function newFlashId(): string {
  const random = [...crypto.getRandomValues(new Uint8Array(12))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `flash_${Date.now().toString(36)}_${random}`;
}
