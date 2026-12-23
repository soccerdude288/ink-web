import type { Page } from '@playwright/test';
import { test, expect, createAccount, seedLayer } from './fixtures';

// long-press "place here": a 500ms still press
// on BARE arm skin arms a pending spot (ripple cue at 250ms), opens the add
// sheet with the place-here chip, and the next tapped tile lands under the
// press point. Movement (>8px → orbit), a second touch (→ pinch) and layer
// hits all cancel/decline cleanly.

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

type StoreWindow = {
  __designStore?: {
    getState: () => {
      layers: Array<{ id: string; angleDeg: number; y: number; heightCm: number }>;
      select: (id: string | null) => void;
      selectedId: string | null;
    };
  };
  __libraryStore?: { getState: () => { addTile: (t: object) => void } };
  __studioViewStore?: {
    getState: () => {
      addOpen: boolean;
      pendingSpot: { angleDeg: number; y: number } | null;
      setSheet: (p: { snap?: string; tab?: string }) => void;
    };
  };
  __arm3DTest?: { grips: () => Array<{ centerX: number; centerY: number }> };
};

const TILE_CM = 8;
// Default sample arm: shoulderToElbow 33 + elbowToWrist 26.5 (same constant
// studio-hit-test.spec pins). Layer y-space runs shoulder→wrist, y=0 at the
// shoulder — which at the default front camera is the TOP of the canvas
// (SHOULDER-UP lathe layout).
const ARM_LEN_CM = 59.5;

async function ready(page: Page): Promise<{ cx: number; cy: number; yAt: (frac: number) => number }> {
  await createAccount(page);
  const canvas = page.locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(400); // r3f settle
  const box = await canvas.boundingBox();
  if (!box) throw new Error('canvas has no bounding box');
  // cx/cy: dead-on the (bare) upper arm at the default front camera — the
  // same hit point the touch suite drives. yAt(frac) maps a canvas-height
  // fraction to a client y for presses at other heights: the arm wall spans
  // roughly frac 0.34–0.62 at center-x (shoulder cap above, wrist/bend below).
  return {
    cx: box.x + box.width / 2,
    cy: box.y + box.height * 0.45,
    yAt: (frac: number) => box.y + box.height * frac,
  };
}

async function seedTile(page: Page): Promise<void> {
  await page.evaluate((sizeCm) => {
    const w = window as unknown as StoreWindow;
    w.__libraryStore!.getState().addTile({
      id: 'lp1',
      imageBlobId: 'missing-lp1',
      widthCm: sizeCm,
      heightCm: sizeCm,
      swatch: '#6e8fd9',
      prompt: 'long-press target',
      favorited: false,
      createdAt: Date.now(),
    });
  }, TILE_CM);
}

async function svState(page: Page) {
  return page.evaluate(() => {
    const sv = (window as unknown as StoreWindow).__studioViewStore!.getState();
    return { addOpen: sv.addOpen, pendingSpot: sv.pendingSpot };
  });
}

test('fire: ripple at 250ms → haptic sheet with spot chip → tile lands under the press point', async ({
  freshPage: page,
}) => {
  const { cx, yAt } = await ready(page);
  await seedTile(page);

  // Press CLEARLY in the upper part of the on-screen arm, just below the
  // shoulder cap (arm wall starts ~frac 0.34). SCREEN-truth assertion below
  // pins the v-orientation: an upper-canvas press must land a shoulder-end
  // (small) y. A v-flip regression (the pre-repair `y = vWall·heightCm`
  // mirror) maps this press near the WRIST (y ≈ 53) and fails loudly —
  // store self-consistency alone cannot catch that, since the placement
  // math and the pulse both agree with a mirrored spot.
  await page.mouse.move(cx, yAt(0.38));
  await page.mouse.down();
  // Pre-cue ripple appears at ~250ms…
  await page.waitForSelector('[data-testid="place-here-ripple"]', { timeout: 3_000 });
  // …and the add sheet opens with the spot armed at ~500ms.
  await expect(page.getByTestId('studio-add-sheet')).toBeVisible({ timeout: 5_000 });
  await page.mouse.up();
  await expect(page.getByTestId('add-place-here-chip')).toBeVisible();
  await expect(page.getByTestId('place-here-ripple')).toHaveCount(0);

  const armed = await svState(page);
  expect(armed.pendingSpot).not.toBeNull();
  const spot = armed.pendingSpot!;
  // Screen truth: a press near the shoulder cap arms a shoulder-end spot.
  expect(spot.y).toBeLessThan(ARM_LEN_CM / 3);

  // Tap the tile: it places AT the pressed spot (y = pressed center − h/2,
  // clamped), not at nextFreeSpot.
  await page.getByTestId('add-piece-tile-lp1').click();
  await expect(page.getByTestId('studio-add-sheet')).toBeHidden();
  const layer = await page.evaluate(
    () => (window as unknown as StoreWindow).__designStore!.getState().layers[0],
  );
  expect(layer.angleDeg).toBeCloseTo(spot.angleDeg, 3);
  expect(layer.y).toBeCloseTo(Math.max(0, spot.y - TILE_CM / 2), 3);
  // …and the placed piece itself sits in the shoulder third of the arm.
  expect(layer.y + layer.heightCm / 2).toBeLessThan(ARM_LEN_CM / 3);

  // The spot is single-use: closing cleared it.
  expect((await svState(page)).pendingSpot).toBeNull();
});

test('cancel by movement: >8px within the hold window hands the gesture to orbit', async ({
  freshPage: page,
}) => {
  const { cx, cy } = await ready(page);

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 40, cy, { steps: 4 }); // orbit takes over
  await page.waitForTimeout(800);
  expect((await svState(page)).addOpen).toBe(false);
  await expect(page.getByTestId('place-here-ripple')).toHaveCount(0);
  await page.mouse.up();
  expect((await svState(page)).addOpen).toBe(false);
});

test('cancel by second touch: a pinch never fires place-here', async ({
  freshPage: page,
}) => {
  const { cx, cy } = await ready(page);

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForTimeout(120);
  // A second pointer (different pointerId) lands — the pinch owns the gesture.
  await page.evaluate(() => {
    window.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 999 }));
  });
  await page.waitForTimeout(800);
  expect((await svState(page)).addOpen).toBe(false);
  await page.mouse.up();
});

test('never fires on a layer hit; clearing the chip falls back to nextFreeSpot', async ({
  freshPage: page,
}) => {
  const { cx, yAt } = await ready(page);
  await seedTile(page);

  // A big centered layer: find its on-screen center via the grips hook,
  // deselect, then long-press it — a layer hit must never arm place-here.
  // 10cm wide: narrow enough that the corner grips stay camera-facing (a
  // 16cm piece wraps ~190° of the bicep and every corner gets culled).
  const layerId = await seedLayer(page, {
    name: 'occupied skin',
    angleDeg: 0,
    y: 14,
    widthCm: 10,
    heightCm: 16,
  });
  await page.waitForTimeout(500); // texture repaint
  // The auto-select sprang the sheet to half — drop it back to peek so the
  // layer's on-screen center isn't underneath the raised sheet.
  await page.evaluate(() => {
    (window as unknown as StoreWindow).__studioViewStore!.getState().setSheet({ snap: 'peek' });
  });
  await page.waitForTimeout(400); // sheet transition
  const gripCenter = await page.evaluate(() => {
    const grips = (window as unknown as StoreWindow).__arm3DTest!.grips();
    if (grips.length === 0) return null;
    return { x: grips[0].centerX, y: grips[0].centerY };
  });
  expect(gripCenter).not.toBeNull();
  await page.evaluate(() => {
    (window as unknown as StoreWindow).__designStore!.getState().select(null);
  });
  await page.mouse.move(gripCenter!.x, gripCenter!.y);
  await page.mouse.down();
  await page.waitForTimeout(800);
  expect((await svState(page)).addOpen).toBe(false);
  await expect(page.getByTestId('place-here-ripple')).toHaveCount(0);
  await page.mouse.up();
  // The still tap on the layer selected it — normal tap semantics intact.
  await expect
    .poll(async () =>
      page.evaluate(
        () => (window as unknown as StoreWindow).__designStore!.getState().selectedId,
      ),
    )
    .toBe(layerId);
  // Deselect + collapse so the bare-skin press below starts from peek.
  await page.evaluate(() => {
    (window as unknown as StoreWindow).__designStore!.getState().select(null);
  });
  await page.getByRole('button', { name: 'collapse panel' }).click();

  // Long-press bare skin between the shoulder cap and the seeded layer's top
  // (frac 0.43 → y ≈ 11cm, above the 14–30cm band the layer occupies; on
  // screen the shoulder is UP, so lower-y skin is the higher press point),
  // then CLEAR the chip: the tile falls back to nextFreeSpot placement.
  await page.mouse.move(cx, yAt(0.43));
  await page.mouse.down();
  await expect(page.getByTestId('studio-add-sheet')).toBeVisible({ timeout: 5_000 });
  await page.mouse.up();
  const pressed = (await svState(page)).pendingSpot;
  expect(pressed).not.toBeNull();
  // Screen truth: the press landed between the cap (y=0) and the layer's
  // top edge (y=14). A v-mirrored spot (the pre-repair bug — hit-testing was
  // always correct, only the armed spot was flipped) would report ~48cm here.
  expect(pressed!.y).toBeGreaterThan(4);
  expect(pressed!.y).toBeLessThan(14);
  await page.getByTestId('add-place-here-clear').click();
  await expect(page.getByTestId('add-place-here-chip')).toHaveCount(0);
  expect((await svState(page)).pendingSpot).toBeNull();

  await page.getByTestId('add-piece-tile-lp1').click();
  await expect(page.getByTestId('studio-add-sheet')).toBeHidden();
  const placed = await page.evaluate(() => {
    // addLayer prepends — the newest layer is index 0 (same convention the
    // 2-tap spec relies on).
    const s = (window as unknown as StoreWindow).__designStore!.getState();
    return s.layers.find((l) => l.id === s.selectedId)!;
  });
  // nextFreeSpot: the 8cm tile fits the TOP_CM=4 slot above the seeded 16cm
  // layer (4+8+2 ≤ 14) — NOT the pressed-spot placement (≈ pressed.y − 4).
  expect(placed.angleDeg).toBeCloseTo(0, 3);
  expect(placed.y).toBeCloseTo(4, 1);
});
