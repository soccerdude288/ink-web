import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Heart,
  Globe,
  ArrowUpRight,
  Sparkles,
  FolderPlus,
  ChevronDown,
  Pencil,
  Maximize2,
  X,
  Archive,
  Upload,
  Plus,
  Camera,
  Loader2,
  AlertCircle,
  MessagesSquare,
} from 'lucide-react';
import { navigate } from '../../lib/router';
import { toast } from '../../stores/toastStore';
import { confirm } from '../../stores/confirmStore';
import {
  useLibraryStore,
  type Collection,
  type LibraryTile,
} from '../../stores/libraryStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useDraftsStore } from '../../stores/draftsStore';
import { usePlacedTileIds, tilePlacedInLayers } from '../../lib/placed';
import { useIsMobile } from '../../hooks/useViewport';
import { useHealth } from '../../lib/ai';
import { useImageFromBlobId } from '../../hooks/useImageFromBlobId';
import { BrokenImage } from '../../components/BrokenImage';
import { humanize } from '../../lib/errorMap';
import { PAPER_BG } from '../../components/ImageLightbox';
import { PieceSheet, placeTileOnArm, tileSource } from '../../components/PieceSheet';
import { BottomSheet } from '../../components/BottomSheet';
import { CreatePanel, PALETTE, type CreateRequest } from './CreatePanel';
import { useGenJobsStore } from '../../stores/genJobsStore';
import { tryStripBackground } from '../../lib/ai/stripBackground';
import { putFlashBlob } from '../../lib/storage/flashStore';
import { normalizeImage, UPLOAD_MAX_EDGE } from '../../lib/normalizeImage';
import { SIZE_PRESETS } from '../../lib/ai/flashOptions';
import type { FlashOrientation } from '../../lib/ai/types';

// Pieces = the merged Flash + Library screen: one grid of everything you've
// made/uploaded/saved, one create panel (chat or quick form), and one detail
// sheet (PieceSheet) holding every per-piece action. Cards keep exactly one
// inline action — place.

type SourceFilter = 'all' | 'generated' | 'upload' | 'saved';
type PlacedFilter = 'all' | 'placed' | 'unplaced';

// Local state for the direct-upload path only. AI generation no longer lives
// here — it runs as a global background job (stores/genJobsStore.ts) so it
// survives route changes; this screen just renders that job's skeletons.
type UploadState =
  | { kind: 'idle' }
  | { kind: 'loading'; count: number }
  | { kind: 'error'; message: string };

function uploadUid(): string {
  const g = globalThis as unknown as { crypto?: { randomUUID?: () => string } };
  const rand = g.crypto?.randomUUID
    ? g.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : Math.random().toString(36).slice(2, 18);
  return `upload_${Date.now().toString(36)}_${rand}`;
}

export function Pieces({
  createRequested,
  createChat,
}: {
  createRequested?: boolean;
  /** '#/pieces?create&chat=sleeve' — open the chat lane in sleeve mode. */
  createChat?: 'sleeve';
}) {
  const isMobile = useIsMobile();
  const { health } = useHealth();

  const tiles = useLibraryStore((s) => s.tiles);
  const collections = useLibraryStore((s) => s.collections);
  const addTile = useLibraryStore((s) => s.addTile);
  const unarchiveTile = useLibraryStore((s) => s.unarchiveTile);
  const archiveTile = useLibraryStore((s) => s.archiveTile);
  const addCollection = useLibraryStore((s) => s.addCollection);
  const renameCollection = useLibraryStore((s) => s.renameCollection);
  const removeCollection = useLibraryStore((s) => s.removeCollection);
  const displayName = useSettingsStore((s) => s.displayName);

  // Placement is DERIVED per draft (tile.placed is dead): the active draft's
  // placed set drives counts/filters/chips; other drafts' layers are only
  // consulted for the muted "in {draft}" provenance chip below.
  const placedIds = usePlacedTileIds();
  const drafts = useDraftsStore((s) => s.drafts);
  const activeDraftId = useDraftsStore((s) => s.activeDraftId);

  // ---- filters (carried over from Library) ----
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [source, setSource] = useState<SourceFilter>('all');
  const [placedFilter, setPlacedFilter] = useState<PlacedFilter>('all');
  const [styleFilter, setStyleFilter] = useState<string | null>(null);
  // Archive section: when on, the grid shows ONLY archived tiles (with a
  // restore action); when off, archived tiles are hidden from every list.
  const [showArchived, setShowArchived] = useState(false);
  const [activeCollection, setActiveCollection] = useState<string | null>(null);
  const [newCollectionName, setNewCollectionName] = useState('');
  // Inline-rename state: the collection id currently being edited (or null),
  // and the in-flight draft name. Enter commits, Escape cancels.
  const [editingCollection, setEditingCollection] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');

  // ---- create panel / sheet / generation ----
  const [createOpen, setCreateOpen] = useState(false);
  const [createReq, setCreateReq] = useState<CreateRequest | null>(null);
  const [collectionsOpen, setCollectionsOpen] = useState(false);
  const [sheetTileId, setSheetTileId] = useState<string | null>(null);
  const [uploadState, setUploadState] = useState<UploadState>({ kind: 'idle' });

  // The flash generation job (if any) — skeletons, banner, and errors for AI
  // runs come from the store so they survive the pieces↔studio bounce.
  const flashJob = useGenJobsStore((s) => s.jobs.find((j) => j.kind === 'flash'));
  const flashRunning = flashJob?.status === 'running';

  const openCreate = (req?: Omit<CreateRequest, 'seq'>) => {
    setCreateOpen(true);
    if (req) setCreateReq((cur) => ({ ...req, seq: (cur?.seq ?? 0) + 1 }));
  };

  // Consume the route's ?create flag: open the panel once, then clean the URL
  // so a reload/back doesn't re-open it. replaceState fires no hashchange, so
  // we dispatch one manually — otherwise the router keeps create:true and a
  // LATER openCreatePanel() (header "new piece", studio FAB) transitions the
  // prop true→true, which never re-fires this effect (panel stays closed).
  useEffect(() => {
    if (createRequested) {
      setCreateOpen(true);
      // '&chat=sleeve' (the studio plan tab's "plan my sleeve" CTA) lands the
      // panel on the chat lane in sleeve mode via the same CreateRequest
      // channel the entry cards use.
      if (createChat === 'sleeve') {
        setCreateReq((cur) => ({ lane: 'chat', chatMode: 'sleeve', seq: (cur?.seq ?? 0) + 1 }));
      }
      history.replaceState(null, '', '#/pieces');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  }, [createRequested, createChat]);

  // Whether any filter is narrowing the grid — drives the "clear filters"
  // affordance shown when the result set is empty.
  const anyFilterActive =
    onlyFavorites ||
    source !== 'all' ||
    placedFilter !== 'all' ||
    styleFilter !== null ||
    activeCollection !== null ||
    showArchived;
  const clearFilters = () => {
    setOnlyFavorites(false);
    setSource('all');
    setPlacedFilter('all');
    setStyleFilter(null);
    setActiveCollection(null);
    setShowArchived(false);
  };

  // Active counts exclude archived tiles; the archive has its own count.
  const visibleCount = useMemo(() => tiles.filter((t) => !t.archived).length, [tiles]);
  const archivedCount = useMemo(() => tiles.filter((t) => t.archived).length, [tiles]);
  const placedCount = useMemo(
    () => tiles.filter((t) => placedIds.has(t.id) && !t.archived).length,
    [tiles, placedIds],
  );
  const favoriteCount = useMemo(
    () => tiles.filter((t) => t.favorited && !t.archived).length,
    [tiles],
  );

  // Distinct styles present across the library → dynamic style chips.
  const styles = useMemo(() => {
    const set = new Set<string>();
    for (const t of tiles) if (t.style) set.add(t.style);
    return [...set].sort();
  }, [tiles]);

  // If the active style/collection disappears (e.g. its last tile removed, or
  // the collection deleted), drop the now-dangling filter.
  useEffect(() => {
    if (styleFilter && !styles.includes(styleFilter)) setStyleFilter(null);
  }, [styles, styleFilter]);
  useEffect(() => {
    if (
      activeCollection &&
      !useLibraryStore.getState().collections.some((c) => c.id === activeCollection)
    ) {
      setActiveCollection(null);
    }
  }, [collections, activeCollection]);

  const filtered = useMemo(() => {
    return tiles.filter((t) => {
      // Archive section shows ONLY archived tiles; everywhere else hides them.
      if (showArchived ? !t.archived : t.archived) return false;
      if (onlyFavorites && !t.favorited) return false;
      if (source !== 'all' && tileSource(t) !== source) return false;
      if (placedFilter === 'placed' && !placedIds.has(t.id)) return false;
      if (placedFilter === 'unplaced' && placedIds.has(t.id)) return false;
      if (styleFilter && t.style !== styleFilter) return false;
      if (activeCollection && t.collectionId !== activeCollection) return false;
      return true;
    });
  }, [tiles, showArchived, onlyFavorites, source, placedFilter, styleFilter, activeCollection, placedIds]);

  // Tiles NOT on the active draft but placed on some other draft → the muted
  // "in {draft name}" provenance chip (first matching draft wins).
  const otherDraftNames = useMemo(() => {
    const map = new Map<string, string>();
    const others = Object.values(drafts).filter((d) => d.id !== activeDraftId);
    if (others.length === 0) return map;
    for (const t of tiles) {
      if (placedIds.has(t.id)) continue;
      for (const d of others) {
        if (tilePlacedInLayers(t, d.design.layers)) {
          map.set(t.id, d.name);
          break;
        }
      }
    }
    return map;
  }, [tiles, drafts, activeDraftId, placedIds]);

  const allFiltersOff =
    !onlyFavorites && source === 'all' && placedFilter === 'all' && !styleFilter && !showArchived;

  const handleCreateCollection = () => {
    const name = newCollectionName.trim();
    if (!name) return;
    addCollection(name);
    setNewCollectionName('');
    // The new collection appears in the list; selecting it is an explicit
    // click. (We deliberately don't auto-select on create: a store update and a
    // selection setState in the same tick race under React batching with the
    // orphan-cleanup effect above, which would spuriously clear the selection.)
  };

  const startRename = (c: Collection) => {
    setEditingCollection(c.id);
    setEditingName(c.name);
  };
  const commitRename = () => {
    if (!editingCollection) return;
    const name = editingName.trim();
    // Empty name is a no-op cancel — never blank out a collection's label.
    if (name) renameCollection(editingCollection, name);
    setEditingCollection(null);
    setEditingName('');
  };
  const cancelRename = () => {
    setEditingCollection(null);
    setEditingName('');
  };
  const handleDeleteCollection = async (c: Collection) => {
    const ok = await confirm({
      title: `Delete "${c.name}"?`,
      message: 'The collection is removed. Its pieces stay in your library.',
      confirmLabel: 'delete',
    });
    if (ok) removeCollection(c.id);
  };

  const handleRestore = (id: string) => {
    unarchiveTile(id);
    toast.undo('restored to library', () => archiveTile(id));
  };

  // User-provided custom images. Sit in the same grid as AI tiles, tagged
  // `provider: 'upload'`. Real-world width borrows the standard size preset;
  // height is derived from the image's own aspect ratio so the tile keeps the
  // shape the user gave us. They can resize after placing in studio.
  const handleUploadCustom = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith('image/'));
    if (images.length === 0) return;
    setUploadState({ kind: 'loading', count: images.length });
    let firstError: string | null = null;
    let added = 0;
    let skipped = 0;
    // Tiles whose paper background was auto-stripped this batch, so the toast
    // below can offer a one-tap restore of the originals.
    const stripped: string[] = [];
    // Track hashes already in the library plus any added this batch, so a
    // double-pick of the same file (or a re-upload of a stored one) no-ops.
    const seen = new Set(tiles.map((t) => t.hash).filter(Boolean) as string[]);
    for (let i = 0; i < images.length; i++) {
      const file = images[i];
      try {
        // Normalize first: bakes EXIF orientation into the pixels (so dims are
        // correct and the image isn't rotated), downscales to keep blobs small,
        // and returns a content hash for dedup.
        const norm = await normalizeImage(file, { maxEdge: UPLOAD_MAX_EDGE });
        if (seen.has(norm.hash)) {
          skipped++;
          continue;
        }
        seen.add(norm.hash);
        const { width: pxW, height: pxH } = norm;
        const baseW = SIZE_PRESETS[0].widthCm;
        const widthCm = baseW;
        const heightCm = +(baseW * (pxH / pxW)).toFixed(2);
        const orientation: FlashOrientation =
          Math.abs(pxW - pxH) / Math.max(pxW, pxH) < 0.05
            ? 'square'
            : pxW > pxH
              ? 'horizontal'
              : 'vertical';
        const id = uploadUid();
        // Flash scans usually arrive on paper. Key the background out when the
        // image border is one flat colour (a scan/backdrop — not a photo whose
        // edges are scenery). The original always stays stored under the tile
        // id; the stripped variant gets its own id and the tile points at it,
        // so "restore background" later is a pointer swap, not a re-upload.
        let strippedOfBg: Blob | null = null;
        try {
          strippedOfBg = await tryStripBackground(norm.blob, { requireFlatBorder: true });
        } catch {
          // Strip failures should never lose an upload — fall through as-is.
        }
        await putFlashBlob(id, norm.blob);
        const strippedId = strippedOfBg ? `${id}-nobg` : undefined;
        if (strippedOfBg && strippedId) await putFlashBlob(strippedId, strippedOfBg);
        addTile({
          id,
          imageBlobId: strippedId ?? id,
          origBlobId: strippedId ? id : undefined,
          strippedBlobId: strippedId,
          widthCm,
          heightCm,
          swatch: PALETTE[(tiles.length + i) % PALETTE.length],
          prompt: file.name,
          orientation,
          provider: 'upload',
          hash: norm.hash,
          authorName: displayName.trim() || undefined,
          favorited: false,
          createdAt: Date.now(),
        });
        if (strippedId) stripped.push(id);
        added++;
      } catch (err) {
        firstError ??= err instanceof Error ? err.message : String(err);
      }
    }
    if (firstError && added === 0) {
      setUploadState({ kind: 'error', message: firstError });
    } else if (firstError) {
      setUploadState({ kind: 'error', message: `partial upload: ${firstError}` });
    } else if (added === 0 && skipped > 0) {
      setUploadState({ kind: 'error', message: 'already in library' });
    } else {
      setUploadState({ kind: 'idle' });
    }
    if (stripped.length > 0) {
      const { retargetTileBlob } = useLibraryStore.getState();
      toast.action(
        'success',
        stripped.length === 1
          ? 'removed the paper background'
          : `removed the paper background from ${stripped.length} uploads`,
        'restore',
        () => {
          for (const id of stripped) {
            retargetTileBlob(id, { imageBlobId: id });
          }
        },
      );
    }
  };

  const sheetTile = sheetTileId ? tiles.find((t) => t.id === sheetTileId) : undefined;
  const activeCollectionName = activeCollection
    ? collections.find((c) => c.id === activeCollection)?.name
    : undefined;

  const headerCount = showArchived ? archivedCount : visibleCount;
  // Skeletons only make sense in the default view — a fresh batch always lands
  // unarchived + uncollected, which every non-archive filter can still show.
  // Flash skeletons come from the background job (they persist across route
  // changes); upload skeletons from the screen-local upload pass.
  const flashSkeletons =
    flashRunning && flashJob ? Math.max(0, flashJob.total - flashJob.done) : 0;
  const uploadSkeletons = uploadState.kind === 'loading' ? uploadState.count : 0;
  const skeletonCount = showArchived ? 0 : flashSkeletons + uploadSkeletons;

  const uploadInput = (extraClass: string, label: ReactNode, testid?: string) => (
    <label className={extraClass} title="upload your own images" data-testid={testid}>
      {label}
      <input
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          // Snapshot before clearing value — FileList is live.
          const snapshot = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = '';
          if (snapshot.length > 0) void handleUploadCustom(snapshot);
        }}
      />
    </label>
  );

  const banners = (
    <>
      {flashRunning && flashJob && (
        <div className="mb-3 inline-flex items-center gap-2 self-start rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-1.5 text-[11px] text-[var(--text-1)]">
          <Loader2 size={12} strokeWidth={1.6} className="animate-spin text-[var(--accent)]" />
          {flashJob.label}
        </div>
      )}
      {flashJob?.status === 'error' && flashJob.error && (
        <div className="mb-3 inline-flex items-start gap-2 self-start rounded-md border border-[var(--warning)]/40 bg-[var(--bg-2)] px-3 py-1.5 text-[11px] text-[var(--warning)]">
          <AlertCircle size={12} strokeWidth={1.6} className="mt-0.5 shrink-0" />
          <span className="max-w-[60ch] break-words line-clamp-3">{humanize(flashJob.error)}</span>
        </div>
      )}
      {uploadState.kind === 'error' && (
        <div className="mb-3 inline-flex items-start gap-2 self-start rounded-md border border-[var(--warning)]/40 bg-[var(--bg-2)] px-3 py-1.5 text-[11px] text-[var(--warning)]">
          <AlertCircle size={12} strokeWidth={1.6} className="mt-0.5 shrink-0" />
          <span className="max-w-[60ch] break-words line-clamp-3">{humanize(uploadState.message)}</span>
        </div>
      )}
    </>
  );

  // Empty account (no tiles at all): three ways in + a discover pointer.
  const emptyState = (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-10 text-center"
      data-testid="flash-empty"
    >
      <p className="text-sm text-[var(--text-2)]">no pieces yet.</p>
      <div className={'flex gap-3 ' + (isMobile ? 'w-full max-w-[360px] flex-col' : 'flex-row')}>
        {/* Copy and destination agree per card: this one promises flash
            variants, so it opens the quick FORM. The conversation gets its own
            honestly-labeled card below (when the server can run it). */}
        {health?.chat && (
          <button
            className="flex flex-col items-start gap-1 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-4 text-left transition-colors hover:border-[var(--border-strong)]"
            onClick={() => openCreate({ lane: 'chat' })}
          >
            <MessagesSquare size={16} strokeWidth={1.5} className="text-[var(--accent)]" />
            <span className="text-[13px] text-[var(--text-0)]">design in a conversation</span>
            <span className="text-[11px] text-[var(--text-3)]">
              not sure yet? talk it through with the assistant
            </span>
          </button>
        )}
        <button
          className="flex flex-col items-start gap-1 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-4 text-left transition-colors hover:border-[var(--border-strong)]"
          onClick={() => openCreate({ lane: 'form', mode: 'text' })}
        >
          <Sparkles size={16} strokeWidth={1.5} className="text-[var(--accent)]" />
          <span className="text-[13px] text-[var(--text-0)]">generate with AI</span>
          <span className="text-[11px] text-[var(--text-3)]">
            describe it — get flash variants
          </span>
        </button>
        <button
          className="flex flex-col items-start gap-1 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-4 text-left transition-colors hover:border-[var(--border-strong)]"
          onClick={() => openCreate({ lane: 'form', mode: 'photo' })}
        >
          <Camera size={16} strokeWidth={1.5} className="text-[var(--accent)]" />
          <span className="text-[13px] text-[var(--text-0)]">photo → linework</span>
          <span className="text-[11px] text-[var(--text-3)]">
            turn a real photo into a tattoo
          </span>
        </button>
        {uploadInput(
          'flex cursor-pointer flex-col items-start gap-1 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-4 text-left transition-colors hover:border-[var(--border-strong)]',
          <>
            <Upload size={16} strokeWidth={1.5} className="text-[var(--accent)]" />
            <span className="text-[13px] text-[var(--text-0)]">upload an image</span>
            <span className="text-[11px] text-[var(--text-3)]">
              a scan, a sketch, an existing design
            </span>
          </>,
          'upload-empty',
        )}
      </div>
      <button
        className="text-[11px] text-[var(--text-3)] underline-offset-2 hover:text-[var(--text-1)] hover:underline"
        onClick={() => navigate('discover')}
      >
        or save something from discover
      </button>
    </div>
  );

  const gridContent =
    tiles.length === 0 && skeletonCount === 0 ? (
      emptyState
    ) : filtered.length === 0 && skeletonCount === 0 ? (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-3 text-xs text-[var(--text-3)]"
        data-testid="libraryGrid"
      >
        <span>
          {showArchived && archivedCount === 0
            ? 'nothing archived yet'
            : 'no pieces match these filters'}
        </span>
        {anyFilterActive && (
          <button className="btn" onClick={clearFilters}>
            clear filters
          </button>
        )}
      </div>
    ) : (
      <div
        className={
          'grid grid-cols-2 gap-3 ' + (isMobile ? '' : 'sm:grid-cols-3 xl:grid-cols-4')
        }
        data-testid="libraryGrid"
      >
        {Array.from({ length: skeletonCount }).map((_, i) => (
          <SkeletonCard key={`sk-${i}`} />
        ))}
        {filtered.map((tile) => (
          <PieceCard
            key={tile.id}
            tile={tile}
            placed={placedIds.has(tile.id)}
            otherDraftName={otherDraftNames.get(tile.id)}
            collections={collections}
            archiveView={showArchived}
            onOpen={() => setSheetTileId(tile.id)}
            onRestore={() => handleRestore(tile.id)}
          />
        ))}
      </div>
    );

  const filterChips = (
    <>
      {activeCollection && activeCollectionName && (
        <button
          className="chip chip-action chip-accent shrink-0"
          onClick={() => setActiveCollection(null)}
          aria-label={`clear collection filter ${activeCollectionName}`}
        >
          ◆ <span className="max-w-[90px] truncate">{activeCollectionName}</span> ×
        </button>
      )}
      <FilterChip
        label="all"
        active={allFiltersOff}
        onClick={() => {
          setOnlyFavorites(false);
          setSource('all');
          setPlacedFilter('all');
          setStyleFilter(null);
          setShowArchived(false);
        }}
      />
      <FilterChip
        label="favorites"
        active={onlyFavorites}
        testid="filterFavorites"
        onClick={() => setOnlyFavorites((v) => !v)}
      />
      <FilterChip
        label="uploads"
        active={source === 'upload'}
        onClick={() => setSource((v) => (v === 'upload' ? 'all' : 'upload'))}
      />
      <FilterChip
        label="generated"
        active={source === 'generated'}
        onClick={() => setSource((v) => (v === 'generated' ? 'all' : 'generated'))}
      />
      <FilterChip
        label="saved"
        active={source === 'saved'}
        onClick={() => setSource((v) => (v === 'saved' ? 'all' : 'saved'))}
      />
      <FilterChip
        label="placed"
        active={placedFilter === 'placed'}
        onClick={() => setPlacedFilter((v) => (v === 'placed' ? 'all' : 'placed'))}
      />
      <FilterChip
        label="unplaced"
        active={placedFilter === 'unplaced'}
        onClick={() => setPlacedFilter((v) => (v === 'unplaced' ? 'all' : 'unplaced'))}
      />
      {styles.length > 0 && (
        <span className="mx-1 shrink-0 self-center text-[var(--border-strong)]">|</span>
      )}
      {styles.map((s) => (
        <FilterChip
          key={s}
          label={s.toLowerCase()}
          active={styleFilter === s}
          onClick={() => setStyleFilter((v) => (v === s ? null : s))}
        />
      ))}
    </>
  );

  const archivedChip = (archivedCount > 0 || showArchived) && (
    <button
      data-testid="filterArchived"
      onClick={() => setShowArchived((v) => !v)}
      className={
        'chip chip-action shrink-0 ' +
        (showArchived ? 'chip-accent' : 'hover:border-[var(--border-strong)]')
      }
      title="archived pieces (hidden from every other view)"
    >
      <Archive size={11} strokeWidth={1.6} />
      archived
      <span className="numeric text-[10px] opacity-70">{archivedCount}</span>
    </button>
  );

  const headerLabel = (
    <span className="text-sm text-[var(--text-1)]">
      {showArchived ? 'archive · ' : 'pieces · '}
      <span className="numeric text-[var(--text-0)]">{headerCount}</span>
    </span>
  );

  // Rendered once per breakpoint branch — CreatePanel must appear exactly one
  // time in the DOM (it carries unique testids even while hidden).
  const createPanel = (
    <CreatePanel
      open={createOpen}
      onClose={() => setCreateOpen(false)}
      request={createReq}
    />
  );
  const pieceSheet = sheetTile && (
    <PieceSheet
      tile={sheetTile}
      context={showArchived ? 'archive' : 'pieces'}
      onClose={() => setSheetTileId(null)}
    />
  );

  if (isMobile) {
    return (
      <div className="relative flex h-full flex-col bg-[var(--bg-1)]">
        {/* Sticky header */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-4">
          {headerLabel}
          <div className="flex min-w-0 items-center gap-1.5">
            {/* Always-reachable upload path (the empty-state upload card
                disappears with the first piece; this chip is the mobile way
                to add a scan/sketch to a non-empty library). */}
            {uploadInput(
              'chip shrink-0 cursor-pointer hover:border-[var(--border-strong)]',
              <>
                <Upload size={11} strokeWidth={1.6} />
                upload
              </>,
              'upload-chip',
            )}
            {archivedChip}
            <button
              className="chip chip-action hover:border-[var(--border-strong)]"
              onClick={() => setCollectionsOpen(true)}
              aria-haspopup="dialog"
              aria-expanded={collectionsOpen}
            >
              <span className="max-w-[96px] truncate">
                {activeCollectionName ?? 'collections'}
              </span>
              <ChevronDown size={11} strokeWidth={1.6} />
            </button>
          </div>
        </div>

        {/* Sticky filter line */}
        <div className="chip-row shrink-0 border-b border-[var(--border)] px-4 py-2">
          {filterChips}
        </div>

        {/* THE scroller */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-4 pb-24 pt-3">
          {banners}
          {gridContent}
        </div>

        {/* Floating create pill */}
        {!createOpen && (
          <button
            className="absolute bottom-3 left-1/2 z-20 -translate-x-1/2 btn btn-primary shadow-soft"
            onClick={() => openCreate()}
          >
            <Plus size={14} strokeWidth={1.6} />
            new piece
          </button>
        )}

        {/* Collections bottom sheet — the shared primitive (was a backdrop-less
            z-30 sheet that sat UNDER the bottom nav). */}
        <BottomSheet
          open={collectionsOpen}
          onClose={() => setCollectionsOpen(false)}
          label="collections"
          title="collections"
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-2" data-testid="libraryCollections">
              <button
                onClick={() => {
                  setActiveCollection(null);
                  setCollectionsOpen(false);
                }}
                className={
                  'flex h-11 w-full items-center justify-between rounded-md px-3 text-left text-[13px] ' +
                  (activeCollection === null
                    ? 'text-[var(--accent)]'
                    : 'text-[var(--text-1)] hover:bg-[var(--bg-3)]')
                }
              >
                <span>all pieces</span>
                <span className="numeric text-[11px] text-[var(--text-3)]">{visibleCount}</span>
              </button>
              {collections.map((c) => {
                const count = tiles.filter(
                  (t) => t.collectionId === c.id && !t.archived,
                ).length;
                const active = activeCollection === c.id;
                const editing = editingCollection === c.id;
                return (
                  <div key={c.id} className="flex h-11 items-center gap-1">
                    {editing ? (
                      // Inline rename: Enter commits, Escape cancels, blur commits.
                      <input
                        type="text"
                        autoFocus
                        className="input flex-1"
                        aria-label={`rename collection ${c.name}`}
                        value={editingName}
                        onChange={(e) => setEditingName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitRename();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            cancelRename();
                          }
                        }}
                        onBlur={commitRename}
                        data-testid="renameCollectionInput"
                      />
                    ) : (
                      <button
                        data-testid="libraryCollection"
                        onClick={() => {
                          setActiveCollection(c.id);
                          setCollectionsOpen(false);
                        }}
                        className={
                          'flex h-full min-w-0 flex-1 items-center justify-between rounded-md px-3 text-left text-[13px] ' +
                          (active
                            ? 'text-[var(--accent)]'
                            : 'text-[var(--text-1)] hover:bg-[var(--bg-3)]')
                        }
                      >
                        <span className="truncate">{c.name}</span>
                        <span className="numeric text-[11px] text-[var(--text-3)]">{count}</span>
                      </button>
                    )}
                    {!editing && (
                      <button
                        aria-label={`rename collection ${c.name}`}
                        title="rename collection"
                        onClick={() => startRename(c)}
                        className="flex h-11 w-11 items-center justify-center rounded-md text-[var(--text-3)] hover:text-[var(--text-0)]"
                      >
                        <Pencil size={13} strokeWidth={1.6} />
                      </button>
                    )}
                    <button
                      aria-label={`delete collection ${c.name}`}
                      title="delete collection (keeps tiles)"
                      onClick={() => void handleDeleteCollection(c)}
                      className="flex h-11 w-11 items-center justify-center rounded-md text-[var(--text-3)] hover:text-[var(--warning)]"
                    >
                      <X size={14} strokeWidth={1.6} />
                    </button>
                  </div>
                );
              })}
            </div>
          <form
            className="flex shrink-0 items-center gap-2 border-t border-[var(--border)] p-3"
            onSubmit={(e) => {
              e.preventDefault();
              handleCreateCollection();
            }}
          >
            <input
              type="text"
              className="input flex-1"
              placeholder="new collection name"
              value={newCollectionName}
              onChange={(e) => setNewCollectionName(e.target.value)}
              data-testid="newCollectionInput"
            />
            <button
              type="submit"
              className="btn h-10 justify-center"
              disabled={!newCollectionName.trim()}
              data-testid="newCollectionSubmit"
            >
              <FolderPlus size={13} strokeWidth={1.6} />
              add
            </button>
          </form>
        </BottomSheet>

        {createPanel}
        {pieceSheet}
      </div>
    );
  }

  // ---- desktop ----
  return (
    <div
      className={
        'grid h-full bg-[var(--bg-1)] ' +
        (createOpen ? 'grid-cols-[400px_minmax(0,1fr)]' : 'grid-cols-[minmax(0,1fr)]')
      }
    >
      {createPanel}

      <div className="grid h-full min-h-0 grid-cols-[220px_1fr]">
        {/* Collections sidebar — unchanged from the old Library */}
        <aside className="flex min-h-0 flex-col gap-3 overflow-y-auto border-r border-[var(--border)] p-4">
          <div className="eyebrow">collections</div>
          <div className="flex flex-col gap-1" data-testid="libraryCollections">
            <button
              onClick={() => setActiveCollection(null)}
              className={
                'flex items-center justify-between rounded-md border px-3 py-1.5 text-left text-xs transition-colors ' +
                (activeCollection === null
                  ? 'border-[var(--accent)] bg-[var(--bg-2)] text-[var(--text-0)]'
                  : 'border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)] hover:border-[var(--border-strong)]')
              }
            >
              <span>all pieces</span>
              <span className="numeric text-[10px] text-[var(--text-3)]">{visibleCount}</span>
            </button>
            {collections.map((c) => {
              // Match the grid, which hides archived tiles — the count shouldn't
              // include archived pieces the user can't see in the collection.
              const count = tiles.filter((t) => t.collectionId === c.id && !t.archived).length;
              const active = activeCollection === c.id;
              const editing = editingCollection === c.id;
              return (
                <div key={c.id} className="flex items-center gap-1">
                  {editing ? (
                    // Inline rename: Enter commits, Escape cancels, blur commits.
                    <input
                      type="text"
                      autoFocus
                      className="input flex-1 text-xs"
                      aria-label={`rename collection ${c.name}`}
                      value={editingName}
                      onChange={(e) => setEditingName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          cancelRename();
                        }
                      }}
                      onBlur={commitRename}
                      data-testid="renameCollectionInput"
                    />
                  ) : (
                    <button
                      data-testid="libraryCollection"
                      onClick={() => setActiveCollection(c.id)}
                      onDoubleClick={() => startRename(c)}
                      className={
                        'flex flex-1 items-center justify-between rounded-md border px-3 py-1.5 text-left text-xs transition-colors ' +
                        (active
                          ? 'border-[var(--accent)] bg-[var(--bg-2)] text-[var(--text-0)]'
                          : 'border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)] hover:border-[var(--border-strong)]')
                      }
                    >
                      <span className="truncate">{c.name}</span>
                      <span className="numeric text-[10px] text-[var(--text-3)]">{count}</span>
                    </button>
                  )}
                  {!editing && (
                    <button
                      aria-label={`rename collection ${c.name}`}
                      title="rename collection"
                      onClick={() => startRename(c)}
                      className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:text-[var(--text-0)]"
                    >
                      <Pencil size={12} strokeWidth={1.6} />
                    </button>
                  )}
                  <button
                    aria-label={`delete collection ${c.name}`}
                    title="delete collection (keeps tiles)"
                    onClick={() => void handleDeleteCollection(c)}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:text-[var(--warning)]"
                  >
                    <X size={13} strokeWidth={1.6} />
                  </button>
                </div>
              );
            })}
          </div>

          <form
            className="flex flex-col gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              handleCreateCollection();
            }}
          >
            <input
              type="text"
              className="input text-xs"
              placeholder="e.g. back centerpiece, sleeve botanicals, moth options"
              value={newCollectionName}
              onChange={(e) => setNewCollectionName(e.target.value)}
              data-testid="newCollectionInput"
            />
            <button
              type="submit"
              className="btn justify-center text-xs"
              disabled={!newCollectionName.trim()}
              data-testid="newCollectionSubmit"
            >
              <FolderPlus size={13} strokeWidth={1.6} />
              new collection
            </button>
          </form>

          <div className="mt-auto border-t border-[var(--border)] pt-3">
            <ul className="space-y-1 text-xs text-[var(--text-1)]">
              <li className="flex items-center justify-between">
                placed <span className="numeric text-[var(--text-2)]">{placedCount}</span>
              </li>
              <li className="flex items-center justify-between">
                favorites <span className="numeric text-[var(--text-2)]">{favoriteCount}</span>
              </li>
              <li className="flex items-center justify-between">
                archived <span className="numeric text-[var(--text-2)]">{archivedCount}</span>
              </li>
            </ul>
          </div>
        </aside>

        {/* Main: header + filters + grid */}
        <section className="flex min-w-0 flex-1 flex-col overflow-y-auto p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {headerLabel}
            <span className="numeric text-[10px] text-[var(--text-3)]">
              placed {placedCount} · favorites {favoriteCount}
            </span>
            <div className="ml-auto flex items-center gap-2">
              {uploadInput(
                'chip cursor-pointer hover:border-[var(--border-strong)]',
                <>
                  <Upload size={11} strokeWidth={1.6} />
                  upload
                </>,
                'upload-chip',
              )}
              <button className="chip hover:border-[var(--border-strong)]" onClick={() => navigate('studio')}>
                ← studio
              </button>
              <button className="btn btn-primary h-8" onClick={() => openCreate()}>
                <Plus size={13} strokeWidth={1.6} />
                new piece
              </button>
            </div>
          </div>

          <div className="mb-3 flex flex-wrap gap-1.5" data-testid="libraryFilters">
            {filterChips}
            {(archivedCount > 0 || showArchived) && (
              <span className="mx-1 self-center text-[var(--border-strong)]">|</span>
            )}
            {archivedChip}
          </div>

          {banners}
          {gridContent}
        </section>
      </div>

      {pieceSheet}
    </div>
  );
}

function FilterChip({
  label,
  active,
  onClick,
  testid,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  testid?: string;
}) {
  return (
    <button
      data-testid={testid}
      onClick={onClick}
      className={
        'chip chip-action shrink-0 ' +
        (active ? 'chip-accent' : 'hover:border-[var(--border-strong)]')
      }
    >
      {label}
    </button>
  );
}

/**
 * The one card, both breakpoints. Exactly one inline action (place / restore);
 * everything else lives in the PieceSheet, opened by tapping the art.
 */
function PieceCard({
  tile,
  placed,
  otherDraftName,
  collections,
  archiveView,
  onOpen,
  onRestore,
}: {
  tile: LibraryTile;
  /** Placed on the ACTIVE draft (derived — see lib/placed.ts). */
  placed: boolean;
  /** Name of another draft this tile is placed on (when not on the active). */
  otherDraftName?: string;
  collections: Collection[];
  archiveView: boolean;
  onOpen: () => void;
  onRestore: () => void;
}) {
  // Same blob → image resolution the studio canvas uses.
  const { img, status, retry } = useImageFromBlobId(tile.imageBlobId);
  const collectionName = collections.find((c) => c.id === tile.collectionId)?.name;
  const source = tileSource(tile);

  return (
    <article
      data-testid="libraryCard"
      className="group relative flex min-w-0 flex-col gap-2 overflow-hidden rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-3 transition-colors hover:border-[var(--border-strong)]"
    >
      <div
        className="relative flex aspect-[3/4] items-center justify-center overflow-hidden rounded-md"
        style={{ background: PAPER_BG }}
      >
        {img ? (
          <img
            src={img.src}
            alt={tile.prompt || 'flash piece'}
            className="h-full w-full object-contain"
            draggable={false}
          />
        ) : status === 'error' ? (
          <BrokenImage onRetry={retry} />
        ) : (
          <div className="h-10 w-10 rounded-full" style={{ background: tile.swatch }} />
        )}
        {placed && (
          <span className="absolute left-2 top-2 chip chip-accent text-[10px]">placed</span>
        )}
        {!placed && otherDraftName && (
          // Muted provenance chip: on ANOTHER draft, not this one — so the
          // "place" pill below still works for the active draft.
          <span className="absolute left-2 top-2 chip max-w-[70%] truncate text-[10px] text-[var(--text-2)]">
            in {otherDraftName}
          </span>
        )}
        {collectionName && (
          <span className="absolute bottom-2 left-2 max-w-[70%] truncate rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
            {collectionName}
          </span>
        )}
        {/* Display-only status pill — the toggles themselves live in the sheet. */}
        {(tile.favorited || tile.shared) && (
          <span className="pointer-events-none absolute right-2 top-2 flex items-center gap-1 rounded-full bg-black/40 px-1.5 py-1">
            {tile.favorited && (
              <Heart
                size={14}
                strokeWidth={1.6}
                fill="currentColor"
                className="text-[var(--accent)]"
              />
            )}
            {tile.shared && (
              <Globe size={14} strokeWidth={1.6} className="text-[var(--text-1)]" />
            )}
          </span>
        )}
        {/* The whole art area opens the detail sheet. */}
        <button
          className="absolute inset-0 cursor-zoom-in"
          onClick={onOpen}
          aria-label="view larger"
          title="view larger"
          data-testid="zoom-flash"
        />
        <span className="touch-show pointer-events-none absolute bottom-2 right-2 rounded bg-black/50 p-1 text-[var(--text-1)] opacity-0 transition-opacity group-hover:opacity-100">
          <Maximize2 size={12} strokeWidth={1.6} />
        </span>
      </div>

      <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-2)]">
        <span className="numeric">
          {tile.widthCm.toFixed(1)} × {tile.heightCm.toFixed(1)}
        </span>
        <span
          className="text-[10px] uppercase tracking-wideish text-[var(--text-3)]"
          title={
            source === 'saved'
              ? `saved from discover — by ${tile.authorName || 'anonymous'}`
              : undefined
          }
        >
          {source}
        </span>
      </div>

      {/* The ONE inline action */}
      <div className="flex h-11 items-center justify-end">
        {archiveView ? (
          <button
            className="flex h-10 min-w-[72px] items-center justify-center gap-1 rounded-full bg-[var(--accent)] px-4 text-[12px] font-medium text-white transition-[filter] hover:brightness-105"
            onClick={onRestore}
            aria-label="restore from archive"
            title="restore to library"
          >
            restore
          </button>
        ) : placed ? (
          <button
            className="flex h-10 min-w-[72px] items-center justify-center gap-1 rounded-full border border-[var(--border-strong)] px-4 text-[12px] text-[var(--text-1)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
            onClick={onOpen}
            title="already on your arm — open details"
          >
            in studio ✓
          </button>
        ) : (
          <button
            className="flex h-10 min-w-[72px] items-center justify-center gap-1 rounded-full bg-[var(--accent)] px-4 text-[12px] font-medium text-white transition-[filter] hover:brightness-105"
            onClick={() => placeTileOnArm(tile)}
            title="place on your arm"
          >
            place
            <ArrowUpRight size={12} strokeWidth={1.7} className="hidden min-[420px]:inline" />
          </button>
        )}
      </div>
    </article>
  );
}

function SkeletonCard() {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-3">
      <div
        className="relative flex aspect-[3/4] items-center justify-center overflow-hidden rounded-md"
        style={{ background: PAPER_BG }}
      >
        <Loader2 size={20} strokeWidth={1.5} className="animate-spin text-neutral-400" />
      </div>
      <div className="flex items-center justify-between text-[11px] text-[var(--text-3)]">
        <span className="numeric">— × —</span>
        <span>generating…</span>
      </div>
    </div>
  );
}

export default Pieces;
