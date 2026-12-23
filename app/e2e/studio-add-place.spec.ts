import type { Page } from '@playwright/test';
import { test, expect, createAccount } from './fixtures';

// the in-Studio ADD sheet (loop A): peek '+' →
// library grid → tap tile → the piece lands on the LIVE arm. Two taps, zero
// hash navigations, zero WebGL context loss; the StudioSheet stays at peek
// (selection spring suppressed) so the arm is the payoff surface, and the
// camera-frame request is consumed exactly once.

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

type StoreWindow = {
  __designStore?: {
    getState: () => {
      layers: Array<{ id: string; angleDeg: number; y: number; imageBlobId?: string }>;
      selectedId: string | null;
    };
  };
  __libraryStore?: {
    getState: () => { addTile: (t: object) => void };
  };
  __studioViewStore?: {
    getState: () => {
      frameRequest: { seq: number } | null;
      consumedSeq: number;
      pendingSpot: { angleDeg: number; y: number } | null;
      addOpen: boolean;
    };
  };
  __hashchanges?: number;
};

async function seedTile(page: Page, id: string, sizeCm = 8): Promise<void> {
  await page.evaluate(
    ({ id, sizeCm }) => {
      const w = window as unknown as StoreWindow;
      if (!w.__libraryStore) throw new Error('__libraryStore not exposed');
      w.__libraryStore.getState().addTile({
        id,
        imageBlobId: `missing-${id}`,
        widthCm: sizeCm,
        heightCm: sizeCm,
        swatch: '#e7563a',
        prompt: `piece ${id}`,
        favorited: false,
        createdAt: Date.now(),
      });
    },
    { id, sizeCm },
  );
}

async function armHashCounter(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as StoreWindow;
    w.__hashchanges = 0;
    window.addEventListener('hashchange', () => {
      w.__hashchanges = (w.__hashchanges ?? 0) + 1;
    });
  });
}

test('2-tap place: + → tile → on the arm, selected, no navigation, canvas identity kept, sheet stays at peek', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(400); // let r3f settle its buffer sizing
  await seedTile(page, 'a1');
  await armHashCounter(page);

  // Stamp the canvas so a later read proves identity + constant buffer size.
  const before = await page.evaluate(() => {
    const c = document.querySelector('canvas') as HTMLCanvasElement & { __marked?: boolean };
    c.__marked = true;
    return { w: c.width, h: c.height };
  });

  // Tap 1: the peek row's '+'.
  await page.getByTestId('studio-sheet-add').click();
  await expect(page.getByTestId('studio-add-sheet')).toBeVisible();
  await expect(page.getByTestId('add-piece-grid')).toBeVisible();

  // Tap 2: the tile.
  await page.getByTestId('add-piece-tile-a1').click();
  await expect(page.getByTestId('studio-add-sheet')).toBeHidden();

  // The layer exists and is selected.
  const state = await page.evaluate(() => {
    const s = (window as unknown as StoreWindow).__designStore!.getState();
    return { layers: s.layers, selectedId: s.selectedId };
  });
  expect(state.layers).toHaveLength(1);
  expect(state.selectedId).toBe(state.layers[0].id);

  // Spring suppressed: the sheet never rose over the payoff.
  await expect(page.getByTestId('studio-sheet')).toHaveAttribute('data-snap', 'peek');

  // Zero navigations, same canvas element, same buffer.
  const after = await page.evaluate(() => {
    const w = window as unknown as StoreWindow;
    const c = document.querySelector('canvas') as HTMLCanvasElement & { __marked?: boolean };
    return { hashchanges: w.__hashchanges, marked: c.__marked === true, w: c.width, h: c.height };
  });
  expect(after.hashchanges).toBe(0);
  expect(after.marked).toBe(true);
  expect({ w: after.w, h: after.h }).toEqual(before);

  // The camera-frame request was consumed exactly once (watermark caught up).
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const sv = (window as unknown as StoreWindow).__studioViewStore!.getState();
        return sv.frameRequest ? sv.frameRequest.seq <= sv.consumedSeq : true;
      }),
    )
    .toBe(true);
});

test('unplaced-first ordering, placed chip, and legal duplicates', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  // addTile prepends: seeding old → new leaves 'newer' first in store order.
  await seedTile(page, 'older');
  await seedTile(page, 'newer');

  // Place 'newer' from the grid.
  await page.getByTestId('studio-sheet-add').click();
  await page.getByTestId('add-piece-tile-newer').click();
  await expect(page.getByTestId('studio-add-sheet')).toBeHidden();

  // Reopen: the unplaced tile now sorts first; the placed one wears the chip
  // and remains tappable (duplicates are legal).
  await page.getByTestId('studio-sheet-add').click();
  const tiles = page.getByTestId(/^add-piece-tile-/);
  await expect(tiles.first()).toHaveAttribute('data-testid', 'add-piece-tile-older');
  await expect(
    page.getByTestId('add-piece-tile-newer').getByText('placed'),
  ).toBeVisible();
  await page.getByTestId('add-piece-tile-newer').click();
  await expect(page.getByTestId('studio-add-sheet')).toBeHidden();
  const layerCount = await page.evaluate(
    () => (window as unknown as StoreWindow).__designStore!.getState().layers.length,
  );
  expect(layerCount).toBe(2);
});
