// Derived placement. `tile.placed` is a dead field — it was a one-way flag
// that went stale the moment a layer was deleted, and it can't answer the
// multi-draft question ("placed WHERE?"). Placement is now computed from the
// layers themselves: a tile is placed iff some layer references it, either by
// provenance (layer.flashId) or by pointing at any of the tile's blob
// variants (active image, original, or background-stripped copy — the user
// can toggle variants after placing, so all three count).

import { useMemo } from 'react';
import { useDesignStore } from '../stores/designStore';
import { useLibraryStore, type LibraryTile } from '../stores/libraryStore';
import type { Layer } from './types';

type TileRef = Pick<LibraryTile, 'id' | 'imageBlobId' | 'origBlobId' | 'strippedBlobId'>;

/** True when any of `layers` places this tile (triple blob-variant join OR
 *  flashId provenance). Pure — pass whichever draft's layers you mean. */
export function tilePlacedInLayers(tile: TileRef, layers: Layer[]): boolean {
  for (const l of layers) {
    if (l.flashId && l.flashId === tile.id) return true;
    if (!l.imageBlobId) continue;
    if (
      l.imageBlobId === tile.imageBlobId ||
      (tile.origBlobId && l.imageBlobId === tile.origBlobId) ||
      (tile.strippedBlobId && l.imageBlobId === tile.strippedBlobId)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Ids of every library tile placed on the ACTIVE draft (the design view store
 * mirrors it), memoized on the layers + tiles references so tile grids don't
 * recompute per row.
 */
export function usePlacedTileIds(): Set<string> {
  const layers = useDesignStore((s) => s.layers);
  const tiles = useLibraryStore((s) => s.tiles);
  return useMemo(() => {
    const ids = new Set<string>();
    for (const t of tiles) {
      if (tilePlacedInLayers(t, layers)) ids.add(t.id);
    }
    return ids;
  }, [layers, tiles]);
}

/** Drop a (possibly present) `placed` key from a tile — used on every write
 *  path (addTile, snapshot, adopt) so the dead flag stops circulating. */
export function omitTilePlaced<T extends object>(tile: T): T {
  if (!('placed' in tile)) return tile;
  const rest = { ...tile } as T & { placed?: unknown };
  delete rest.placed;
  return rest as T;
}
