import { test, expect, createAccount } from './fixtures';
import type { Locator, Page } from '@playwright/test';

// Mobile studio chrome: the canvas overlays were rearranged into non-colliding
// rows (view pill + utility trio on row 1, surface switch on row 2, elbow
// chip bottom-left, 3D controls bottom-right). These specs assert the
// overlays' bounding boxes never intersect at both a common (390×844) and a
// worst-case narrow (320×568) viewport, and that the bottom sheet's two
// states respect the canvas floor.

type Box = { x: number; y: number; width: number; height: number };

function intersects(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

/**
 * Bounding box AFTER layout settles. The sheet animates height (200ms CSS
 * transition) and the WebGL canvas re-sizes via a ResizeObserver that can lag
 * a frame or two under full-suite SwiftShader load — a one-shot boundingBox()
 * taken mid-settle measured a transient value and flaked. Poll until two
 * consecutive reads agree, then return that stable box (a real wait on the
 * condition we care about, not a timeout bump).
 */
async function settledBox(locator: Locator): Promise<Box> {
  let prev: Box | null = null;
  await expect
    .poll(
      async () => {
        const cur = await locator.boundingBox();
        const stable =
          !!cur &&
          !!prev &&
          cur.x === prev.x &&
          cur.y === prev.y &&
          cur.width === prev.width &&
          cur.height === prev.height;
        prev = cur;
        return stable;
      },
      { timeout: 15_000, intervals: [150, 150, 250, 500, 1000] },
    )
    .toBe(true);
  return prev!;
}

async function assertNoOverlaps(page: Page) {
  // The five overlay controls that historically sandwiched each other.
  const targets: Array<{ name: string; locator: ReturnType<Page['locator']> }> = [
    { name: 'surface-switch', locator: page.getByTestId('surface-switch') },
    { name: 'front view chip', locator: page.getByRole('button', { name: 'front', exact: true }) },
    { name: 'elbow-cycle', locator: page.getByTestId('elbow-cycle') },
    { name: 'zoom-in', locator: page.getByTestId('zoom-in') },
    { name: 'undo-action', locator: page.getByTestId('undo-action') },
  ];
  const boxes: Array<{ name: string; box: Box }> = [];
  for (const t of targets) {
    await expect(t.locator).toBeVisible({ timeout: 15_000 });
    const box = await t.locator.boundingBox();
    expect(box, `${t.name} has a bounding box`).not.toBeNull();
    if (box) boxes.push({ name: t.name, box });
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      expect(
        intersects(boxes[i].box, boxes[j].box),
        `${boxes[i].name} overlaps ${boxes[j].name}: ` +
          `${JSON.stringify(boxes[i].box)} vs ${JSON.stringify(boxes[j].box)}`,
      ).toBe(false);
    }
  }
}

async function assertSheetStates(page: Page) {
  // Collapsed: a single ~48px handle row.
  const handle = page.getByRole('button', { name: 'expand studio panel' });
  await expect(handle).toBeVisible();
  const collapsedBox = await settledBox(handle);
  expect(collapsedBox.height).toBeGreaterThanOrEqual(40);
  expect(collapsedBox.height).toBeLessThanOrEqual(56);

  // Expand → the canvas keeps its 220px floor even under the 48dvh sheet.
  // The canvas is measured only after its box stops moving (sheet height
  // transition + the renderer's resize both settled).
  await handle.click();
  await expect(page.getByRole('button', { name: 'collapse panel' })).toBeVisible();
  const canvasBox = await settledBox(page.locator('canvas').first());
  expect(canvasBox.height).toBeGreaterThanOrEqual(220);

  // Collapse again → back to the single handle row.
  await page.getByRole('button', { name: 'collapse panel' }).click();
  await expect(handle).toBeVisible();
}

for (const vp of [
  { width: 390, height: 844 },
  { width: 320, height: 568 },
]) {
  test.describe(`${vp.width}×${vp.height}`, () => {
    test.use({ viewport: vp, hasTouch: true });

    test('no overlapping studio overlays', async ({ freshPage: page }) => {
      await createAccount(page);
      await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
      await assertNoOverlaps(page);
    });

    test('sheet expand/collapse respects the canvas floor', async ({ freshPage: page }) => {
      await createAccount(page);
      await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
      await assertSheetStates(page);
    });
  });
}
