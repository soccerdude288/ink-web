// Shared "remove background / restore background" toggle for library tiles.
// Used by the Flash grid's ⋯ menu and the Library card actions so both
// surfaces behave identically.
//
// Mechanics: the first removal chromakeys the stored image and saves the
// result under `<tileId>-nobg`, keeping the original blob untouched. From then
// on both variants stay stored and toggling is just repointing the tile's
// imageBlobId (plus any placed studio layers) — instant and lossless in both
// directions.

import { useLibraryStore, type LibraryTile } from '../stores/libraryStore';
import { useDesignStore } from '../stores/designStore';
import { loadImageBlob, putFlashBlob } from './storage/flashStore';
import { tryStripBackground } from './ai/stripBackground';
import { toast } from '../stores/toastStore';

/** True when the tile currently shows its background-stripped variant. */
export function isBgRemoved(tile: LibraryTile): boolean {
  return !!tile.strippedBlobId && tile.imageBlobId === tile.strippedBlobId;
}

// First-time removal is async (fetch + chromakey + store); guard against a
// double-tap starting it twice for the same tile.
const inFlight = new Set<string>();

export async function toggleTileBackground(tile: LibraryTile): Promise<void> {
  if (inFlight.has(tile.id)) return;
  const { retargetTileBlob } = useLibraryStore.getState();
  const { retargetLayerBlobs } = useDesignStore.getState();
  const from = tile.imageBlobId;

  if (isBgRemoved(tile)) {
    const to = tile.origBlobId ?? tile.id;
    retargetTileBlob(tile.id, { imageBlobId: to });
    retargetLayerBlobs(from, to);
    toast.success('original background restored');
    return;
  }

  if (tile.strippedBlobId) {
    retargetTileBlob(tile.id, { imageBlobId: tile.strippedBlobId });
    retargetLayerBlobs(from, tile.strippedBlobId);
    toast.success('background removed');
    return;
  }

  // First removal for this tile. No flat-border requirement here — the user
  // asked explicitly, so key whatever solid background the perimeter shows;
  // tryStripBackground still declines when the border is already transparent.
  inFlight.add(tile.id);
  try {
    const src = await loadImageBlob(from);
    if (!src) {
      toast.error('image unavailable — try again');
      return;
    }
    const stripped = await tryStripBackground(src);
    if (!stripped) {
      toast.info('no solid background to remove');
      return;
    }
    const strippedId = `${tile.id}-nobg`;
    await putFlashBlob(strippedId, stripped);
    retargetTileBlob(tile.id, {
      imageBlobId: strippedId,
      origBlobId: from,
      strippedBlobId: strippedId,
    });
    retargetLayerBlobs(from, strippedId);
    toast.action('success', 'background removed', 'undo', () => {
      useLibraryStore.getState().retargetTileBlob(tile.id, { imageBlobId: from });
      useDesignStore.getState().retargetLayerBlobs(strippedId, from);
    });
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  } finally {
    inFlight.delete(tile.id);
  }
}
