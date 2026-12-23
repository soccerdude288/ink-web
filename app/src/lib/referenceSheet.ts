// Printable artist reference sheet — the app's real-world deliverable.
//
// This produces a clean, self-contained, PAGED HTML document (inline <style>,
// no app CSS vars / Tailwind — those don't exist in the preview iframe) that
// the user previews in ReferenceSheetModal and prints → "Save as PDF" for
// their tattoo artist. Fixed pages: cover (measurements), captured 3D views,
// one page per placed piece, and an optional shortlist mood-board.
//
// Design split:
//   - buildReferenceSheetHtml(...)  PURE. Takes already-resolved data + a map
//                                   of blobId → data URL and returns the HTML
//                                   string. No window/print/network side
//                                   effects → unit-testable in a browser ctx.
//   - gatherReferenceSheet(...)     Reads the stores, resolves referenced
//                                   blobs to self-contained data URLs,
//                                   captures the 3D views (captureViews), and
//                                   returns { html } for the preview modal.
//   - printHtmlViaIframe(...)       Hidden-iframe print fallback, kept for
//                                   callers that want to print an HTML string
//                                   without the preview modal.

import { useAccountStore } from '../stores/accountStore';
import { useArmStore } from '../stores/armStore';
import { useDesignStore } from '../stores/designStore';
import { useDraftsStore } from '../stores/draftsStore';
import { useLibraryStore, type Collection, type LibraryTile } from '../stores/libraryStore';
import { useSessionsStore } from '../stores/sessionsStore';
import { isDefaultArm } from './arm';
import { tilePlacedInLayers } from './placed';
import { captureSheetViews, fetchBlobForRef, type CapturedView } from './captureViews';
import { landmarks, totalLengthCm } from './unwrap';
import type { Arm, Layer } from './types';
import { layerRegion } from './types';
import { fromCm, fmt } from './units';

// --- blob → self-contained data URL ----------------------------------------

async function blobToDataUrl(blob: Blob): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Resolve a single blob id to a data URL so the printed page is self-contained
 * (no live object URLs / server fetches at print time). Blob-ref shapes are
 * handled by fetchBlobForRef (captureViews). Returns null on any miss so a
 * single bad image never fails the whole sheet — the card falls back to a
 * swatch placeholder.
 */
async function resolveBlobToDataUrl(blobId: string): Promise<string | null> {
  try {
    const blob = await fetchBlobForRef(blobId);
    if (!blob) return null;
    return await blobToDataUrl(blob);
  } catch {
    return null;
  }
}

/**
 * Collect the unique image blob ids referenced by design layers + library
 * tiles, then resolve each to a data URL. Best-effort: misses are simply
 * omitted from the map (callers treat a missing id as "no image").
 */
async function resolveImages(layers: Layer[], tiles: LibraryTile[]): Promise<Record<string, string>> {
  const ids = new Set<string>();
  for (const l of layers) if (l.imageBlobId) ids.add(l.imageBlobId);
  for (const t of tiles) if (t.imageBlobId) ids.add(t.imageBlobId);

  const images: Record<string, string> = {};
  for (const id of ids) {
    const url = await resolveBlobToDataUrl(id);
    if (url) images[id] = url;
  }
  return images;
}

// --- plain-language position descriptions -----------------------------------

/**
 * Map an arm layer's angleDeg (degrees around the cylinder) to an approximate
 * "X% around" phrase plus the facing side. angleDeg 0 = inner/front, ±90 =
 * sides, ±180 = outer seam (see Layer.angleDeg docs — this was previously
 * documented, and described here, with outer/inner swapped; see
 * src/lib/arm.ts's INNER_ARM_DEG/OUTER_ARM_DEG for the empirical evidence).
 * We describe it as a percentage of the way around from the front so a
 * non-technical artist can picture it, and name the rough face.
 */
function describeArmAngle(angleDeg: number): string {
  // Normalize to (-180, 180].
  let a = angleDeg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  const pct = Math.round((Math.abs(a) / 360) * 100); // 0..50
  const face =
    Math.abs(a) <= 30
      ? 'front/inner face'
      : Math.abs(a) >= 150
        ? 'outer seam'
        : a < 0
          ? 'outer-rotated side'
          : 'inner-rotated side';
  return `~${pct}% around (${face})`;
}

/** Which named segment of the arm a y-distance (cm from shoulder) falls in. */
function describeArmSegment(arm: Arm, yCm: number): string {
  const rows = landmarks(arm);
  // Find the nearest landmark by yCm for a friendly anchor name.
  let nearest = rows[0];
  let best = Infinity;
  for (const r of rows) {
    const d = Math.abs(r.yCm - yCm);
    if (d < best) {
      best = d;
      nearest = r;
    }
  }
  return `near the ${nearest.key}`;
}

/**
 * A short, approximate, plain-language placement for a layer, branching on its
 * effective region. Anchored on the layer's CENTER (y + height/2) — the top
 * edge used to drive both the segment lookup and the "cm down" figure, which
 * misplaced tall pieces by half their height. Examples:
 *   arm:  "arm — near the forearm, ~19% around (front/outer face) · centered
 *          ~48 cm below shoulder (spans 42–54 cm)"
 *   back: "upper back — left of spine (~30% out) · centered ~21 cm down from
 *          C7 (spans 12–30 cm)"
 */
export function describeLayerPosition(arm: Arm, layer: Layer): string {
  const region = layerRegion(layer);
  const yCenter = layer.y + layer.heightCm / 2;
  const span = `spans ${fmt(layer.y, 0)}–${fmt(layer.y + layer.heightCm, 0)} cm`;
  if (region === 'back') {
    const xNorm = layer.angleDeg; // reused as xNorm [-100, 100] for back
    const side =
      Math.abs(xNorm) < 8 ? 'on the spine' : xNorm < 0 ? 'left of spine' : 'right of spine';
    const out = Math.round(Math.abs(xNorm)); // percent out from centerline
    const sideDesc = Math.abs(xNorm) < 8 ? side : `${side} (~${out}% out)`;
    return `upper back — ${sideDesc} · centered ~${fmt(yCenter, 0)} cm down from C7 (${span})`;
  }
  // arm (or missing region → arm)
  const seg = describeArmSegment(arm, yCenter);
  const angle = describeArmAngle(layer.angleDeg);
  return `arm — ${seg}, ${angle} · centered ~${fmt(yCenter, 0)} cm below shoulder (${span})`;
}

// --- HTML escaping ----------------------------------------------------------

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// --- pure HTML builder ------------------------------------------------------

/** One captured 3D still for the views page (label doubles as the caption). */
export type SheetView = CapturedView;

/** The slice of a session plan the sheet needs (structural — no store dep). */
export type SheetSession = { phase: string; hours: number; layerIds: string[] };

export type ReferenceSheetInput = {
  arm: Arm;
  layers: Layer[];
  tiles: LibraryTile[];
  collections: Collection[];
  /** blobId → data URL, as resolved by resolveImages (or supplied by a test). */
  images: Record<string, string>;
  /** Cover H1; defaults to "{side} sleeve". */
  projectName?: string;
  /** "prepared … · for {preparedFor}" on the cover, when known. */
  preparedFor?: string;
  /**
   * Captured 3D stills. undefined = not attempted (legacy pure-builder calls);
   * null = attempted and unavailable → the cover notes it; [] treated as null.
   */
  views?: SheetView[] | null;
  /** Session plan, for the cover stat + per-piece "session" rows. */
  sessions?: SheetSession[];
};

const CIRC_KEYS: { key: keyof Arm['circumference']; label: string }[] = [
  { key: 'shoulder', label: 'shoulder (deltoid)' },
  { key: 'bicep', label: 'bicep' },
  { key: 'elbow', label: 'elbow' },
  { key: 'forearm', label: 'forearm' },
  { key: 'wrist', label: 'wrist' },
];

function unitSuffix(units: Arm['units']): string {
  return units === 'cm' ? 'cm' : 'in';
}

/** Format a cm value into the user's units with a trailing unit label. */
function dim(cm: number, units: Arm['units'], dp = 1): string {
  return `${fmt(fromCm(cm, units), dp)} ${unitSuffix(units)}`;
}

/** "14.0×12.0 cm · 5.5×4.7 in" — both unit systems, always. */
function sizeBoth(widthCm: number, heightCm: number): string {
  return (
    `${fmt(widthCm, 1)}×${fmt(heightCm, 1)} cm · ` +
    `${fmt(fromCm(widthCm, 'in'), 1)}×${fmt(fromCm(heightCm, 'in'), 1)} in`
  );
}

/** The library tile a layer came from, joined across background variants. */
function tileForLayer(layer: Layer, tiles: LibraryTile[]): LibraryTile | undefined {
  const id = layer.imageBlobId;
  if (!id) return undefined;
  return tiles.find(
    (t) => t.imageBlobId === id || t.origBlobId === id || t.strippedBlobId === id,
  );
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + '…';
}

/**
 * Build the complete, self-contained reference sheet HTML. PURE — no window,
 * print, or network access; all images arrive pre-resolved in `images`. This
 * is what the e2e unit-tests against.
 */
export function buildReferenceSheetHtml(input: ReferenceSheetInput): string {
  const { arm, layers, tiles, collections, images, projectName, preparedFor, sessions, views } =
    input;
  const units = arm.units;
  const dateStr = new Date().toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  // Only PLACED (visible) layers belong on the brief; hidden layers are
  // working state. Order: arm pieces shoulder→wrist by CENTER, then back
  // pieces top→bottom.
  const visible = layers.filter((l) => !l.hidden);
  const armPieces = visible
    .filter((l) => layerRegion(l) === 'arm')
    .sort((a, b) => a.y + a.heightCm / 2 - (b.y + b.heightCm / 2));
  const backPieces = visible
    .filter((l) => layerRegion(l) === 'back')
    .sort((a, b) => a.y - b.y);
  const pieces = [...armPieces, ...backPieces];

  // ==========================================================================
  // Page 1 — cover
  // ==========================================================================

  const circRows = CIRC_KEYS.map(
    (r) =>
      `<tr><td>${esc(r.label)}</td><td class="num">${esc(dim(arm.circumference[r.key], units))}</td></tr>`,
  ).join('');
  const total = totalLengthCm(arm);
  const lengthRows = [
    `<tr><td>shoulder → elbow</td><td class="num">${esc(dim(arm.length.shoulderToElbow, units))}</td></tr>`,
    `<tr><td>elbow → wrist</td><td class="num">${esc(dim(arm.length.elbowToWrist, units))}</td></tr>`,
    `<tr><td><strong>total length</strong></td><td class="num"><strong>${esc(dim(total, units))}</strong></td></tr>`,
  ].join('');

  const defaultNote = isDefaultArm(arm)
    ? `<p class="warn">These measurements still match the default mannequin — confirm them against a tape measure before relying on the sizes below.</p>`
    : '';

  const plannedSessions = (sessions ?? []).filter((s) => s.layerIds.length > 0);
  const totalHours = plannedSessions.reduce((n, s) => n + s.hours, 0);
  const stats: { big: string; small: string }[] = [
    { big: String(pieces.length), small: pieces.length === 1 ? 'piece placed' : 'pieces placed' },
  ];
  if (backPieces.length > 0) {
    stats.push({
      big: `${armPieces.length} · ${backPieces.length}`,
      small: 'on arm · on back',
    });
  }
  if (plannedSessions.length > 0) {
    stats.push({
      big: `${fmt(totalHours, 0)} h`,
      small: `across ${plannedSessions.length} ${plannedSessions.length === 1 ? 'sitting' : 'sittings'}`,
    });
  }
  const statBoxes = `<div class="stats">${stats
    .map(
      (s) =>
        `<div class="stat"><div class="stat-n num">${esc(s.big)}</div><div class="stat-l">${esc(s.small)}</div></div>`,
    )
    .join('')}</div>`;

  const emptyNote =
    pieces.length === 0
      ? `<p class="muted">no pieces placed yet — this sheet documents the arm measurements only.</p>`
      : '';
  const noViewsNote =
    input.views === null
      ? `<p class="muted">3d views unavailable on this device</p>`
      : '';

  const subParts = [
    `${esc(arm.side)} arm`,
    `prepared ${esc(dateStr)}${preparedFor ? ` · for ${esc(preparedFor)}` : ''}`,
    `measurements in ${units === 'cm' ? 'centimeters' : 'inches'}`,
  ];

  const coverPage = `<section class="page cover">
    <div class="eyebrow">ink. — tattoo reference</div>
    <h1>${esc(projectName || `${arm.side} sleeve`)}</h1>
    <p class="sub">${subParts.join(' · ')}</p>
    ${statBoxes}
    ${emptyNote}
    ${noViewsNote}
    <h2>arm measurements</h2>
    <div class="meas-grid">
      <div>
        <h3>circumference</h3>
        <table>${circRows}</table>
      </div>
      <div>
        <h3>length</h3>
        <table>${lengthRows}</table>
      </div>
    </div>
    ${defaultNote}
    <footer>
      Sizes are planning estimates from the digital mock-up; circumferences may be tape-measured or estimated.
      Confirm final dimensions and placement on the skin before tattooing.
      <div class="credit">planned with ink.</div>
    </footer>
  </section>`;

  // ==========================================================================
  // Page 2 — placement · 3d views (only when captures exist)
  // ==========================================================================

  let viewsPage = '';
  if (views && views.length > 0) {
    const backPanel = views.find((v) => v.label === 'back panel');
    const gridViews = views.filter((v) => v.label !== 'back panel');
    // Content budget ≤245mm/page: shrink the 2×2 cells when the full-width
    // back panel shares the page.
    const cellH = backPanel ? '70mm' : '100mm';
    const cells = gridViews
      .map(
        (v) =>
          `<figure class="view"><img src="${v.dataUrl}" alt="${esc(v.label)}" style="height:${cellH}" /><figcaption>${esc(v.label)}</figcaption></figure>`,
      )
      .join('');
    const backCell = backPanel
      ? `<figure class="view view-wide"><img src="${backPanel.dataUrl}" alt="back panel" style="height:60mm" /><figcaption>back panel</figcaption></figure>`
      : '';
    viewsPage = `<section class="page">
      <h2>placement · 3d views</h2>
      <div class="views-grid">${cells}</div>
      ${backCell}
      <p class="footnote">arm shown with a 30° elbow bend · pieces at planned size and position</p>
    </section>`;
  }

  // ==========================================================================
  // Pages 3..N — one placed piece per page (2/page compact when >12)
  // ==========================================================================

  const compact = pieces.length > 12;
  const artMaxH = compact ? '110mm' : '150mm';

  const renderPiece = (l: Layer, i: number): string => {
    const tile = tileForLayer(l, tiles);
    const title = tile?.prompt ? truncate(tile.prompt, 60) : l.name;
    const src = l.imageBlobId ? images[l.imageBlobId] : undefined;
    const art = src
      ? `<div class="art"><img src="${src}" alt="${esc(title)}" style="max-height:${artMaxH}" /></div>`
      : `<div class="art"><div class="art-fallback" style="background:${esc(l.swatch)}"></div></div>`;

    const rows: [string, string][] = [
      ['size', sizeBoth(l.widthCm, l.heightCm)],
      ['region', layerRegion(l)],
      ['placement', describeLayerPosition(arm, l)],
      ['fill', l.fillMode],
    ];
    if (tile?.style) rows.push(['style', tile.style]);
    if (l.rotation !== 0) rows.push(['rotation', `${fmt(l.rotation, 0)}°`]);
    const repeats = Math.max(1, Math.floor(l.repeats ?? 1));
    if (repeats > 1) rows.push(['wraps', `×${repeats}`]);
    const session = (sessions ?? []).find((s) => s.layerIds.includes(l.id));
    if (session) rows.push(['session', `${session.phase} · ${session.hours}h`]);

    const table = `<table class="spec">${rows
      .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`)
      .join('')}</table>`;

    return `<div class="piece${compact ? ' piece-compact' : ''}">
      <div class="eyebrow">piece ${i + 1} of ${pieces.length}</div>
      <h2>${esc(title)}</h2>
      ${compact ? `<div class="piece-row">${art}${table}</div>` : `${art}${table}`}
    </div>`;
  };

  const pieceBlocks = pieces.map((l, i) => renderPiece(l, i));
  const perPage = compact ? 2 : 1;
  const piecePages: string[] = [];
  for (let i = 0; i < pieceBlocks.length; i += perPage) {
    piecePages.push(`<section class="page">${pieceBlocks.slice(i, i + perPage).join('')}</section>`);
  }

  // ==========================================================================
  // Last page — shortlist (favorited or collected, not yet placed)
  // ==========================================================================

  const SHORTLIST_CAP = 12;
  // "Not yet placed" is DERIVED from this sheet's own layers (tile.placed is
  // dead) — a tile placed only on some OTHER draft still shortlists here.
  const shortPool = tiles.filter(
    (t) => !t.archived && !tilePlacedInLayers(t, layers) && (t.favorited || t.collectionId),
  );
  type ShortGroup = { name: string; tiles: LibraryTile[] };
  const shortGroups: ShortGroup[] = [];
  let shortCount = 0;
  const takeInto = (name: string, arr: LibraryTile[]) => {
    if (shortCount >= SHORTLIST_CAP || arr.length === 0) return;
    const take = arr.slice(0, SHORTLIST_CAP - shortCount);
    shortCount += take.length;
    shortGroups.push({ name, tiles: take });
  };
  for (const c of collections) {
    takeInto(
      c.name,
      shortPool.filter((t) => t.collectionId === c.id),
    );
  }
  takeInto(
    'uncategorized',
    shortPool.filter((t) => !t.collectionId || !collections.some((c) => c.id === t.collectionId)),
  );

  const renderShortTile = (t: LibraryTile): string => {
    const src = t.imageBlobId ? images[t.imageBlobId] : undefined;
    const thumb = src
      ? `<img class="tile-img" src="${src}" alt="${esc(t.prompt ?? 'library piece')}" />`
      : `<div class="tile-img placeholder" style="background:${esc(t.swatch)}"></div>`;
    const caption = [
      `${fmt(fromCm(t.widthCm, units), 0)}×${fmt(fromCm(t.heightCm, units), 0)} ${unitSuffix(units)}`,
      t.style ? t.style : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const prompt = t.prompt ? `<div class="tile-prompt">${esc(t.prompt)}</div>` : '';
    return `<div class="tile">${thumb}<div class="tile-cap">${esc(caption)}</div>${prompt}</div>`;
  };

  const shortlistPage =
    shortGroups.length === 0
      ? ''
      : `<section class="page">
      <h2>shortlist</h2>
      <p class="muted small">saved ideas not yet placed on the body — for discussion, not commitment.</p>
      ${shortGroups
        .map(
          (g) =>
            `<div class="group"><h3>${esc(g.name)} <span class="muted">· ${g.tiles.length}</span></h3><div class="tiles">${g.tiles
              .map(renderShortTile)
              .join('')}</div></div>`,
        )
        .join('')}
    </section>`;

  // ==========================================================================
  // Assemble
  // ==========================================================================

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>ink. — tattoo reference</title>
<style>
  @page { margin: 12mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    color: #111;
    background: #fff;
    font-size: 12px;
    line-height: 1.45;
  }
  .page { page-break-after: always; break-after: page; }
  .page:last-child { page-break-after: auto; break-after: auto; }
  h1 { font-size: 26px; margin: 2px 0 4px; letter-spacing: -0.01em; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: #444;
       border-bottom: 1px solid #ccc; padding-bottom: 4px; margin: 18px 0 10px;
       break-after: avoid-page; }
  h3 { font-size: 12px; margin: 12px 0 6px; break-after: avoid-page; }
  img { break-inside: avoid; }
  .eyebrow { font-size: 10px; text-transform: uppercase; letter-spacing: 0.12em; color: #888; }
  .sub { color: #555; margin: 0 0 10px; }
  .muted { color: #777; }
  .small { font-size: 11px; }
  .warn { color: #8a3b00; background: #fff4e8; border: 1px solid #f0c89a;
          padding: 6px 9px; border-radius: 4px; margin: 8px 0 0; font-size: 11px; }
  .num { font-variant-numeric: tabular-nums; }

  .stats { display: flex; gap: 10px; margin: 6px 0 14px; }
  .stat { border: 1px solid #ddd; border-radius: 6px; padding: 8px 12px; min-width: 32mm; }
  .stat-n { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
  .stat-l { font-size: 10px; color: #777; margin-top: 1px; }

  table { width: 100%; border-collapse: collapse; margin-bottom: 6px; }
  table td { padding: 3px 6px; border-bottom: 1px solid #eee; vertical-align: top; }
  table td.num { text-align: right; }
  .meas-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 28px; }
  .meas-grid h3 { color: #666; text-transform: uppercase; letter-spacing: 0.05em; font-size: 10px; }

  .views-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .view { margin: 0; }
  .view img { width: 100%; object-fit: cover; border: 1px solid #ddd; border-radius: 4px;
              display: block; background: #2a2e34; }
  .view figcaption { font-size: 10px; color: #555; margin-top: 3px; }
  .view-wide { margin: 8px 0 0; }
  .footnote { font-size: 10px; color: #777; margin-top: 8px; }

  .piece { margin-bottom: 10px; }
  .piece h2 { border-bottom: none; text-transform: none; letter-spacing: 0;
              font-size: 16px; color: #111; margin: 2px 0 8px; }
  .art { background: #fafafa; border: 1px solid #ddd; border-radius: 4px;
         display: flex; align-items: center; justify-content: center;
         padding: 4mm; margin-bottom: 8px; }
  .art img { max-width: 100%; object-fit: contain; }
  .art-fallback { width: 60mm; height: 60mm; border-radius: 4px; }
  .spec td:first-child { width: 68px; color: #999; }
  .piece-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; align-items: start; }
  .piece-row .art { margin-bottom: 0; }

  .group { page-break-inside: avoid; break-inside: avoid; margin-bottom: 6px; }
  .tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
  .tile { border: 1px solid #e3e3e3; border-radius: 5px; padding: 5px; page-break-inside: avoid;
          break-inside: avoid; }
  .tile-img { width: 100%; aspect-ratio: 3 / 4; object-fit: contain; background: #fafafa;
              border-radius: 3px; display: block; }
  .tile-img.placeholder { border: 1px dashed #bbb; }
  .tile-cap { font-size: 9.5px; color: #555; margin-top: 3px; }
  .tile-prompt { font-size: 9px; color: #888; margin-top: 1px; overflow: hidden;
                 display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }

  footer { margin-top: 22px; border-top: 1px solid #ccc; padding-top: 8px;
           font-size: 10px; color: #888; }
  footer .credit { margin-top: 4px; color: #aaa; }

  /* Screen-only: pad the preview + separate pages visually. Print layout is
     governed by @page margins alone (body deliberately has no padding). */
  @media screen {
    body { padding: 22px 26px; }
    .page + .page { margin-top: 26px; padding-top: 26px; border-top: 1px dashed #ddd; }
  }
</style>
</head>
<body>
  ${coverPage}
  ${viewsPage}
  ${piecePages.join('\n  ')}
  ${shortlistPage}
</body>
</html>`;
}

// --- store-reading wrapper ---------------------------------------------------

export type GatherPhase = 'building' | 'capturing';

/**
 * Gather the current project from the stores, resolve referenced images to
 * self-contained data URLs, capture the 3D views, and build the sheet HTML.
 * The optional onPhase callback drives the preview modal's progress copy
 * ('building sheet…' → 'capturing 3d views…'). Capture failures/timeouts
 * degrade to views:null — the sheet still builds.
 */
export async function gatherReferenceSheet(
  onPhase?: (phase: GatherPhase) => void,
): Promise<{ html: string }> {
  onPhase?.('building');
  const arm = useArmStore.getState().arm;
  const layers = useDesignStore.getState().layers;
  const tiles = useLibraryStore.getState().tiles.filter((t) => !t.archived);
  const collections = useLibraryStore.getState().collections;
  const sessions = useSessionsStore.getState().sessions;
  const preparedFor = useAccountStore.getState().user?.name;
  // Cover H1 = the active draft's name (falls back to "{side} sleeve" inside
  // the builder when a foreign/shared draft is on screen).
  const ds = useDraftsStore.getState();
  const projectName = ds.activeDraftId
    ? (ds.drafts[ds.activeDraftId]?.name ??
      ds.sharedWithMe.find((r) => r.draftId === ds.activeDraftId)?.draftName)
    : undefined;

  const images = await resolveImages(layers, tiles);

  onPhase?.('capturing');
  const views = await captureSheetViews(arm, layers);

  const html = buildReferenceSheetHtml({
    arm,
    layers,
    tiles,
    collections,
    images,
    projectName,
    preparedFor,
    views,
    sessions,
  });
  return { html };
}

// --- print helper -------------------------------------------------------------

/**
 * Render an HTML document string into a hidden iframe and invoke its print
 * dialog. Resolves once printing has been triggered (or timed out waiting for
 * the iframe to load). The iframe is cleaned up shortly after.
 *
 * The preview modal prints through its own VISIBLE iframe; this helper remains
 * for headless "just print it" callers (no popup-blocker exposure — an
 * off-screen iframe needs no user-gesture window.open).
 */
export function printHtmlViaIframe(html: string): Promise<void> {
  return new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.style.visibility = 'hidden';

    let done = false;
    const cleanup = () => {
      // Give the print dialog a moment to grab the document before removal.
      setTimeout(() => {
        iframe.remove();
      }, 1000);
    };

    const triggerPrint = () => {
      if (done) return;
      done = true;
      const win = iframe.contentWindow;
      try {
        if (win) {
          win.focus();
          win.print();
        }
      } catch {
        /* print can throw in headless / blocked contexts — swallow */
      }
      cleanup();
      resolve();
    };

    iframe.onload = () => {
      // Images are inlined as data URLs, so by the time onload fires the
      // document (including <img>) is parsed; give the layout one frame.
      requestAnimationFrame(triggerPrint);
    };

    // srcdoc is the primary mechanism: unlike a deferred document.write into an
    // already-loaded about:blank frame (whose `load` can fail to re-fire), an
    // srcdoc iframe reliably fires `load` once its document finishes parsing.
    iframe.srcdoc = html;
    document.body.appendChild(iframe);

    // Safety net: if onload never fires (rare), trigger anyway.
    setTimeout(triggerPrint, 2500);
  });
}
