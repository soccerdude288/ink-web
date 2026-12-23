import { test, expect, createAccount } from './fixtures';

// Printable artist reference sheet — the export-menu deliverable. The export
// menu now opens a PREVIEW modal (ReferenceSheetModal) and printing happens
// from its "print / save pdf" button, so we test:
//   1. The PURE builder (buildReferenceSheetHtml) in the browser context via a
//      dynamic import — measurements, placed layers, shortlist, and the
//      captured-views page (present with views[], noted when views:null).
//   2. UI: export menu → preview dialog → "print / save pdf" invokes the
//      iframe print path (stubbed — a real dialog would hang headless Chrome).
//   3. Rename a collection from the pieces sidebar.

test('buildReferenceSheetHtml (pure) renders measurements + placed layer', async ({
  freshPage: page,
}) => {
  // Need an unlocked account so the app module graph (which the builder lives
  // in) loads cleanly; the builder itself touches no stores/DOM.
  await createAccount(page);

  const html = await page.evaluate(async () => {
    const mod = await import('/src/lib/referenceSheet.ts');
    const arm = {
      side: 'left' as const,
      units: 'cm' as const,
      circumference: { shoulder: 41, bicep: 34, elbow: 29, forearm: 27, wrist: 16.5 },
      length: { shoulderToElbow: 31, elbowToWrist: 25 },
    };
    const layers = [
      {
        id: 'l1',
        name: 'peony · forearm',
        angleDeg: 70,
        y: 42,
        widthCm: 14,
        heightCm: 12,
        rotation: 0,
        wrapCorrection: 0.6,
        opacity: 1,
        fillMode: 'blackwork' as const,
        locked: false,
        hidden: false,
        swatch: '#e7563a',
        imageBlobId: 'blob-1',
      },
      {
        id: 'l2',
        region: 'back' as const,
        name: 'crane · upper back',
        angleDeg: -30, // xNorm: left of spine
        y: 12,
        widthCm: 22,
        heightCm: 18,
        rotation: 0,
        wrapCorrection: 0.6,
        opacity: 1,
        fillMode: 'greywash' as const,
        locked: false,
        hidden: false,
        swatch: '#6e8fd9',
      },
    ];
    // Placement is DERIVED from the layers (no tile.placed flag anymore):
    // t1 (blob-1) is referenced by layer l1 → placed → excluded from the
    // shortlist; t2 (blob-2, collected, layer-free) is what the shortlist
    // page shows under "sleeve botanicals".
    const tiles = [
      {
        id: 't1',
        imageBlobId: 'blob-1',
        widthCm: 14,
        heightCm: 12,
        swatch: '#e7563a',
        prompt: 'bold peony linework',
        style: 'Fine line',
        favorited: false,
        collectionId: 'colA',
        createdAt: 1,
      },
      {
        id: 't2',
        imageBlobId: 'blob-2',
        widthCm: 10,
        heightCm: 10,
        swatch: '#6e8fd9',
        prompt: 'moth study',
        style: 'Fine line',
        favorited: false,
        collectionId: 'colA',
        createdAt: 2,
      },
    ];
    const collections = [{ id: 'colA', name: 'sleeve botanicals', createdAt: 1 }];
    // A tiny 1x1 png data URL as the resolved image.
    const PNG =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const images: Record<string, string> = { 'blob-1': PNG, 'blob-2': PNG };
    const base = { arm, layers, tiles, collections, images };
    return {
      plain: mod.buildReferenceSheetHtml(base),
      withViews: mod.buildReferenceSheetHtml({
        ...base,
        views: [
          { label: 'front · outer arm', dataUrl: images['blob-1'] },
          { label: 'back panel', dataUrl: images['blob-1'] },
        ],
      }),
      noViews: mod.buildReferenceSheetHtml({ ...base, views: null }),
    };
  });

  // Header + arm context.
  expect(html.plain).toContain('ink. — tattoo reference');
  expect(html.plain).toContain('left arm');

  // Measurements: circumference + a length, in cm.
  expect(html.plain).toContain('shoulder (deltoid)');
  expect(html.plain).toContain('41.0 cm');
  expect(html.plain).toContain('shoulder → elbow');
  expect(html.plain).toContain('total length');
  // 31 + 25 = 56 cm total.
  expect(html.plain).toContain('56.0 cm');

  // Placed layers + their plain-language positions. A layer whose tile is
  // known is titled by the tile's PROMPT (the piece page for l1 reads "bold
  // peony linework"); a tile-less layer falls back to its name (l2).
  expect(html.plain).toContain('piece 1 of 2');
  expect(html.plain).toContain('crane · upper back');
  expect(html.plain).toMatch(/arm — near the/);
  expect(html.plain).toMatch(/% around/);
  expect(html.plain).toMatch(/upper back — left of spine/);

  // Shortlist mood-board: the collected-but-UNPLACED t2, grouped by its
  // collection. t1 derives as placed (layer l1 references blob-1) so its
  // prompt appears via the piece page above, not the shortlist.
  expect(html.plain).toContain('sleeve botanicals');
  expect(html.plain).toContain('moth study');
  expect(html.plain).toContain('bold peony linework');

  // The resolved image is inlined as a data URL → self-contained.
  expect(html.plain).toContain('data:image/png;base64,');

  // Non-default arm → no default-mannequin warning.
  expect(html.plain).not.toContain('default mannequin');

  // No captures attempted → no views page, no unavailable note.
  expect(html.plain).not.toContain('placement · 3d views');
  expect(html.plain).not.toContain('3d views unavailable');

  // views[] → the captured-views page renders with captions (grid + wide back
  // panel cell).
  expect(html.withViews).toContain('placement · 3d views');
  expect(html.withViews).toContain('front · outer arm');
  expect(html.withViews).toContain('back panel');

  // views:null (attempted, unavailable) → honest cover note, no views page.
  expect(html.noViews).toContain('3d views unavailable on this device');
  expect(html.noViews).not.toContain('placement · 3d views');
});

test('buildReferenceSheetHtml flags default measurements + empty project', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const html = await page.evaluate(async () => {
    const mod = await import('/src/lib/referenceSheet.ts');
    const arm = await import('/src/lib/arm.ts');
    return mod.buildReferenceSheetHtml({
      arm: arm.DEFAULT_ARM,
      layers: [],
      tiles: [],
      collections: [],
      images: {},
    });
  });
  // Honest default-measurement note shows.
  expect(html).toContain('default mannequin');
  // Graceful empty-project copy (still a valid sheet with measurements). The
  // shortlist page is simply omitted when there's nothing to shortlist.
  expect(html).toContain('no pieces placed yet — this sheet documents the arm measurements only.');
  expect(html).not.toContain('<h2>shortlist</h2>');
});

test('export menu → reference sheet preview → print / save pdf triggers print', async ({
  freshPage: page,
}) => {
  await createAccount(page);

  // Record any window.alert (the old 'coming soon' path) so we can assert the
  // item no longer shows it. Stub window.print AND every iframe's
  // contentWindow.print so the preview's print call is observable instead of
  // opening a real OS dialog (which would hang the test).
  const alerts: string[] = [];
  page.on('dialog', async (d) => {
    alerts.push(d.message());
    await d.dismiss();
  });
  await page.addInitScript(() => {
    (window as unknown as { __printCalls: number }).__printCalls = 0;
    const spy = function () {
      (window as unknown as { __printCalls: number }).__printCalls++;
    };
    window.print = spy as typeof window.print;
  });
  // addInitScript only applies to fresh navigations; reload to install it.
  await page.reload();
  await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });

  // Open the export menu and click the reference sheet item → PREVIEW dialog.
  await page.getByRole('button', { name: 'export' }).click();
  const item = page.getByRole('menuitem', { name: 'printable reference sheet' });
  await expect(item).toBeVisible();
  await item.click();

  const dialog = page.getByRole('dialog', { name: 'reference sheet' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'reference sheet' })).toBeVisible();

  // Building the sheet captures 3D views — seconds under SwiftShader. The
  // print button enables once the preview is ready.
  const printBtn = dialog.getByRole('button', { name: 'print / save pdf' });
  await expect(printBtn).toBeEnabled({ timeout: 20_000 });

  // Patch the preview iframe's contentWindow.print once its srcdoc document
  // has actually loaded (a srcdoc navigation swaps the inner Window, which
  // would drop a patch installed any earlier).
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const f = document.querySelector(
            'iframe[title="reference sheet preview"]',
          ) as HTMLIFrameElement | null;
          const doc = f?.contentDocument;
          if (!f || !doc || doc.readyState !== 'complete') return false;
          if (!/tattoo reference/.test(doc.title)) return false; // still about:blank
          const w = f.contentWindow as (Window & { print: () => void }) | null;
          if (!w) return false;
          w.print = () => {
            (window as unknown as { __printCalls: number }).__printCalls++;
          };
          return true;
        }),
      { timeout: 15_000 },
    )
    .toBe(true);
  await printBtn.click();

  // The print path was invoked (iframe.contentWindow.print or window.print).
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __printCalls: number }).__printCalls), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);

  // And NO 'coming soon' alert fired.
  expect(alerts.join('\n')).not.toContain('coming soon');
});

test('rename a collection from the pieces sidebar', async ({ freshPage: page }) => {
  await createAccount(page);

  // The collections sidebar always renders on the pieces screen (desktop).
  await page.goto('/#/library');
  await expect(page.getByTestId('newCollectionInput')).toBeVisible({ timeout: 15_000 });

  // Create a collection.
  await page.getByTestId('newCollectionInput').fill('moth options');
  await page.getByTestId('newCollectionSubmit').click();
  const original = page
    .getByTestId('libraryCollection')
    .filter({ hasText: 'moth options' });
  await expect(original).toBeVisible();

  // Click the pencil affordance for this collection → inline input appears.
  await page.getByRole('button', { name: 'rename collection moth options' }).click();
  const input = page.getByTestId('renameCollectionInput');
  await expect(input).toBeVisible();

  // Replace the name and commit with Enter.
  await input.fill('moth + lantern');
  await input.press('Enter');

  // The renamed collection shows; the old name is gone.
  await expect(
    page.getByTestId('libraryCollection').filter({ hasText: 'moth + lantern' }),
  ).toBeVisible();
  await expect(
    page.getByTestId('libraryCollection').filter({ hasText: 'moth options' }),
  ).toHaveCount(0);

  // Escape cancels: start another rename, type, press Escape → name unchanged.
  await page.getByRole('button', { name: 'rename collection moth + lantern' }).click();
  const input2 = page.getByTestId('renameCollectionInput');
  await input2.fill('SHOULD NOT STICK');
  await input2.press('Escape');
  await expect(
    page.getByTestId('libraryCollection').filter({ hasText: 'moth + lantern' }),
  ).toBeVisible();
});
