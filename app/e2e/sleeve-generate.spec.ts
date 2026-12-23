import type { Page } from '@playwright/test';
import { test, expect, createAccount, getDraftsState } from './fixtures';

// "Plan my sleeve" → real art (src/lib/sleeve/generate.ts) — turns already
// blocked-out PlannedPieces into generated flash, landing each image on its
// EXISTING block as it completes. Driven the same way sleeve-blockout.spec.ts
// drives blockout.ts: window.__sleevePlanStore / __designStore /
// __libraryStore (all exposed in main.tsx for dev/e2e) plus a dynamic import
// of generate.ts itself, since generatePieces isn't a store action.
//
// The e2e webServer (playwright.config.ts) runs with OPENAI_API_KEY/FAL_KEY
// blank, so /api/generate always falls through to the deterministic
// placeholder provider (server/providers/placeholder.ts) — instant, keyless,
// and enough to prove the whole pipeline: provider call → blob upload →
// library tile → layer.imageBlobId, without ever touching billed AI.
//
// Deliberately navigates to the 'pieces' route (not Studio) before touching
// the plan store. Studio mounts SleevePlanPanel (src/components/
// SleevePlanPanel.tsx) UNCONDITIONALLY, and it reacts to any plan change
// with its OWN `applyBlockout(plan, arm)` call in a useEffect — a SEPARATE
// blockout pass from generatePieces's own preflight. Driving the store
// directly from a test while that panel is live races the two: whichever
// pass runs first creates a layer and writes its id into the STORE, but the
// other pass's local `plan` argument doesn't see that write, so it creates a
// SECOND colliding layer for the same piece. In production this window never
// opens (SleevePlanPanel's own call site reads the plan fresh from the store
// right before calling generatePieces, well after its own effect settled),
// but createAccount() lands on Studio, so a test that stays there and pokes
// the plan store hits exactly the race a real user never would. Staying off
// Studio for this spec sidesteps it entirely rather than trying to out-time
// a component this file doesn't own.

type StoreWindow = {
  __designStore?: {
    getState: () => {
      layers: Array<{ id: string; imageBlobId?: string; widthCm: number; heightCm: number }>;
    };
  };
  __sleevePlanStore?: {
    getState: () => {
      plans: Record<string, unknown>;
      setPlan: (draftId: string, plan: unknown) => void;
    };
  };
  __libraryStore?: {
    getState: () => { tiles: Array<{ id: string; fullPrompt?: string }> };
  };
};

type PlanPieceJson = {
  id: string;
  status: string;
  tileId?: string;
  layerId?: string;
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

async function getLibraryTiles(page: Page) {
  return page.evaluate(() => {
    const store = (window as unknown as StoreWindow).__libraryStore;
    if (!store) throw new Error('__libraryStore not exposed');
    return JSON.parse(JSON.stringify(store.getState().tiles));
  });
}

const PREAMBLE = 'cohesive fine-line botanical sleeve, consistent single-needle weight throughout';

/**
 * A five-piece plan engineered so ONE call to generatePieces exercises every
 * branch the contract calls out:
 *   - pc_anchor / pc_filler: independent, roomy, non-conflicting zones — both
 *     place cleanly and are expected to GENERATE.
 *   - pc_needs_photo: flagged needsPhoto — must be skipped before any provider
 *     call, regardless of where it would have placed.
 *   - a1 / a2: two 8×6cm ANCHORS in the same narrow 'elbow-ditch' zone (band
 *     y[29.04, 36.18], 70° arc — see this file's header for how these numbers
 *     were derived with `npx tsx` against zones.ts directly). place.ts's
 *     packer places the first (a1) and honestly fails the second (a2) even
 *     after shrinking to floor — proving generatePieces fails fast on a piece
 *     with no on-arm block rather than generating an image with nowhere to
 *     land it.
 */
function makePlan(draftId: string) {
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
      preamble: PREAMBLE,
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
      {
        id: 'pc_needs_photo',
        title: 'our dog Biscuit',
        role: 'support',
        zone: 'wrist-outer',
        subject: 'portrait',
        motifs: ['dog', 'biscuit'],
        composition: 'centered',
        prompt: 'a faithful portrait of our dog Biscuit',
        widthCm: 5,
        heightCm: 5,
        order: 2,
        sittingIndex: 0,
        estHours: 2,
        status: 'planned',
        flowNote: '',
        needsPhoto: true,
      },
      {
        id: 'a1',
        title: 'ditch piece one',
        role: 'anchor',
        zone: 'elbow-ditch',
        subject: 'auto',
        motifs: ['thorn'],
        composition: 'centered',
        prompt: 'a small thorned vine',
        widthCm: 8,
        heightCm: 6,
        order: 3,
        sittingIndex: 0,
        estHours: 1,
        status: 'planned',
        flowNote: '',
      },
      {
        id: 'a2',
        title: 'ditch piece two',
        role: 'anchor',
        zone: 'elbow-ditch',
        subject: 'auto',
        motifs: ['thorn'],
        composition: 'centered',
        prompt: 'a second thorned vine',
        widthCm: 8,
        heightCm: 6,
        order: 4,
        sittingIndex: 0,
        estHours: 1,
        status: 'planned',
        flowNote: '',
      },
    ],
    sittings: [{ index: 0, label: 'sitting 1', estHours: 4 }],
    createdAt: now,
    updatedAt: now,
  };
}

test('generatePieces: coherent pieces generate and land on their existing blocks; needsPhoto and unplaceable pieces fail fast', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  // See this file's header — stay off Studio (SleevePlanPanel) while driving
  // the plan store directly.
  await page.goto('/#/pieces');
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);

  const pieceIds = ['pc_anchor', 'pc_filler', 'pc_needs_photo', 'a1', 'a2'];

  const { result, progress } = await page.evaluate(
    async ({ plan, pieceIds }) => {
      const gen = await import('/src/lib/sleeve/generate.ts');
      const arm = await import('/src/lib/arm.ts');
      const progress: Array<{ pieceId: string; status: string; error?: string }> = [];
      const result = await gen.generatePieces(plan as never, arm.DEFAULT_ARM, pieceIds, {
        onProgress: (p) => progress.push(p),
        concurrency: 2,
      });
      return { result, progress };
    },
    { plan, pieceIds },
  );

  // --- the two placeable, non-flagged pieces + the one piece that WON a
  // spot in the contested zone all generated. ---
  expect(result.generated.sort()).toEqual(['a1', 'pc_anchor', 'pc_filler']);

  // --- needsPhoto and the piece that lost the placement contest both failed,
  // with reasons that actually explain why (not just "error"). ---
  expect(result.failed.map((f: { pieceId: string }) => f.pieceId).sort()).toEqual([
    'a2',
    'pc_needs_photo',
  ]);
  const needsPhotoFailure = result.failed.find(
    (f: { pieceId: string }) => f.pieceId === 'pc_needs_photo',
  );
  expect(needsPhotoFailure.error).toMatch(/photo/i);
  const a2Failure = result.failed.find((f: { pieceId: string }) => f.pieceId === 'a2');
  expect(a2Failure.error).toMatch(/no free spot|no on-arm block/i);

  // --- progress events: every generated piece saw generating → generated,
  // in that order; every fast-failed piece went straight to failed with NO
  // generating event (nothing was ever dispatched to the provider for it). ---
  const eventsFor = (id: string) =>
    progress.filter((p: { pieceId: string }) => p.pieceId === id).map((p) => p.status);
  expect(eventsFor('pc_anchor')).toEqual(['generating', 'generated']);
  expect(eventsFor('pc_filler')).toEqual(['generating', 'generated']);
  expect(eventsFor('a1')).toEqual(['generating', 'generated']);
  expect(eventsFor('pc_needs_photo')).toEqual(['failed']);
  expect(eventsFor('a2')).toEqual(['failed']);

  // --- status/tileId/layerId persisted back onto the plan, so a reload can
  // tell what's already done. needsPhoto's status is left untouched (NOT
  // flipped to 'failed') — it isn't a broken generation, just the wrong path,
  // and marking it 'failed' would invite a doomed retry with the same mode. ---
  const pieces = await getPlanPieces(page, draftId);
  const byId = new Map(pieces.map((p) => [p.id, p]));
  expect(byId.get('pc_anchor')).toMatchObject({ status: 'generated' });
  expect(byId.get('pc_anchor')!.tileId).toBeTruthy();
  expect(byId.get('pc_filler')).toMatchObject({ status: 'generated' });
  expect(byId.get('a1')).toMatchObject({ status: 'generated' });
  expect(byId.get('pc_needs_photo')).toMatchObject({ status: 'planned' });
  expect(byId.get('pc_needs_photo')!.tileId).toBeUndefined();
  expect(byId.get('a2')).toMatchObject({ status: 'failed' });
  expect(byId.get('a2')!.tileId).toBeUndefined();
  // a2 never got a block in the first place — nothing to persist.
  expect(byId.get('a2')!.layerId).toBeUndefined();

  // --- THE money shot: the coloured blocks that were already on the arm now
  // carry real images, in place, at their pre-existing size. ---
  const layers = await getLayers(page);
  const anchorLayer = layers.find(
    (l: { id: string }) => l.id === byId.get('pc_anchor')!.layerId,
  );
  const fillerLayer = layers.find(
    (l: { id: string }) => l.id === byId.get('pc_filler')!.layerId,
  );
  const a1Layer = layers.find((l: { id: string }) => l.id === byId.get('a1')!.layerId);
  expect(anchorLayer.imageBlobId).toBeTruthy();
  expect(fillerLayer.imageBlobId).toBeTruthy();
  expect(a1Layer.imageBlobId).toBeTruthy();
  // Size untouched by generation — the block's geometry, not the image, owns
  // placement.
  expect(anchorLayer).toMatchObject({ widthCm: 6, heightCm: 6 });

  // --- coherence: every generated piece's saved prompt carries the SAME
  // plan-wide preamble verbatim, prepended ahead of its own piece text — the
  // actual mechanism that stops ten pieces reading as ten unrelated stickers. ---
  const tiles = await getLibraryTiles(page);
  const anchorTile = tiles.find((t: { id: string }) => t.id === byId.get('pc_anchor')!.tileId);
  const fillerTile = tiles.find((t: { id: string }) => t.id === byId.get('pc_filler')!.tileId);
  expect(anchorTile.fullPrompt.startsWith(PREAMBLE)).toBe(true);
  expect(fillerTile.fullPrompt.startsWith(PREAMBLE)).toBe(true);
  expect(anchorTile.fullPrompt).toContain('coffee branch heavy with cherries');
  expect(fillerTile.fullPrompt).toContain('small geometric mountain range');
});

test('generatePieces: an already-aborted signal stops every piece before it starts, with an honest reason and no dangling status', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.goto('/#/pieces'); // see this file's header
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);

  const pieceIds = ['pc_anchor', 'pc_filler'];

  const { result, progress } = await page.evaluate(
    async ({ plan, pieceIds }) => {
      const gen = await import('/src/lib/sleeve/generate.ts');
      const arm = await import('/src/lib/arm.ts');
      const ctrl = new AbortController();
      ctrl.abort(); // aborted before generatePieces is even called
      const progress: Array<{ pieceId: string; status: string; error?: string }> = [];
      const result = await gen.generatePieces(plan as never, arm.DEFAULT_ARM, pieceIds, {
        onProgress: (p) => progress.push(p),
        signal: ctrl.signal,
        concurrency: 2,
      });
      return { result, progress };
    },
    { plan, pieceIds },
  );

  // Nothing generated — no provider call was ever allowed to start.
  expect(result.generated).toEqual([]);
  expect(result.failed.map((f: { pieceId: string }) => f.pieceId).sort()).toEqual([
    'pc_anchor',
    'pc_filler',
  ]);
  for (const f of result.failed) expect(f.error).toMatch(/cancel/i);
  // Only ONE event per piece (straight to 'failed') — cancellation is checked
  // BEFORE dispatch, so a cancelled piece never saw 'generating'.
  expect(progress).toEqual(
    expect.arrayContaining([
      { pieceId: 'pc_anchor', status: 'failed', error: expect.stringMatching(/cancel/i) },
      { pieceId: 'pc_filler', status: 'failed', error: expect.stringMatching(/cancel/i) },
    ]),
  );
  expect(progress).toHaveLength(2);

  // Status is left exactly as the preflight blockout found it ('planned') —
  // a cancelled piece is not a FAILED generation, so it shouldn't read as one
  // on reload (that would invite a confusing "retry" affordance for a run the
  // user themselves stopped).
  const pieces = await getPlanPieces(page, draftId);
  const byId = new Map(pieces.map((p) => [p.id, p]));
  expect(byId.get('pc_anchor')).toMatchObject({ status: 'planned' });
  expect(byId.get('pc_filler')).toMatchObject({ status: 'planned' });

  // The preflight applyBlockout still ran (it happens before the signal is
  // ever consulted) — both pieces have real on-arm blocks ready for the next,
  // uncancelled attempt, just with no image on them yet.
  expect(byId.get('pc_anchor')!.layerId).toBeTruthy();
  const layers = await getLayers(page);
  const anchorLayer = layers.find(
    (l: { id: string }) => l.id === byId.get('pc_anchor')!.layerId,
  );
  expect(anchorLayer.imageBlobId).toBeFalsy();
});
