import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { namespacedLocalStorage } from '../lib/storage/namespacedStorage';
import { omitTilePlaced } from '../lib/placed';

/**
 * Persisted record of every AI-generated flash tile.
 *
 * Lives in its own store (not Flash's component state) so generated tiles
 * survive route changes, page reloads, and cross-device sync. The actual
 * PNG bytes live on the server under flashStore (HTTP /api/blob/:id);
 * here we only keep the metadata + the blob id that resolves them.
 */
export type LibraryTile = {
  id: string;
  /**
   * Blob reference. Two shapes:
   *   - "<flashId>"                 — local blob on this account (via /api/blob)
   *   - "shared:<authorHash>/<id>"  — proxied from another account's library
   *                                   via /api/shared/:authorHash/:id (saved
   *                                   from the discover feed).
   */
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  /** Short preview swatch used as a fallback before the blob URL resolves. */
  swatch: string;
  /** The prompt the user typed (without the system additions). */
  prompt?: string;
  /** Full assembled prompt actually sent to the model — useful for search. */
  fullPrompt?: string;
  /** Style chip selected when this was generated. */
  style?: string;
  /** Motif chips selected at generation time. */
  motifs?: string[];
  orientation?: 'vertical' | 'horizontal' | 'square';
  fill?: 'outline' | 'outline+greywash' | 'solid' | 'color';
  /** Composition axis selected at generation time. Old tiles may not have it. */
  composition?: 'centered' | 'wrapping' | 'banner';
  /** Tone axis selected at generation time. Old tiles may not have it. */
  tone?: 'masculine' | 'feminine' | 'neutral';
  /** Subject/type axis selected at generation time. Old tiles may not have it. */
  subject?: 'auto' | 'botanical' | 'animal' | 'portrait' | 'lettering' | 'geometric' | 'object';
  /**
   * Generation inputs needed to reproduce/tweak this flash, beyond the prompt +
   * axes above. `mode` is text→image vs photo→linework; `strength` is the
   * photo-mode img2img strength (undefined for text); `seed` is the advisory
   * seed when one was supplied. All optional — only set on AI generations, and
   * tiles persisted before this existed simply won't have them.
   */
  mode?: 'text' | 'photo';
  strength?: number;
  seed?: number;
  /** Which backend produced the image. */
  provider?: 'openai' | 'fal' | 'placeholder' | string;
  /**
   * sha-256 of the normalized image bytes. Set on uploaded tiles so a
   * re-upload of the same picture can be deduped against the library (across
   * sessions, since the library persists). Optional — AI tiles and tiles
   * persisted before this field existed simply won't have it.
   */
  hash?: string;
  /**
   * Background-removal variants. When a stripped copy of this tile's image
   * exists, BOTH blob ids are recorded here and `imageBlobId` points at
   * whichever variant is active — so toggling "remove background"/"restore
   * background" is a pointer swap, never a re-computation, and neither blob is
   * ever deleted. Absent on tiles that have never been stripped.
   */
  origBlobId?: string;
  strippedBlobId?: string;
  /**
   * Snapshot of the author's display name at generation time. Stays stable
   * even if the author later renames themselves.
   */
  authorName?: string;
  /**
   * Curation group this tile belongs to (a `Collection.id`). Optional →
   * back-compat: tiles persisted before collections existed (and any
   * uncategorized tile) simply have no collectionId.
   */
  collectionId?: string;
  /**
   * Provenance for tiles saved out of a refine conversation: the seed tile the
   * thread started from, and the thread id. Optional — only set on tiles a user
   * saved from a refine thread; everything else (direct generations, uploads)
   * has neither.
   */
  parentId?: string;
  threadId?: string;
  // NOTE: there is deliberately NO `placed` flag here anymore — placement is
  // derived per-draft from the design layers (lib/placed.ts). addTile still
  // strips a stray runtime `placed` off old persisted/imported tiles.
  /** Has the user marked it as a favourite? */
  favorited: boolean;
  /**
   * Archived tiles are hidden from every tile view (Flash grid, Library grid,
   * Discover) EXCEPT the Library's archive section, where they can be restored.
   * Archiving is purely a visibility flag — it never touches an existing studio
   * placement (the design layer keeps referencing the blob). Default falsy.
   */
  archived?: boolean;
  /**
   * Opt-in sharing: when true, this piece is published to the Discover feed for
   * every account on the server. Default falsy → private. Only ever set on the
   * user's own local tiles (never on `shared:`-prefixed saves of others' work).
   */
  shared?: boolean;
  createdAt: number;
};

/**
 * A user-named curation group. Removing a collection only clears collectionId
 * off its tiles — the tiles themselves are never deleted.
 */
export type Collection = {
  id: string;
  name: string;
  createdAt: number;
};

// Short, collision-resistant id, matching the codebase's existing convention
// (designStore uses the same Math.random base-36 slice).
const collectionUid = () => `col_${Math.random().toString(36).slice(2, 10)}`;

type LibraryState = {
  tiles: LibraryTile[];
  collections: Collection[];
  addTile: (t: LibraryTile) => void;
  toggleFavorite: (id: string) => void;
  /** Flip Discover sharing for a tile. Returns the new shared state. */
  toggleShared: (id: string) => boolean;
  /** Hide a tile from every view but the archive section. Studio placement is
   *  left untouched. */
  archiveTile: (id: string) => void;
  /** Restore an archived tile back into the normal views. */
  unarchiveTile: (id: string) => void;
  removeTile: (id: string) => void;
  /** Point a tile at a different stored blob variant (background removed /
   *  restored). Also records the variant ids so the toggle stays available. */
  retargetTileBlob: (
    id: string,
    patch: { imageBlobId: string; origBlobId?: string; strippedBlobId?: string },
  ) => void;
  /** Create a collection; returns its new id. */
  addCollection: (name: string) => string;
  renameCollection: (id: string, name: string) => void;
  /** Drop a collection. Tiles survive; their collectionId is cleared. */
  removeCollection: (id: string) => void;
  /** Move a tile into a collection, or out (null) of any collection. */
  assignToCollection: (tileId: string, collectionId: string | null) => void;
  clear: () => void;
};

export const useLibraryStore = create<LibraryState>()(
  persist(
    (set) => ({
      tiles: [],
      collections: [],
      // `placed` is a dead field (placement is derived per-draft from the
      // design layers — lib/placed.ts). Strip it on the way in so it stops
      // circulating; the type keeps the field until every reader migrates.
      addTile: (tile) => set((s) => ({ tiles: [omitTilePlaced(tile), ...s.tiles] })),
      toggleFavorite: (id) =>
        set((s) => ({
          tiles: s.tiles.map((t) =>
            t.id === id ? { ...t, favorited: !t.favorited } : t,
          ),
        })),
      toggleShared: (id) => {
        let next = false;
        set((s) => ({
          tiles: s.tiles.map((t) => {
            if (t.id !== id) return t;
            next = !t.shared;
            return { ...t, shared: next };
          }),
        }));
        return next;
      },
      archiveTile: (id) =>
        set((s) => ({
          tiles: s.tiles.map((t) => (t.id === id ? { ...t, archived: true } : t)),
        })),
      unarchiveTile: (id) =>
        set((s) => ({
          tiles: s.tiles.map((t) => (t.id === id ? { ...t, archived: false } : t)),
        })),
      removeTile: (id) =>
        set((s) => ({ tiles: s.tiles.filter((t) => t.id !== id) })),
      retargetTileBlob: (id, patch) =>
        set((s) => ({
          tiles: s.tiles.map((t) => (t.id === id ? { ...t, ...patch } : t)),
        })),
      addCollection: (name) => {
        const id = collectionUid();
        set((s) => ({
          collections: [
            ...s.collections,
            { id, name: name.trim(), createdAt: Date.now() },
          ],
        }));
        return id;
      },
      renameCollection: (id, name) =>
        set((s) => ({
          collections: s.collections.map((c) =>
            c.id === id ? { ...c, name: name.trim() } : c,
          ),
        })),
      removeCollection: (id) =>
        set((s) => ({
          collections: s.collections.filter((c) => c.id !== id),
          tiles: s.tiles.map((t) =>
            t.collectionId === id ? { ...t, collectionId: undefined } : t,
          ),
        })),
      assignToCollection: (tileId, collectionId) =>
        set((s) => ({
          tiles: s.tiles.map((t) =>
            t.id === tileId
              ? { ...t, collectionId: collectionId ?? undefined }
              : t,
          ),
        })),
      clear: () => set({ tiles: [], collections: [] }),
    }),
    {
      name: 'ink.library',
      storage: namespacedLocalStorage(),
      skipHydration: true,
    },
  ),
);
