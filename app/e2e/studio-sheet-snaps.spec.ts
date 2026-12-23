import type { Page } from '@playwright/test';
import { test, expect, createAccount, seedLayer, getDraftsState } from './fixtures';

// the ONE mobile bottom surface (StudioSheet).
// These specs assert the sheet's snap/tab state machine, the canvas-invariance
// design invariant (the WebGL canvas is never resized or remounted by sheet
// motion — the sheet is transform-only), the selection-spring choreography,
// the plan tab's pinned generate footer, the back-gesture collapse, and the
// dock riding the sheet's visible edge.

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

const sheet = (page: Page) => page.getByTestId('studio-sheet');

type StoreWindow = {
  __designStore?: {
    getState: () => {
      select: (id: string | null) => void;
      selectedId: string | null;
      layers: Array<{ id: string }>;
    };
  };
  __studioViewStore?: {
    getState: () => { setSheet: (p: { snap?: string; tab?: string }) => void };
  };
  __sleevePlanStore?: {
    getState: () => { setPlan: (draftId: string, plan: unknown) => void };
  };
};

/** Stamp the current canvas element and snapshot its buffer size, so a later
 *  read proves BOTH identity (no remount) and constant layout size. */
async function markCanvas(page: Page): Promise<{ w: number; h: number }> {
  return page.evaluate(() => {
    const c = document.querySelector('canvas') as HTMLCanvasElement & { __marked?: boolean };
    c.__marked = true;
    return { w: c.width, h: c.height };
  });
}

async function canvasState(page: Page): Promise<{ w: number; h: number; marked: boolean }> {
  return page.evaluate(() => {
    const c = document.querySelector('canvas') as HTMLCanvasElement & { __marked?: boolean };
    return { w: c.width, h: c.height, marked: c.__marked === true };
  });
}

async function gotoStudioReady(page: Page) {
  await createAccount(page);
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await expect(sheet(page)).toBeVisible();
  // Let r3f finish its initial buffer sizing before snapshots.
  await page.waitForTimeout(500);
}

/** Two pieces on non-overlapping forearm bands — same fixture as
 *  sleeve-plan-panel.spec.ts so both place on the default arm cleanly. */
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
  };
}

async function seedPlanWithBlockout(page: Page): Promise<string> {
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await page.evaluate(
    ({ draftId, plan }) => {
      const store = (window as unknown as StoreWindow).__sleevePlanStore;
      if (!store) throw new Error('__sleevePlanStore not exposed');
      store.getState().setPlan(draftId, plan);
    },
    { draftId, plan },
  );
  await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    const arm = await import('/src/lib/arm.ts');
    blockout.applyBlockout(plan as never, arm.DEFAULT_ARM);
  }, { plan });
  return draftId;
}

test('one bottom surface: taps + drags cycle the snaps and the canvas never resizes or remounts', async ({
  freshPage: page,
}) => {
  await gotoStudioReady(page);

  // Exactly one bottom surface; both old accordions are gone.
  await expect(sheet(page)).toHaveAttribute('data-snap', 'peek');
  await expect(page.getByRole('button', { name: 'expand studio panel' })).toHaveCount(1);
  await expect(page.getByTestId('plan-panel-toggle')).toHaveCount(0);

  const before = await markCanvas(page);
  expect(before.w).toBeGreaterThan(0);

  // Tap peek row → half.
  await page.getByRole('button', { name: 'expand studio panel' }).click();
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half');
  // Mid-transition sample: transform animates, layout does not.
  let s = await canvasState(page);
  expect(s.marked).toBe(true);
  expect({ w: s.w, h: s.h }).toEqual(before);

  // Tab flip (kept-mounted panes) — still no canvas churn.
  await page.getByTestId('studio-sheet-tab-inspector').click();
  await expect(sheet(page)).toHaveAttribute('data-tab', 'inspector');

  // Drag the grabber strip up → full; the dock fades out at full.
  const half = await sheet(page).boundingBox();
  expect(half).not.toBeNull();
  const cx = half!.x + half!.width / 2;
  await page.mouse.move(cx, half!.y + 20);
  await page.mouse.down();
  await page.mouse.move(cx, half!.y + 20 - 150, { steps: 8 });
  await page.mouse.move(cx, half!.y + 20 - 380, { steps: 8 });
  await page.mouse.up();
  await expect(sheet(page)).toHaveAttribute('data-snap', 'full');
  await expect(page.getByTestId('elbow-cycle')).toBeHidden();

  // Collapse chevron → peek (the chevron sits in the tab row).
  await page.getByRole('button', { name: 'collapse panel' }).click();
  await expect(sheet(page)).toHaveAttribute('data-snap', 'peek');
  await expect(page.getByTestId('elbow-cycle')).toBeVisible();

  // After the full round trip: same canvas element, same buffer size.
  await page.waitForTimeout(400);
  s = await canvasState(page);
  expect(s.marked).toBe(true);
  expect({ w: s.w, h: s.h }).toEqual(before);
});

test('selection at peek springs to half on the inspector; deselect never moves the sheet', async ({
  freshPage: page,
}) => {
  await gotoStudioReady(page);
  await expect(sheet(page)).toHaveAttribute('data-snap', 'peek');

  // addLayer auto-selects — a fresh selection while at peek springs the sheet.
  const id = await seedLayer(page, { name: 'spring target', y: 12, widthCm: 10, heightCm: 10 });
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half');
  await expect(sheet(page)).toHaveAttribute('data-tab', 'inspector');

  // Deselect: snap and tab stay put.
  await page.evaluate(() => {
    (window as unknown as StoreWindow).__designStore!.getState().select(null);
  });
  await page.waitForTimeout(300);
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half');
  await expect(sheet(page)).toHaveAttribute('data-tab', 'inspector');

  // Collapse, then re-select → springs again onto the inspector.
  await page.getByRole('button', { name: 'collapse panel' }).click();
  await expect(sheet(page)).toHaveAttribute('data-snap', 'peek');
  await page.evaluate((id) => {
    (window as unknown as StoreWindow).__designStore!.getState().select(id);
  }, id);
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half');
  await expect(sheet(page)).toHaveAttribute('data-tab', 'inspector');
});

test('plan tab: row taps never steal the tab or move the sheet; generate footer is pinned; confirm drops to peek', async ({
  freshPage: page,
}) => {
  await gotoStudioReady(page);
  await seedPlanWithBlockout(page);

  // Blockout's addLayer auto-selects → the sheet is at half/inspector now.
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half');

  await page.getByTestId('studio-sheet-tab-plan').click();
  await expect(sheet(page)).toHaveAttribute('data-tab', 'plan');

  // Tapping a plan row selects its layer but must NOT flip the tab or snap.
  await page.getByTestId('plan-piece-pc_filler').click();
  await page.waitForTimeout(300);
  await expect(sheet(page)).toHaveAttribute('data-tab', 'plan');
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half');
  const selected = await page.evaluate(
    () => (window as unknown as StoreWindow).__designStore!.getState().selectedId,
  );
  expect(selected).toBeTruthy();

  // Pinned footer: generate-all reachable without scrolling at half AND full.
  const footer = page.getByTestId('plan-generate-footer');
  await expect(footer).toBeVisible();
  await expect(page.getByTestId('plan-generate-all')).toBeVisible();
  const atHalf = await footer.boundingBox();
  expect(atHalf!.y + atHalf!.height).toBeLessThanOrEqual(844);

  await page.evaluate(() => {
    (window as unknown as StoreWindow).__studioViewStore!.getState().setSheet({ snap: 'full' });
  });
  await expect(sheet(page)).toHaveAttribute('data-snap', 'full');
  await expect
    .poll(async () => {
      const b = await footer.boundingBox();
      return b ? b.y + b.height : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(844);
  await expect(page.getByTestId('plan-generate-all')).toBeVisible();

  // Generate-all: confirm-accept auto-drops the sheet to peek — the arm (and
  // the RunChip while it lasts) is the progress surface. The placeholder
  // provider can finish fast and the chip auto-dismisses on the owning route,
  // so the durable proof the footer's run really fired is the pieces reaching
  // 'generated' in the plan store.
  await page.getByTestId('plan-generate-all').click();
  await page.getByTestId('confirm-ok').click();
  await expect(sheet(page)).toHaveAttribute('data-snap', 'peek');
  const ds = await getDraftsState(page);
  await expect
    .poll(
      async () =>
        page.evaluate((draftId) => {
          const store = (
            window as unknown as {
              __sleevePlanStore?: {
                getState: () => {
                  plans: Record<string, { pieces: Array<{ status: string }> }>;
                };
              };
            }
          ).__sleevePlanStore;
          const pieces = store?.getState().plans[draftId!]?.pieces ?? [];
          return pieces.filter((p) => p.status === 'generated').length;
        }, ds.activeDraftId),
      { timeout: 30_000 },
    )
    .toBe(2);
});

test('back gesture collapses the raised sheet to peek before leaving the studio', async ({
  freshPage: page,
}) => {
  await gotoStudioReady(page);
  await page.getByRole('button', { name: 'expand studio panel' }).click();
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half');

  await page.goBack();
  await expect(sheet(page)).toHaveAttribute('data-snap', 'peek');
  // Still on the studio — the back consumed the sheet sentinel, not a route.
  await expect(page.getByTestId('surface-switch')).toBeVisible();
});

test('the 3D dock (undo/zoom/elbow) rides the sheet edge at half', async ({
  freshPage: page,
}) => {
  await gotoStudioReady(page);
  await page.getByRole('button', { name: 'expand studio panel' }).click();
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half');
  // Wait out the 260ms dock transition: poll until the elbow chip's box is
  // stable, then assert every dock control sits ABOVE the sheet's top edge.
  let prev: { y: number } | null = null;
  await expect
    .poll(async () => {
      const cur = await page.getByTestId('elbow-cycle').boundingBox();
      const stable = !!cur && !!prev && cur.y === prev.y;
      prev = cur;
      return stable;
    })
    .toBe(true);
  const sheetBox = await sheet(page).boundingBox();
  expect(sheetBox).not.toBeNull();
  for (const tid of ['elbow-cycle', 'zoom-in', 'zoom-out', 'undo-action']) {
    const b = await page.getByTestId(tid).boundingBox();
    expect(b, `${tid} has a box`).not.toBeNull();
    expect(
      b!.y + b!.height,
      `${tid} rides above the sheet edge`,
    ).toBeLessThanOrEqual(sheetBox!.y + 1);
  }
});
