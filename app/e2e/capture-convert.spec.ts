import { test, expect, createAccount } from './fixtures';

// Capture → piece: the post-save action sheet and the convert-and-place path
// (getBlob → photo→linework via the placeholder provider → library tile →
// placed layer → studio). Desktop viewport (suite default 1440×900); the e2e
// server has no OpenAI/fal keys so /api/generate is the deterministic
// placeholder — no external calls.

// Known-good 1×1 PNG (same bytes capture.spec uses): Chrome sniffs File.type
// from content and the Capture handler filters on f.type.startsWith('image/').
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

/** Upload a PNG on the desktop capture screen in the given mode. */
async function uploadInMode(
  page: import('@playwright/test').Page,
  mode: 'existing tats' | 'measure' | 'reference',
) {
  await page.goto('/#/capture');
  const modeGroup = page.getByRole('radiogroup', { name: 'upload mode' });
  await modeGroup.getByRole('button', { name: mode }).click();
  await page.locator('label input[type=file]').first().setInputFiles({
    name: 'tattoo.png',
    mimeType: 'image/png',
    buffer: PNG_1X1,
  });
}

/** Layer snapshot via the exposed store (same channel fixtures.seedLayer uses). */
async function readLayers(
  page: import('@playwright/test').Page,
): Promise<Array<{ imageBlobId: string | null }>> {
  return page.evaluate(() => {
    const store = (
      window as unknown as {
        __designStore?: {
          getState: () => { layers: Array<{ imageBlobId?: string }> };
        };
      }
    ).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    return store.getState().layers.map((l) => ({ imageBlobId: l.imageBlobId ?? null }));
  });
}

test.describe('capture → piece', () => {
  test('convert an existing-tat upload into a placed piece', async ({
    freshPage: page,
  }) => {
    await createAccount(page);
    await uploadInMode(page, 'existing tats');

    // Post-save action row appears under the preview card.
    const makePiece = page.getByTestId('capture-make-piece');
    await expect(makePiece).toBeVisible({ timeout: 15_000 });
    await makePiece.click();

    // convertCaptureToPiece places the tile and jumps to the studio.
    await expect(page).toHaveURL(/#\/studio/, { timeout: 20_000 });
    await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });

    // Exactly one layer, backed by the converted image blob.
    const layers = await readLayers(page);
    expect(layers).toHaveLength(1);
    expect(layers[0].imageBlobId).toBeTruthy();

    // And exactly one library tile.
    await page.goto('/#/pieces');
    await expect(page.getByText(/pieces · 1/)).toBeVisible({ timeout: 15_000 });
  });

  test("'just save it' keeps the capture and places nothing", async ({
    freshPage: page,
  }) => {
    await createAccount(page);
    await uploadInMode(page, 'existing tats');

    await expect(page.getByTestId('capture-make-piece')).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole('button', { name: 'just save it' }).click();

    // Row dismissed, no layers placed, capture still in the saved list.
    await expect(page.getByTestId('capture-make-piece')).toHaveCount(0);
    expect(await readLayers(page)).toHaveLength(0);
    await expect(page.getByText('saved · 1')).toBeVisible();
    await expect(page.getByTestId('capture-thumb')).toHaveCount(1);
  });

  test('measure mode keeps its calibration flow — no action sheet', async ({
    freshPage: page,
  }) => {
    await createAccount(page);
    await uploadInMode(page, 'measure');

    // The calibration overlay auto-opens (capture.spec covers the full flow);
    // the convert affordance must NOT appear for measure uploads.
    await expect(page.getByText('tap one edge of the coin')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId('capture-make-piece')).toHaveCount(0);
  });
});
