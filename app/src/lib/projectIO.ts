// Draft import/export. v3 is DRAFT-scoped: the file carries ONE draft (name,
// arm, design, sessions) plus only the library tiles that draft's layers
// reference (with their blob bytes), so a backup is a complete, portable
// sleeve plan rather than a whole-account dump. Importing NEVER overwrites
// anything anymore — every version (v1/v2/v3) lands as a NEW draft, and the
// file's tiles merge-add into the account library (deduped by id/hash).
//
// v1 (metadata only) and v2 (whole-account with blob bytes) files still
// import; their flat {arm, layers, activeRegion} maps into the new draft and
// their full library merges in. Backward compatible, forward destructive-free.

import { useArmStore } from '../stores/armStore';
import { useDesignStore } from '../stores/designStore';
import { useSessionsStore } from '../stores/sessionsStore';
import {
  useLibraryStore,
  type Collection,
  type LibraryTile,
} from '../stores/libraryStore';
import {
  useDraftsStore,
  BLANK_DESIGN,
  MAX_DRAFTS,
  type Draft,
  type DraftDesign,
  type DraftSessions,
} from '../stores/draftsStore';
import { getFlashBlob, putFlashBlob } from '../lib/storage/flashStore';
import { coerceArm } from './arm';
import { tilePlacedInLayers } from './placed';
import { toast } from '../stores/toastStore';
import type { Layer } from './types';

type ProjectFileV1 = {
  format: 'ink-project';
  version: 1;
  exportedAt?: string;
  arm: ReturnType<typeof useArmStore.getState>['arm'];
  // Each layer carries its own `region` ('arm' | 'back' | undefined→arm), so
  // back-surface placements round-trip with the rest of the layer array.
  layers: ReturnType<typeof useDesignStore.getState>['layers'];
  // Which surface was active at export time. Optional so v1/older files (and
  // files exported before the back surface existed) import cleanly → 'arm'.
  activeRegion?: ReturnType<typeof useDesignStore.getState>['activeRegion'];
  library?: LibraryTile[];
  // Curation groups. Optional so older backups (no collections) import cleanly
  // → []. Tile membership rides along on each tile's own collectionId.
  collections?: Collection[];
};

type SerializedBlob = { type: string; dataBase64: string };

type ProjectFileV2 = Omit<ProjectFileV1, 'version'> & {
  version: 2;
  blobs: Record<string, SerializedBlob>;
};

type ProjectFileV3 = {
  format: 'ink-project';
  version: 3;
  exportedAt?: string;
  /** The exported draft — everything a sleeve plan owns. */
  draft: {
    name: string;
    arm: ReturnType<typeof useArmStore.getState>['arm'];
    design: DraftDesign;
    sessions: DraftSessions;
  };
  /** Only the library tiles the draft's layers reference. */
  tiles: LibraryTile[];
  /** Only the collections those tiles belong to. */
  collections: Collection[];
  blobs: Record<string, SerializedBlob>;
};

type AnyProjectFile = ProjectFileV1 | ProjectFileV2 | ProjectFileV3;

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  // Chunk the byte→char conversion: String.fromCharCode(...bigArray) overflows
  // the call-stack arg limit on multi-MB PNGs.
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) {
    binary += String.fromCharCode(...buf.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBlob(dataBase64: string, type: string): Blob {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: type || 'application/octet-stream' });
}

/**
 * "{base}", then "{base} #2", "#3"… — first name not already taken by an
 * existing draft. Shared by the new-draft dialog and import (both mint names
 * into the same namespace).
 */
export function uniqueDraftName(base: string, drafts: Record<string, Draft>): string {
  const names = new Set(Object.values(drafts).map((d) => d.name));
  const trimmed = base.trim() || 'untitled';
  if (!names.has(trimmed)) return trimmed;
  for (let i = 2; ; i++) {
    const candidate = `${trimmed} #${i}`;
    if (!names.has(candidate)) return candidate;
  }
}

/** Filename-safe slug of a draft name: 'Left sleeve #2' → 'left-sleeve-2'. */
function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'draft';
}

// Collect the unique, non-shared blob ids referenced by ONE draft: its layers
// plus the referenced tiles' background variants (whichever of original/
// stripped is inactive isn't referenced by a layer but must survive a backup
// round-trip for the toggle to keep working after import). Shared
// (`shared:`-prefixed) ids belong to other accounts and aren't ours to bundle.
function referencedBlobIds(layers: Layer[], tiles: LibraryTile[]): string[] {
  const ids = new Set<string>();
  const add = (id: string | undefined) => {
    if (id && !id.startsWith('shared:')) ids.add(id);
  };
  for (const l of layers) add(l.imageBlobId);
  for (const t of tiles) {
    add(t.imageBlobId);
    add(t.origBlobId);
    add(t.strippedBlobId);
  }
  return [...ids];
}

export async function exportProject(): Promise<void> {
  // The view stores ARE the active draft (draftBinding), so reading them works
  // for own and shared drafts alike; the drafts store supplies the name.
  const arm = useArmStore.getState().arm;
  const d = useDesignStore.getState();
  const design: DraftDesign = {
    layers: d.layers,
    selectedId: d.selectedId,
    activeRegion: d.activeRegion,
    tool: d.tool,
    showGrid: d.showGrid,
    snapToGrid: d.snapToGrid,
    zoom: d.zoom,
  };
  const sess = useSessionsStore.getState();
  const sessions: DraftSessions = { sessions: sess.sessions, rate: sess.rate };
  const ds = useDraftsStore.getState();
  const activeOwn = ds.activeDraftId ? ds.drafts[ds.activeDraftId] : undefined;
  const name =
    activeOwn?.name ??
    ds.sharedWithMe.find((r) => r.draftId === ds.activeDraftId)?.draftName ??
    `${arm.side} sleeve`;

  // Draft-scoped library slice: only tiles this draft's layers reference, and
  // only the collections those tiles belong to.
  const allTiles = useLibraryStore.getState().tiles;
  const tiles = allTiles.filter((t) => tilePlacedInLayers(t, design.layers));
  const tileCollectionIds = new Set(tiles.map((t) => t.collectionId).filter(Boolean));
  const collections = useLibraryStore
    .getState()
    .collections.filter((c) => tileCollectionIds.has(c.id));

  // Bundle referenced blob bytes so the export is a true backup. A 404 blob is
  // counted and skipped rather than failing the whole export.
  const ids = referencedBlobIds(design.layers, tiles);
  const blobs: Record<string, SerializedBlob> = {};
  let missing = 0;
  for (const id of ids) {
    try {
      const blob = await getFlashBlob(id);
      if (!blob) {
        missing++;
        continue;
      }
      blobs[id] = { type: blob.type, dataBase64: await blobToBase64(blob) };
    } catch {
      missing++;
    }
  }

  const file: ProjectFileV3 = {
    format: 'ink-project',
    version: 3,
    exportedAt: new Date().toISOString(),
    draft: { name, arm, design, sessions },
    tiles,
    collections,
    blobs,
  };

  const json = JSON.stringify(file);
  const sizeMb = json.length / (1024 * 1024);
  console.info(
    `[projectIO] export: ${ids.length - missing}/${ids.length} blobs bundled, ~${sizeMb.toFixed(1)}MB`,
  );
  if (missing > 0) {
    console.warn(`[projectIO] ${missing} referenced blob(s) missing — not in backup`);
  }
  if (sizeMb > 80) {
    console.warn(`[projectIO] backup is large (~${sizeMb.toFixed(0)}MB) — downloading anyway`);
  }

  const out = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(out);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ink-${slug(name)}-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);

  // Downloading a file gives no in-app signal, and a silently-incomplete backup
  // (images that 404'd) is dangerous — the user thinks they're safe. Confirm the
  // export, and warn explicitly when some images couldn't be bundled.
  if (missing > 0) {
    toast.info(`draft exported — ${missing} image${missing === 1 ? '' : 's'} couldn't be bundled`);
  } else {
    toast.success('draft exported');
  }
}

/**
 * Import a v1/v2/v3 project file AS A NEW DRAFT. Nothing existing is replaced
 * (the old wholesale-overwrite + scary confirm are gone): the file's plan
 * becomes a fresh draft and its tiles/collections merge-add into the account
 * library, deduped by tile id and content hash. Bundled blob bytes are
 * restored BEFORE state lands so images resolve immediately. History is
 * per-session and is neither exported nor restored.
 */
export async function importProject(text: string): Promise<void> {
  let data: AnyProjectFile;
  try {
    data = JSON.parse(text) as AnyProjectFile;
  } catch {
    throw new Error('Not a valid JSON file');
  }
  if (!data || data.format !== 'ink-project') {
    throw new Error('Not an ink project file');
  }

  const ds = useDraftsStore.getState();
  // Pre-check the cap so we fail with ONE clear error (createDraft would toast
  // its own copy on top of the import-failed toast otherwise).
  if (ds.draftOrder.length >= MAX_DRAFTS) {
    throw new Error('draft limit reached — delete a draft first');
  }

  // Restore bundled blobs first (v2/v3) so references resolve right after the
  // stores update. Each is best-effort — a single bad blob won't abort import.
  if ('blobs' in data && data.blobs) {
    for (const [id, sb] of Object.entries(data.blobs)) {
      try {
        await putFlashBlob(id, base64ToBlob(sb.dataBase64, sb.type));
      } catch {
        /* skip a blob that fails to restore */
      }
    }
  }

  // Normalize every version into one draft-shaped payload. coerceArm repairs
  // hand-edited/truncated files the same way hydration does (a malformed arm
  // used to white-screen every measurement reader).
  let baseName: string;
  let arm: ReturnType<typeof coerceArm>;
  let design: DraftDesign;
  let sessions: DraftSessions | null = null;
  let fileTiles: LibraryTile[];
  let fileCollections: Collection[];

  if (data.version === 3) {
    const fd = data.draft ?? ({} as ProjectFileV3['draft']);
    arm = coerceArm(fd.arm);
    const rawDesign = (fd.design ?? {}) as Partial<DraftDesign>;
    const layers = Array.isArray(rawDesign.layers) ? rawDesign.layers : [];
    design = {
      ...BLANK_DESIGN,
      ...rawDesign,
      layers,
      selectedId:
        rawDesign.selectedId && layers.some((l) => l.id === rawDesign.selectedId)
          ? rawDesign.selectedId
          : null,
      activeRegion: rawDesign.activeRegion ?? 'arm',
    };
    if (fd.sessions && Array.isArray(fd.sessions.sessions)) {
      sessions = {
        sessions: fd.sessions.sessions,
        rate: typeof fd.sessions.rate === 'number' ? fd.sessions.rate : 180,
      };
    }
    baseName = typeof fd.name === 'string' && fd.name.trim() ? fd.name.trim() : `${arm.side} sleeve`;
    fileTiles = Array.isArray(data.tiles) ? data.tiles : [];
    fileCollections = Array.isArray(data.collections) ? data.collections : [];
  } else {
    // v1/v2: flat {arm, layers, activeRegion} + whole-account library.
    arm = coerceArm(data.arm);
    design = {
      ...BLANK_DESIGN,
      layers: Array.isArray(data.layers) ? data.layers : [],
      activeRegion: data.activeRegion ?? 'arm',
    };
    baseName = `${arm.side} sleeve`;
    fileTiles = Array.isArray(data.library) ? data.library : [];
    fileCollections = Array.isArray(data.collections) ? data.collections : [];
  }

  // Merge-add collections FIRST (preserving ids — tiles reference them by id),
  // then tiles deduped by id and content hash. addTile strips any dead
  // `placed` flag an old file still carries.
  if (fileCollections.length > 0) {
    useLibraryStore.setState((s) => ({
      collections: [
        ...s.collections,
        ...fileCollections.filter((c) => !s.collections.some((x) => x.id === c.id)),
      ],
    }));
  }
  const lib = useLibraryStore.getState();
  const seenIds = new Set(lib.tiles.map((t) => t.id));
  const seenHashes = new Set(lib.tiles.map((t) => t.hash).filter(Boolean) as string[]);
  for (const t of fileTiles) {
    if (!t || typeof t.id !== 'string' || seenIds.has(t.id)) continue;
    if (t.hash && seenHashes.has(t.hash)) continue;
    seenIds.add(t.id);
    if (t.hash) seenHashes.add(t.hash);
    lib.addTile(t);
  }

  // Land the plan as a NEW draft and switch to it (draftBinding applies it to
  // the view stores on the active-id change).
  const name = uniqueDraftName(baseName, ds.drafts);
  const id = ds.createDraft({ name, side: arm.side });
  if (!id) throw new Error('draft limit reached — delete a draft first');
  useDraftsStore.getState().touchDraft(id, {
    arm,
    design,
    ...(sessions ? { sessions } : {}),
  });
  useDraftsStore.getState().setActiveDraft(id);

  toast.success(`imported as "${name}"`);
}
