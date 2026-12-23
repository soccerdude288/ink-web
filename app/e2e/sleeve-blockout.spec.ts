import type { Page } from '@playwright/test';
import { test, expect, createAccount, getDraftsState, seedLayer } from './fixtures';

// "Plan my sleeve" blockout layer (src/lib/sleeve/blockout.ts) — turns a
// resolved SleevePlan into real design layers (colour block, or a matching
// library tile standing in for one) via the same store APIs the rest of the
// app uses (useDesignStore, useSleevePlanStore, useLibraryStore), so these
// specs drive it through window.__designStore / __sleevePlanStore /
// __libraryStore (all exposed in main.tsx) exactly like
// sleeve-plan-store.spec.ts drives sleevePlanStore, plus a dynamic import of
// blockout.ts itself for the pure findStandIn scorer (same pattern as
// sleeve-place.spec.ts / reference-sheet.spec.ts).

type StoreWindow = {
  __designStore?: {
    getState: () => {
      layers: Array<{
        id: string;
        name: string;
        angleDeg: number;
        y: number;
        widthCm: number;
        heightCm: number;
        swatch: string;
        imageBlobId?: string;
      }>;
    };
  };
  __sleevePlanStore?: {
    getState: () => {
      plans: Record<string, unknown>;
      setPlan: (draftId: string, plan: unknown) => void;
    };
  };
  __libraryStore?: {
    getState: () => { tiles: unknown[]; addTile: (t: unknown) => void };
  };
};

type PlanPieceJson = {
  id: string;
  layerId?: string;
  widthCm: number;
  heightCm: number;
};

async function getLayers(page: Page) {
  return page.evaluate(() => {
    const store = (window as unknown as StoreWindow).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    return JSON.parse(JSON.stringify(store.getState().layers));
  });
}

async function setPlan(page: Page, draftId: string, plan: unknown): Promise<void> {
  await page.evaluate(
    ({ draftId, plan }) => {
      const store = (window as unknown as StoreWindow).__sleevePlanStore;
      if (!store) throw new Error('__sleevePlanStore not exposed');
      store.getState().setPlan(draftId, plan);
    },
    { draftId, plan },
  );
}

async function getPlanPieces(page: Page, draftId: string): Promise<PlanPieceJson[]> {
  return page.evaluate((draftId) => {
    const store = (window as unknown as StoreWindow).__sleevePlanStore;
    if (!store) throw new Error('__sleevePlanStore not exposed');
    const plan = store.getState().plans[draftId] as { pieces: PlanPieceJson[] } | undefined;
    return JSON.parse(JSON.stringify(plan?.pieces ?? []));
  }, draftId);
}

async function addTile(page: Page, tile: Record<string, unknown>): Promise<void> {
  await page.evaluate((tile) => {
    const store = (window as unknown as StoreWindow).__libraryStore;
    if (!store) throw new Error('__libraryStore not exposed');
    store.getState().addTile(tile);
  }, tile);
}

/** A structurally valid two-piece plan on two non-overlapping forearm bands
 *  (upper-outer-forearm / lower-outer-forearm are contiguous, non-nested
 *  zones — see zones.ts's ZONE_BANDS) so both pieces place on the default
 *  arm without needing to dodge each other or shrink. Sizes (6x6cm) are
 *  comfortably under both zones' band height (~10cm) and the
 *  MAX_WIDTH_FRACTION_OF_CIRC cap, so "correct sizes" can be asserted as
 *  exact equality against what was requested rather than some shrunk value.
 */
function makePlan(draftId: string, overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: `plan_${Math.random().toString(36).slice(2, 8)}`,
    draftId,
    theme: 'coffee branch and cherries, fine line botanical',
    artDirection: {
      style: 'Fine line',
      fill: 'outline+greywash',
      tone: 'neutral',
      lineWeight: 'medium',
      preamble: 'cohesive fine-line botanical sleeve',
    },
    pieces: [
      {
        id: 'pc_anchor',
        title: 'coffee branch',
        role: 'anchor',
        zone: 'upper-outer-forearm',
        subject: 'botanical',
        motifs: ['coffee', 'cherries'],
        composition: 'centered',
        prompt: 'a coffee branch heavy with cherries',
        widthCm: 6,
        heightCm: 6,
        order: 0,
        sittingIndex: 0,
        estHours: 3,
        status: 'planned',
        flowNote: 'the anchor the forearm builds around',
      },
      {
        id: 'pc_filler',
        title: 'mountain range',
        role: 'filler',
        zone: 'lower-outer-forearm',
        subject: 'geometric',
        motifs: ['mountain', 'range'],
        composition: 'centered',
        prompt: 'a small geometric mountain range',
        widthCm: 6,
        heightCm: 6,
        order: 1,
        sittingIndex: 0,
        estHours: 1,
        status: 'planned',
        flowNote: 'closes the negative space below the anchor',
      },
    ],
    sittings: [{ index: 0, label: 'sitting 1', estHours: 4 }],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('findStandIn: strong motif+subject+style overlap wins, a plainly unrelated tile is rejected', async ({
  freshPage: page,
}) => {
  await createAccount(page);

  const result = await page.evaluate(async () => {
    const mod = await import('/src/lib/sleeve/blockout.ts');

    const piece = {
      id: 'pc_1',
      title: 'coffee branch',
      role: 'anchor',
      zone: 'upper-outer-forearm',
      subject: 'botanical',
      motifs: ['coffee', 'cherries'],
      composition: 'centered',
      prompt: '',
      widthCm: 6,
      heightCm: 6,
      order: 0,
      sittingIndex: 0,
      estHours: 3,
      status: 'planned',
      flowNote: '',
      needsPhoto: false,
    };

    const matchingTile = {
      id: 'tile_match',
      imageBlobId: 'blob_match',
      widthCm: 10,
      heightCm: 10,
      swatch: '#abcdef',
      prompt: 'a coffee branch with cherries',
      motifs: ['coffee', 'branch', 'cherries'],
      subject: 'botanical',
      style: 'Fine line',
      favorited: false,
      createdAt: Date.now(),
    };

    const unrelatedTile = {
      id: 'tile_unrelated',
      imageBlobId: 'blob_unrelated',
      widthCm: 10,
      heightCm: 10,
      swatch: '#111111',
      prompt: 'a skull pierced by a dagger',
      motifs: ['skull', 'dagger'],
      subject: 'object',
      style: 'Traditional',
      favorited: false,
      createdAt: Date.now(),
    };

    const withBoth = mod.findStandIn(piece, 'Fine line', [unrelatedTile, matchingTile], new Set());
    const onlyUnrelated = mod.findStandIn(piece, 'Fine line', [unrelatedTile], new Set());

    return {
      withBothTileId: withBoth?.tile.id ?? null,
      withBothScore: withBoth?.score ?? null,
      onlyUnrelated,
    };
  });

  // The matching tile wins even with a plainly unrelated tile also in the
  // pool, and clears the (documented) 0.5 threshold decisively.
  expect(result.withBothTileId).toBe('tile_match');
  expect(result.withBothScore).toBeGreaterThanOrEqual(0.5);
  // Zero shared words with the unrelated tile means the hard gate rejects it
  // outright — not just "scores low", but null.
  expect(result.onlyUnrelated).toBeNull();
});

test('applyBlockout: one layer per placed piece at the resolved size, and a second apply does not duplicate', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);

  const first = await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    const arm = await import('/src/lib/arm.ts');
    const result = blockout.applyBlockout(plan, arm.DEFAULT_ARM);
    return JSON.parse(JSON.stringify(result));
  }, { plan });

  expect(first.unplaced).toEqual([]);
  expect(Object.keys(first.outcomes)).toHaveLength(2);
  // Neither piece matched a library tile (there isn't one yet) — both are
  // honest empty blocks.
  expect(first.outcomes.pc_anchor.kind).toBe('block');
  expect(first.outcomes.pc_filler.kind).toBe('block');

  let layers = await getLayers(page);
  expect(layers).toHaveLength(2);

  const anchorLayer = layers.find((l: { id: string }) => l.id === first.outcomes.pc_anchor.layerId);
  const fillerLayer = layers.find((l: { id: string }) => l.id === first.outcomes.pc_filler.layerId);
  // Roomy bands, no shrink expected — the resolved size equals what was
  // requested. Role colours (see ROLE_COLORS) landed as the swatch fallback.
  expect(anchorLayer).toMatchObject({ widthCm: 6, heightCm: 6, swatch: '#c94a30' });
  expect(fillerLayer).toMatchObject({ widthCm: 6, heightCm: 6, swatch: '#8f7f66' });
  // Label carries the title, not "piece 1"/"piece 2".
  expect(anchorLayer.name).toContain('coffee branch');
  expect(anchorLayer.name).toContain('anchor');

  // layerId was written back onto the plan in the store, not just returned.
  const pieces = await getPlanPieces(page, draftId);
  expect(pieces.find((p) => p.id === 'pc_anchor')?.layerId).toBe(first.outcomes.pc_anchor.layerId);

  // Re-apply the SAME plan (now carrying the layerIds the first call wrote
  // back) — must reuse the existing layers, not create two more.
  const planWithIds = { ...plan, pieces: pieces.map((p, i) => ({ ...plan.pieces[i], ...p })) };
  const second = await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    const arm = await import('/src/lib/arm.ts');
    const result = blockout.applyBlockout(plan, arm.DEFAULT_ARM);
    return JSON.parse(JSON.stringify(result));
  }, { plan: planWithIds });

  expect(second.outcomes.pc_anchor.layerId).toBe(first.outcomes.pc_anchor.layerId);
  expect(second.outcomes.pc_filler.layerId).toBe(first.outcomes.pc_filler.layerId);
  layers = await getLayers(page);
  expect(layers).toHaveLength(2); // still 2, not 4
});

test('applyBlockout: placement-with-shrink writes the placed cm (and scaled hours) back onto the plan piece — one truth', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;

  // The anchor asks for 10x10cm in a zone whose arc caps width at ~8.36cm on
  // the default arm — an ~0.84x fit, above place.ts's 0.7 shrink floor, so it
  // places SMALLER than requested. The filler (6x6) fits untouched.
  const plan = makePlan(draftId);
  (plan.pieces as Array<{ id: string; widthCm: number; heightCm: number }>).find(
    (p) => p.id === 'pc_anchor',
  )!.widthCm = 10;
  (plan.pieces as Array<{ id: string; widthCm: number; heightCm: number }>).find(
    (p) => p.id === 'pc_anchor',
  )!.heightCm = 10;
  await setPlan(page, draftId, plan);

  const first = await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    const arm = await import('/src/lib/arm.ts');
    return JSON.parse(JSON.stringify(blockout.applyBlockout(plan, arm.DEFAULT_ARM)));
  }, { plan });

  expect(first.unplaced).toEqual([]);
  // The shrink was REPORTED, not silent.
  expect(first.fitted).toHaveLength(1);
  expect(first.fitted[0].pieceId).toBe('pc_anchor');
  expect(first.fitted[0].fromWidthCm).toBe(10);

  // Plan piece and layer agree exactly — the one-truth write-back.
  const pieces = await getPlanPieces(page, draftId);
  const anchor = pieces.find((p) => p.id === 'pc_anchor')!;
  const layers = await getLayers(page);
  const anchorLayer = layers.find((l: { id: string }) => l.id === anchor.layerId);
  expect(anchor.widthCm).toBe(anchorLayer.widthCm);
  expect(anchor.heightCm).toBe(anchorLayer.heightCm);
  // Shrunk below the request but never below the 70% floor.
  expect(anchor.widthCm).toBeLessThan(10);
  expect(anchor.widthCm).toBeGreaterThanOrEqual(7);
  // Sitting hours followed the placed area down (3h at ~0.7x area -> 2h),
  // instead of billing full hours for art that isn't there.
  const anchorFull = (await page.evaluate((draftId) => {
    const store = (window as unknown as StoreWindow).__sleevePlanStore;
    const plan = store!.getState().plans[draftId] as {
      pieces: Array<{ id: string; estHours: number }>;
      sittings: Array<{ estHours: number }>;
    };
    return JSON.parse(JSON.stringify(plan));
  }, draftId)) as { pieces: Array<{ id: string; estHours: number }>; sittings: Array<{ estHours: number }> };
  const anchorHours = anchorFull.pieces.find((p) => p.id === 'pc_anchor')!.estHours;
  expect(anchorHours).toBeLessThan(3);
  // Sittings were rebalanced over the new hours — the total quotes reality.
  const sittingTotal = anchorFull.sittings.reduce((sum, s) => sum + s.estHours, 0);
  const pieceTotal = anchorFull.pieces.reduce((sum, p) => sum + p.estHours, 0);
  expect(sittingTotal).toBeCloseTo(pieceTotal, 5);

  // Convergence: a second apply starts from the written-back cm (fit = 1) and
  // must not shrink again.
  const planNow = await page.evaluate((draftId) => {
    const store = (window as unknown as StoreWindow).__sleevePlanStore;
    return JSON.parse(JSON.stringify(store!.getState().plans[draftId]));
  }, draftId);
  const second = await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    const arm = await import('/src/lib/arm.ts');
    return JSON.parse(JSON.stringify(blockout.applyBlockout(plan as never, arm.DEFAULT_ARM)));
  }, { plan: planNow });
  expect(second.fitted).toEqual([]);
  const piecesAfter = await getPlanPieces(page, draftId);
  expect(piecesAfter.find((p) => p.id === 'pc_anchor')!.widthCm).toBe(anchor.widthCm);
});

test('clearBlockout removes only this plan\'s layers, leaving a user-placed layer untouched', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;

  // The user's own piece, placed the normal way (not through the plan at all).
  const userLayerId = await seedLayer(page, { name: 'my own flash', angleDeg: 0, y: 2 });

  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);
  await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    const arm = await import('/src/lib/arm.ts');
    blockout.applyBlockout(plan, arm.DEFAULT_ARM);
  }, { plan });

  let layers = await getLayers(page);
  expect(layers).toHaveLength(3); // user's + 2 plan layers

  const pieces = await getPlanPieces(page, draftId);
  const planWithIds = { ...plan, pieces: pieces.map((p, i) => ({ ...plan.pieces[i], ...p })) };

  await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    blockout.clearBlockout(plan);
  }, { plan: planWithIds });

  layers = await getLayers(page);
  expect(layers).toHaveLength(1);
  expect(layers[0].id).toBe(userLayerId);
  expect(layers[0].name).toBe('my own flash');

  const clearedPieces = await getPlanPieces(page, draftId);
  expect(clearedPieces.every((p) => !p.layerId)).toBe(true);
});

test('applyBlockout: a matching library tile is used as a stand-in; a plainly unrelated one is not force-matched', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;

  await addTile(page, {
    id: 'tile_match',
    imageBlobId: 'blob_match',
    widthCm: 10,
    heightCm: 10,
    swatch: '#a1b2c3',
    prompt: 'a coffee branch with cherries',
    motifs: ['coffee', 'branch', 'cherries'],
    subject: 'botanical',
    style: 'Fine line',
    favorited: false,
    createdAt: Date.now(),
  });
  await addTile(page, {
    id: 'tile_unrelated',
    imageBlobId: 'blob_unrelated',
    widthCm: 10,
    heightCm: 10,
    swatch: '#111111',
    prompt: 'a skull pierced by a dagger',
    motifs: ['skull', 'dagger'],
    subject: 'object',
    style: 'Traditional',
    favorited: false,
    createdAt: Date.now(),
  });

  const plan = makePlan(draftId);
  const result = await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    const arm = await import('/src/lib/arm.ts');
    const r = blockout.applyBlockout(plan, arm.DEFAULT_ARM);
    return JSON.parse(JSON.stringify(r));
  }, { plan });

  // pc_anchor ("coffee branch", motifs coffee/cherries, botanical, Fine
  // line) shares real vocabulary with tile_match and gets it as a stand-in.
  expect(result.outcomes.pc_anchor.kind).toBe('stand-in');
  expect(result.outcomes.pc_anchor.tileId).toBe('tile_match');
  expect(result.outcomes.pc_anchor.standInScore).toBeGreaterThanOrEqual(0.5);

  // pc_filler ("mountain range", motifs mountain/range, geometric) shares no
  // vocabulary with EITHER tile — it must stay an honest empty block rather
  // than getting stuck with tile_unrelated just because it was available.
  expect(result.outcomes.pc_filler.kind).toBe('block');
  expect(result.outcomes.pc_filler.tileId).toBeUndefined();

  const layers = await getLayers(page);
  const anchorLayer = layers.find((l: { id: string }) => l.id === result.outcomes.pc_anchor.layerId);
  const fillerLayer = layers.find((l: { id: string }) => l.id === result.outcomes.pc_filler.layerId);
  expect(anchorLayer.imageBlobId).toBe('blob_match');
  expect(fillerLayer.imageBlobId).toBeUndefined();
});
