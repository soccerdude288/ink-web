// Human layer names for pieces placed from a library tile.
//
// Layers used to be named "piece · 4" (or worse, carried a "14×12 cm" suffix
// that went stale the moment the user resized). This derives a short, readable
// name from what the user actually asked for — the prompt — with sane
// fallbacks, and NO dimensions baked in: sizes render live in the layer list's
// meta row (the studio surface owns that), so the name never lies.
//
// Used everywhere a tile becomes a layer.

/** The tile fields naming cares about — structural so callers can pass a
 *  LibraryTile (or anything tile-shaped) without importing the store type. */
export type NameableTile = {
  prompt?: string;
  style?: string;
  subject?: string;
  mode?: string;
  hash?: string;
};

// Longest name that still fits a layer-list row / session chip without
// truncating mid-UI. Enforced word-by-word so we never cut inside a word.
const MAX_LEN = 22;

/**
 * Derive a display name for a layer created from `tile`, unique among
 * `existing` names.
 *
 * Base: the prompt, lowercased, leading article stripped, first 3 words,
 * capped at MAX_LEN chars by dropping whole words (a single over-long word is
 * the one place we hard-slice — an unbreakable 23-char token beats an empty
 * name). Fallbacks when there's no usable prompt: subject (unless 'auto') →
 * style → 'upload' for photo-sourced tiles ('photo' mode or an upload hash) →
 * 'piece'. Collisions dedupe as "name · 2", "name · 3", …
 */
/** NameableTile plus the blob-id fields needed to link a layer back to its
 *  source tile. Structural for the same reason as NameableTile — a LibraryTile
 *  satisfies it without this lib importing the store. */
export type LinkableTile = NameableTile & {
  imageBlobId?: string;
  origBlobId?: string;
  strippedBlobId?: string;
};

// Names minted before layerNameForTile existed: "piece · N" (bare placement
// counter) and "<style> · Ncm" (dimensions baked into the name — the exact
// staleness this module was written to kill). Anything else is user-authored
// or already prompt-derived and must pass through untouched — note "peony ·
// shoulder" style names fail both patterns because the suffix isn't a number.
const LEGACY_NAME_PATTERNS = [/^piece · \d+$/, /^(piece|[a-z][a-z -]*) · \d+(\.\d+)?cm$/];

/**
 * Display name for a layer, rescuing legacy generics at render time.
 *
 * Layers placed before layerNameForTile existed were stored as "piece · 3" /
 * "realism · 9cm" — a whole list of those is indistinguishable. Layer.name is
 * persisted AND synced, so rewriting stored names would churn every device;
 * instead, when the name matches a legacy pattern and the layer still links to
 * a library tile, derive the prompt-based name display-side. Everything else
 * returns layer.name verbatim.
 */
export function layerDisplayName(
  layer: { name: string; imageBlobId?: string },
  tiles: LinkableTile[],
): string {
  if (!layer.imageBlobId || !LEGACY_NAME_PATTERNS.some((re) => re.test(layer.name))) {
    return layer.name;
  }
  // A tile links if ANY of its blob variants is what the layer renders —
  // background-strip swaps the tile's active imageBlobId, so a layer placed
  // pre-strip can point at a variant the tile no longer fronts.
  const tile = tiles.find(
    (t) =>
      t.imageBlobId === layer.imageBlobId ||
      t.origBlobId === layer.imageBlobId ||
      t.strippedBlobId === layer.imageBlobId,
  );
  // Empty `existing`: this is a per-render derivation, not a mint — dedupe
  // suffixes would be unstable across renders and list orderings.
  return tile ? layerNameForTile(tile, []) : layer.name;
}

export function layerNameForTile(tile: NameableTile, existing: string[]): string {
  let base = '';

  const prompt = tile.prompt?.trim().toLowerCase() ?? '';
  if (prompt) {
    // "a snake coiled around..." → "snake coiled around"; the article spends
    // one of our three words saying nothing.
    const words = prompt.replace(/^(a|an|the)\s+/, '').split(/\s+/).slice(0, 3);
    while (words.length > 1 && words.join(' ').length > MAX_LEN) words.pop();
    base = words.join(' ').slice(0, MAX_LEN);
    // A prompt fragment can end on punctuation ("koi fish," → "koi fish").
    base = base.replace(/[.,;:!?'"`·–—-]+$/, '').trim();
  }

  if (!base) {
    if (tile.subject && tile.subject !== 'auto') {
      base = tile.subject;
    } else if (tile.style) {
      base = tile.style.toLowerCase();
    } else {
      // Photo-converted tiles have no prompt/subject/style but did come from
      // an upload (photo mode, or a dedupe hash stamped at import time).
      base = tile.mode === 'photo' || tile.hash ? 'upload' : 'piece';
    }
  }

  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} · ${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}
