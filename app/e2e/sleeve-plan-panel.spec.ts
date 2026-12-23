import type { Page } from '@playwright/test';
import { test, expect, createAccount, getDraftsState } from './fixtures';

// The sleeve-plan review panel (src/components/SleevePlanPanel.tsx) — the
// take-it-or-leave-it block-out from "plan my sleeve" made editable: drop,
// resize, re-zone, reorder a piece, all re-blocked onto the arm through the
// same applyBlockout the assistant's PlanCard uses. Driven through
// window.__sleevePlanStore / __designStore (exposed in main.tsx) to seed a
// plan directly, same pattern as sleeve-blockout.spec.ts, then through the
// real DOM for the panel's own controls.

type StoreWindow = {
  __designStore?: {
    getState: () => {
      layers: Array<{ id: string; widthCm: number; heightCm: number }>;
      removeLayer: (id: string) => void;
    };
  };
  __sleevePlanStore?: {
    getState: () => {
      plans: Record<
        string,
        { pieces: Array<{ id: string; layerId?: string; widthCm: number; heightCm: number; order: number }> }
      >;
      setPlan: (draftId: string, plan: unknown) => void;
    };
  };
};

/** Two pieces on two non-overlapping, non-nested forearm bands (same zones
 *  sleeve-blockout.spec.ts uses) so both place on the default arm without
 *  shrinking or dodging each other — makes width/height assertions exact. */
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

/**
 * Materialize the plan's FIRST block-out — same call AssistantConversation's
 * onCommitPlan makes right after setPlan in the real app. The panel itself
 * deliberately does NOT do this reactively (see SleevePlanPanel.tsx's module
 * doc: an eager auto-apply raced any other caller using a stale plan
 * reference and duplicated layers), so a seeded-but-never-committed plan
 * would otherwise never get its initial layers — exactly like a real plan
 * never does either, since the assistant always blocks it out before the
 * user ever reaches Studio.
 */
async function applyInitialBlockout(page: Page, plan: unknown): Promise<void> {
  await page.evaluate(async ({ plan }) => {
    const blockout = await import('/src/lib/sleeve/blockout.ts');
    const arm = await import('/src/lib/arm.ts');
    blockout.applyBlockout(plan as never, arm.DEFAULT_ARM);
  }, { plan });
}

async function getLayers(page: Page) {
  return page.evaluate(() => {
    const store = (window as unknown as StoreWindow).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    return JSON.parse(JSON.stringify(store.getState().layers));
  });
}

async function getPieces(page: Page, draftId: string) {
  return page.evaluate((draftId) => {
    const store = (window as unknown as StoreWindow).__sleevePlanStore;
    if (!store) throw new Error('__sleevePlanStore not exposed');
    return JSON.parse(JSON.stringify(store.getState().plans[draftId]?.pieces ?? []));
  }, draftId);
}

test('sleeve plan panel does not render without a plan', async ({ freshPage: page }) => {
  await createAccount(page);
  await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('sleeve-plan-panel')).toHaveCount(0);
});

test('editing a piece size updates its layer on the arm', async ({ freshPage: page }) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);
  await applyInitialBlockout(page, plan);

  await expect(page.getByTestId('sleeve-plan-panel')).toBeVisible();
  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();

  const layersBefore = await getLayers(page);
  expect(layersBefore).toHaveLength(2);

  await page.getByTestId('plan-piece-pc_anchor-width-inc').click();

  const pieces = await getPieces(page, draftId);
  const anchor = pieces.find((p: { id: string }) => p.id === 'pc_anchor')!;
  expect(anchor.widthCm).toBeGreaterThan(6);
  expect(anchor.layerId).toBeTruthy();

  const layersAfter = await getLayers(page);
  const layer = layersAfter.find((l: { id: string }) => l.id === anchor.layerId);
  expect(layer).toBeTruthy();
  expect(layer.widthCm).toBe(anchor.widthCm);
});

test('dropping a piece removes its layer', async ({ freshPage: page }) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);
  await applyInitialBlockout(page, plan);

  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();
  const before = await getPieces(page, draftId);
  const layerId = before.find((p: { id: string }) => p.id === 'pc_anchor')!.layerId;
  expect(layerId).toBeTruthy();
  expect(await getLayers(page)).toHaveLength(2);

  await page.getByTestId('plan-piece-pc_anchor-drop').click();

  await expect(page.getByTestId('plan-piece-pc_anchor')).toHaveCount(0);
  const layersAfter = await getLayers(page);
  expect(layersAfter).toHaveLength(1);
  expect(layersAfter.find((l: { id: string }) => l.id === layerId)).toBeUndefined();

  const piecesAfter = await getPieces(page, draftId);
  expect(piecesAfter.find((p: { id: string }) => p.id === 'pc_anchor')).toBeUndefined();

  // The drop is undoable via the generic toast (toastStore.undo), same
  // pattern the studio's own layer-delete uses.
  await expect(page.getByRole('status')).toBeVisible();
  await page.getByRole('status').getByRole('button', { name: 'undo' }).click();
  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();
  expect(await getLayers(page)).toHaveLength(2);
});

test('reordering a piece persists its new build order', async ({ freshPage: page }) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);
  await applyInitialBlockout(page, plan);
  await expect(page.getByTestId('plan-piece-pc_filler')).toBeVisible();

  const before = await getPieces(page, draftId);
  const anchorBefore = before.find((p: { id: string }) => p.id === 'pc_anchor')!;
  const fillerBefore = before.find((p: { id: string }) => p.id === 'pc_filler')!;
  expect(fillerBefore.order).toBeGreaterThan(anchorBefore.order);

  // pc_filler starts second in build order — move it earlier.
  await page.getByTestId('plan-piece-pc_filler-move-up').click();

  const after = await getPieces(page, draftId);
  const anchorAfter = after.find((p: { id: string }) => p.id === 'pc_anchor')!;
  const fillerAfter = after.find((p: { id: string }) => p.id === 'pc_filler')!;
  expect(fillerAfter.order).toBeLessThan(anchorAfter.order);

  // Persists across a full page reload (it's in the sleevePlanStore, which is
  // persisted + namespaced like every other draft-scoped store).
  await page.reload();
  await expect(page.getByTestId('plan-piece-pc_filler')).toBeVisible();
  const reloaded = await getPieces(page, draftId);
  const anchorReloaded = reloaded.find((p: { id: string }) => p.id === 'pc_anchor')!;
  const fillerReloaded = reloaded.find((p: { id: string }) => p.id === 'pc_filler')!;
  expect(fillerReloaded.order).toBeLessThan(anchorReloaded.order);
});

test('a piece whose block was removed from the arm says so honestly and re-places on demand', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);
  await applyInitialBlockout(page, plan);
  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();

  const before = await getPieces(page, draftId);
  const layerId = before.find((p: { id: string }) => p.id === 'pc_anchor')!.layerId as string;
  expect(layerId).toBeTruthy();

  // Remove the block from the ARM only (what a studio undo / layer delete
  // does) — the plan piece keeps its now-dangling layerId.
  await page.evaluate((layerId) => {
    (window as unknown as StoreWindow).__designStore!.getState().removeLayer(layerId);
  }, layerId);

  // The row tells the truth: removed by the user, NOT the solver's
  // "couldn't be placed" — and offers a re-place affordance.
  const row = page.getByTestId('plan-piece-pc_anchor');
  await expect(row).toContainText('removed from the arm');
  await expect(row).not.toContainText("couldn't be placed");
  const replaceBtn = page.getByTestId('plan-piece-pc_anchor-replace');
  await expect(replaceBtn).toBeVisible();

  // Re-place puts a block back on the arm and clears the removed state.
  await replaceBtn.click();
  await expect(row).not.toContainText('removed from the arm');
  const after = await getPieces(page, draftId);
  const newLayerId = after.find((p: { id: string }) => p.id === 'pc_anchor')!.layerId as string;
  expect(newLayerId).toBeTruthy();
  const layers = await getLayers(page);
  expect(layers.some((l: { id: string }) => l.id === newLayerId)).toBe(true);
});

test('re-zoning a piece into an avoid zone shows a warning', async ({ freshPage: page }) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  const plan = makePlan(draftId);
  await setPlan(page, draftId, plan);
  await applyInitialBlockout(page, plan);
  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();

  await page.getByTestId('plan-piece-pc_anchor-zone').selectOption('wrist-inner');

  const pieces = await getPieces(page, draftId);
  expect(pieces.find((p: { id: string }) => p.id === 'pc_anchor')).toMatchObject({ zone: 'wrist-inner' });

  await expect(page.getByTestId('plan-piece-pc_anchor-zone-warning')).toBeVisible();
});

test('mobile: panel starts collapsed and expands without hiding the canvas', async ({ freshPage: page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  await setPlan(page, draftId, makePlan(draftId));

  // Stage 2 (one studio surface): the plan pane is a TAB of the single
  // StudioSheet. At peek none of it is mounted; raise the sheet, then open
  // the plan tab (`plan-panel-toggle` is retired).
  await expect(page.getByTestId('plan-piece-pc_anchor')).toHaveCount(0);
  await page.getByRole('button', { name: 'expand studio panel' }).click();
  const toggle = page.getByTestId('studio-sheet-tab-plan');
  await expect(toggle).toBeVisible();

  await toggle.click();
  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();
  // The canvas keeps a real amount of room even with the plan panel open —
  // same "arm stays visible while editing" floor the layers/inspector sheet
  // already respects (see studio-mobile-overlays.spec.ts).
  const canvas = await page.locator('canvas').first().boundingBox();
  expect(canvas?.height ?? 0).toBeGreaterThan(150);
});
