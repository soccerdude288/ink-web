import { useEffect, useMemo, useState } from 'react';
import { ArrowDownToLine, Loader2, Maximize2, Search, Users } from 'lucide-react';
import { useAccountStore } from '../../stores/accountStore';
import { useLibraryStore, type LibraryTile } from '../../stores/libraryStore';
import { useImageFromBlobId } from '../../hooks/useImageFromBlobId';
import { BrokenImage } from '../../components/BrokenImage';
import { ImageLightbox } from '../../components/ImageLightbox';
import { toast } from '../../stores/toastStore';

type DiscoverTile = LibraryTile & {
  authorHash: string;
  /** Claimed @handle of the author, when they have one.
   *  Preferred over the free-text authorName in bylines. */
  authorHandle?: string;
};

/**
 * Pieces their owners have opted into sharing (the share
 * toggle on a piece sets `shared` → the server's /api/discover only returns
 * shared tiles). Nothing is published without an explicit opt-in.
 *
 * Layout: prompt search + one scrollable row of style/motif chips + tile grid.
 * (The chips replaced dropdown facets — those dismissed on mouseleave only,
 * which stranded touch users with a stuck-open menu.) Tapping "save" on a card
 * copies it into the user's own pieces as a `shared:`-prefixed blob reference
 * (no duplication, just a pointer back to the original account's blob via
 * /api/shared/:authorHash/:id). Your own shared pieces show an "unshare"
 * control instead.
 */
export function Discover() {
  const ns = useAccountStore((s) => s.currentNs);
  const localTiles = useLibraryStore((s) => s.tiles);
  const addTile = useLibraryStore((s) => s.addTile);
  const toggleShared = useLibraryStore((s) => s.toggleShared);

  const [tiles, setTiles] = useState<DiscoverTile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped by the Retry button to re-run the loader (a failed load used to be a
  // terminal blank screen with no way back short of navigating away).
  const [reloadKey, setReloadKey] = useState(0);
  const [search, setSearch] = useState('');
  const [styleFilter, setStyleFilter] = useState<string | null>(null);
  const [motifFilter, setMotifFilter] = useState<string | null>(null);

  useEffect(() => {
    if (!ns) return;
    let cancelled = false;
    setError(null);
    setTiles(null); // show the loader again on retry
    void (async () => {
      try {
        const r = await fetch('/api/discover');
        if (!r.ok) throw new Error(`${r.status}`);
        const json = (await r.json()) as { tiles: DiscoverTile[] };
        if (!cancelled) setTiles(json.tiles);
      } catch (err) {
        // Keep the raw cause in the console for debugging, but never show a bare
        // HTTP status to the user — the error block renders friendly copy.
        if (!cancelled) {
          console.error('[discover] load failed:', err);
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ns, reloadKey]);

  // Aggregate facets from the data so filters auto-discover new chips.
  const { styles, motifs } = useMemo(() => {
    const ss = new Set<string>();
    const ms = new Set<string>();
    for (const t of tiles ?? []) {
      if (t.style) ss.add(t.style);
      for (const m of t.motifs ?? []) ms.add(m);
    }
    return { styles: [...ss].sort(), motifs: [...ms].sort() };
  }, [tiles]);

  // Already-saved set so the UI shows "saved" instead of a re-save button.
  const savedShareRefs = useMemo(() => {
    const out = new Set<string>();
    for (const t of localTiles) {
      if (t.imageBlobId.startsWith('shared:')) out.add(t.imageBlobId);
    }
    return out;
  }, [localTiles]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (tiles ?? []).filter((t) => {
      if (styleFilter && t.style !== styleFilter) return false;
      if (motifFilter && !(t.motifs ?? []).includes(motifFilter)) return false;
      if (q) {
        const hay = `${t.prompt ?? ''} ${t.fullPrompt ?? ''} ${(t.motifs ?? []).join(' ')} ${t.style ?? ''} ${t.authorName ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tiles, search, styleFilter, motifFilter]);

  const isMine = (h: string) => h === ns;
  const filtersActive = Boolean(styleFilter || motifFilter || search);

  // Unshare one of your own pieces from the feed. Flip the local tile's shared
  // flag (syncs to the server) and drop it from the in-view list immediately so
  // it disappears without a refetch.
  const handleUnshare = (t: DiscoverTile) => {
    toggleShared(t.id);
    setTiles((prev) =>
      (prev ?? []).filter((x) => !(x.authorHash === t.authorHash && x.id === t.id)),
    );
    toast.info('removed from discover');
  };

  const handleSave = (t: DiscoverTile) => {
    const sharedRef = `shared:${t.authorHash}/${t.imageBlobId}`;
    if (savedShareRefs.has(sharedRef)) {
      toast.info('already in your pieces');
      return;
    }
    addTile({
      // Give it a fresh local id so it's distinct in the user's library.
      id: `saved_${t.authorHash.slice(0, 8)}_${t.id}`,
      imageBlobId: sharedRef,
      widthCm: t.widthCm,
      heightCm: t.heightCm,
      swatch: t.swatch ?? '#e7563a',
      prompt: t.prompt,
      fullPrompt: t.fullPrompt,
      style: t.style,
      motifs: t.motifs,
      orientation: t.orientation as LibraryTile['orientation'],
      fill: t.fill as LibraryTile['fill'],
      provider: t.provider,
      authorName: t.authorName,
      favorited: false,
      createdAt: Date.now(),
    });
    toast.success('saved to pieces');
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-1)]">
      {/* sticky header: title + count, subtitle, search, chip filters */}
      <div className="hairline shrink-0 px-4 py-3">
        <div className="flex items-center gap-2">
          <Users size={14} strokeWidth={1.6} className="text-[var(--text-2)]" />
          <h1 className="text-base font-medium tracking-tightish">discover</h1>
          <span className="numeric ml-auto text-[11px] text-[var(--text-2)]">
            {tiles ? `${filtered.length} of ${tiles.length}` : 'loading…'}
          </span>
        </div>
        <p className="mb-2 text-[11px] text-[var(--text-3)]">
          art shared by others — saving copies it into your pieces
        </p>

        <div className="relative mb-2">
          <Search
            size={13}
            strokeWidth={1.6}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
          />
          {/* .input (not a bare Tailwind class stack) so the shell-ia coarse-pointer
              rule can bump it to 16px and stop iOS Safari's focus zoom. */}
          <input
            className="input pl-7"
            placeholder="search prompt, motif, style, author…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {(styles.length > 0 || motifs.length > 0 || filtersActive) && (
          <div className="chip-row">
            {styles.map((s) => (
              <button
                key={`style-${s}`}
                className={'chip-action ' + (styleFilter === s ? 'chip-accent' : '')}
                aria-pressed={styleFilter === s}
                onClick={() => setStyleFilter((v) => (v === s ? null : s))}
              >
                {s}
              </button>
            ))}
            {styles.length > 0 && motifs.length > 0 && (
              <span aria-hidden="true" className="shrink-0 text-[var(--text-3)]">
                |
              </span>
            )}
            {motifs.map((m) => (
              <button
                key={`motif-${m}`}
                className={'chip-action ' + (motifFilter === m ? 'chip-accent' : '')}
                aria-pressed={motifFilter === m}
                onClick={() => setMotifFilter((v) => (v === m ? null : m))}
              >
                {m}
              </button>
            ))}
            {filtersActive && (
              <button
                className="chip-action"
                onClick={() => {
                  setStyleFilter(null);
                  setMotifFilter(null);
                  setSearch('');
                }}
              >
                clear filters
              </button>
            )}
          </div>
        )}
      </div>

      {/* tiles */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden p-4">
        {error && (
          <div className="mb-3 inline-flex items-center gap-3 rounded-md border border-[var(--warning)]/40 bg-[var(--bg-2)] px-3 py-1.5 text-[11px] text-[var(--warning)]">
            <span>couldn’t load discover — check your connection and try again</span>
            <button
              className="rounded border border-[var(--warning)]/50 px-2 py-0.5 text-[var(--warning)] hover:bg-[var(--warning)]/10"
              onClick={() => setReloadKey((k) => k + 1)}
            >
              retry
            </button>
          </div>
        )}
        {!tiles && !error && (
          <div className="flex items-center justify-center py-12 text-xs text-[var(--text-3)]">
            <Loader2 size={16} strokeWidth={1.6} className="animate-spin" />
          </div>
        )}
        {tiles && filtered.length === 0 && (
          <div className="py-12 text-center text-xs text-[var(--text-3)]">
            {tiles.length === 0
              ? 'no pieces shared yet — open a piece and tap share.'
              : 'no matches for the current filters'}
          </div>
        )}
        {tiles && filtered.length > 0 && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {filtered.map((t) => (
              <DiscoverCard
                key={`${t.authorHash}/${t.id}`}
                tile={t}
                onSave={() => handleSave(t)}
                onUnshare={() => handleUnshare(t)}
                saved={savedShareRefs.has(`shared:${t.authorHash}/${t.imageBlobId}`)}
                mine={isMine(t.authorHash)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function DiscoverCard({
  tile,
  onSave,
  onUnshare,
  saved,
  mine,
}: {
  tile: DiscoverTile;
  onSave: () => void;
  onUnshare: () => void;
  saved: boolean;
  mine: boolean;
}) {
  const sharedRef = `shared:${tile.authorHash}/${tile.imageBlobId}`;
  const { img, status, retry } = useImageFromBlobId(sharedRef);
  const [zoomed, setZoomed] = useState(false);
  // A claimed @handle is the stable public identity; the free-text display
  // name is the fallback for authors who haven't claimed one.
  const authorLabel = tile.authorHandle
    ? `@${tile.authorHandle}`
    : tile.authorName?.trim() || 'anonymous';
  return (
    <div className="group relative flex flex-col gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-3">
      <div
        className="relative flex aspect-[3/4] items-center justify-center overflow-hidden rounded-md"
        style={{
          background: `radial-gradient(circle at 50% 30%, ${tile.swatch ?? '#e7563a'}1a 0%, #0d0e10 70%)`,
        }}
      >
        {img ? (
          <img
            src={img.src}
            alt={tile.prompt ?? 'shared piece'}
            className="h-full w-full object-contain"
            draggable={false}
          />
        ) : status === 'error' ? (
          <BrokenImage onRetry={retry} />
        ) : (
          <Loader2
            size={18}
            strokeWidth={1.5}
            className="animate-spin text-[var(--text-3)]"
          />
        )}
        {/* Tap the art to open a full-screen, backdrop-switchable preview (same
            pattern as the flash/library grids). */}
        {img && (
          <button
            className="absolute inset-0 cursor-zoom-in"
            onClick={() => setZoomed(true)}
            aria-label="view larger"
            title="view larger"
            data-testid="zoom-discover"
          />
        )}
        {img && (
          <span className="touch-show pointer-events-none absolute bottom-2 right-2 rounded bg-black/50 p-1 text-[var(--text-1)] opacity-0 transition-opacity group-hover:opacity-100">
            <Maximize2 size={12} strokeWidth={1.6} />
          </span>
        )}
        {mine && (
          <span className="pointer-events-none absolute left-2 top-2 chip h-5 px-1.5 text-[9px]">
            yours
          </span>
        )}
      </div>
      {zoomed && img && (
        <ImageLightbox
          src={img.src}
          caption={`${tile.prompt ?? 'shared piece'} — by ${authorLabel}`}
          onClose={() => setZoomed(false)}
        />
      )}
      <div className="flex flex-col gap-1">
        {/* byline first — attribution is the point of a shared feed */}
        <div className="truncate text-[11px] text-[var(--text-1)]">by {authorLabel}</div>
        <div className="truncate text-[10px] text-[var(--text-3)]" title={tile.prompt ?? ''}>
          {tile.prompt ?? '—'}
        </div>
        <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-3)]">
          <span className="min-w-0 truncate" title={tile.style ?? ''}>
            {tile.style ?? 'unknown style'} ·{' '}
            <span className="numeric">
              {Number.isFinite(tile.widthCm) ? tile.widthCm.toFixed(0) : '—'}×
              {Number.isFinite(tile.heightCm) ? tile.heightCm.toFixed(0) : '—'} cm
            </span>
          </span>
          {mine ? (
            <button
              className="chip-action shrink-0"
              onClick={onUnshare}
              title="stop sharing this piece to discover"
            >
              unshare
            </button>
          ) : (
            <button
              className={'chip-action shrink-0 ' + (saved ? '' : 'chip-accent')}
              onClick={onSave}
              disabled={saved}
              title={saved ? 'already in your pieces' : 'save a copy to your pieces'}
            >
              {saved ? (
                'saved'
              ) : (
                <>
                  <ArrowDownToLine size={11} strokeWidth={1.6} />
                  save
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
