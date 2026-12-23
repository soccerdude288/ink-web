import type { Page, Route } from '@playwright/test';
import { test, expect, createAccount, getDraftsState } from './fixtures';

// the sleeve conversation hosted INSIDE the
// Studio bottom sheet (plan tab › chat subview), over the live arm.
//
// What this suite pins:
//   - "plan my sleeve" opens the chat in the sheet (zero handoff, sheet at
//     full) and a FRESH commit's epilogue is frame → list subview at half —
//     with the URL never leaving #/studio (the payoff nav's navigate('studio')
//     is replaced by the host's onPlanCommitted, not just made a no-op).
//   - the required round trip: a mocked REVISION sent from the studio chat
//     host, applied, updates the blockout on the arm while the conversation
//     stays open at its snap — again without a single hash change.
//   - the cross-links: list footer "refine in chat" → chat; the chat's
//     "view plan" banner → list.
//
// The Pieces-drawer path (close + navigate + toast) is the untouched `else`
// branch — e2e/sleeve-chat-state.spec.ts covers it byte-identically.

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

type StoreWindow = {
  __designStore?: {
    getState: () => {
      layers: Array<{ id: string; widthCm: number; heightCm: number }>;
    };
  };
  __sleevePlanStore?: {
    getState: () => {
      plans: Record<
        string,
        { pieces: Array<{ id: string; layerId?: string; widthCm: number; heightCm: number }> }
      >;
      setPlan: (draftId: string, plan: unknown) => void;
    };
  };
  __hashchanges?: number;
};

async function mockChatCapableHealth(page: Page) {
  await page.route('**/api/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        providers: ['placeholder'],
        defaultProvider: 'placeholder',
        chat: true,
      }),
    }),
  );
}

/** Chat mock answering from a queue of payloads (the last one repeats). */
async function mockChatQueue(page: Page, payloads: unknown[]) {
  let n = 0;
  await page.route('**/api/chat', async (route: Route) => {
    const payload = payloads[Math.min(n, payloads.length - 1)];
    n++;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    });
  });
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

async function hashChanges(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as StoreWindow).__hashchanges ?? -1);
}

/** Two pieces on two non-overlapping forearm bands (the sleeve-plan-panel
 *  fixture) so both place on the default arm without shrinking. */
const PROPOSAL_ARGS = {
  title: 'Coffee Botanical Half Sleeve',
  concept: 'A fine-line botanical forearm built around a coffee branch.',
  flowNotes: 'The branch hands off to the mountain range below.',
  artDirection: {
    style: 'Fine line',
    fill: 'outline+greywash',
    tone: 'neutral',
    lineWeight: 'medium',
    preamble: 'cohesive fine-line botanical sleeve',
  },
  pieces: [
    {
      title: 'coffee branch',
      prompt: 'a coffee branch heavy with cherries',
      motifs: ['coffee', 'cherries'],
      subject: 'botanical',
      composition: 'centered',
      role: 'anchor',
      zone: 'upper-outer-forearm',
      widthCm: 6,
      heightCm: 6,
      order: 1,
      estHours: 3,
      flowNote: 'the anchor the forearm builds around',
      needsPhoto: false,
    },
    {
      title: 'mountain range',
      prompt: 'a small geometric mountain range',
      motifs: ['mountain', 'range'],
      subject: 'geometric',
      composition: 'centered',
      role: 'filler',
      zone: 'lower-outer-forearm',
      widthCm: 6,
      heightCm: 6,
      order: 2,
      estHours: 1,
      flowNote: 'closes the negative space below the anchor',
      needsPhoto: false,
    },
  ],
  summary: 'a fine-line botanical forearm: coffee branch anchor plus a mountain filler',
};

/** A pre-seeded plan (same shape sleeve-plan-panel.spec seeds) for the
 *  revision round trip — pc_anchor is ref #1 by order. */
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

async function seedPlanWithBlockout(page: Page, draftId: string): Promise<void> {
  const plan = makePlan(draftId);
  await page.evaluate(
    ({ draftId, plan }) => {
      const store = (window as unknown as StoreWindow).__sleevePlanStore;
      if (!store) throw new Error('__sleevePlanStore not exposed');
      store.getState().setPlan(draftId, plan);
    },
    { draftId, plan },
  );
  // Materialize the first block-out — the same call onCommitPlan makes in the
  // real app (the panel never auto-applies; see SleevePlanPanel's module doc).
  // Suppress the StudioSheet selection spring exactly as the real commit path
  // does: applyBlockout's addLayer auto-selects, and an unsuppressed select
  // would spring the sheet to half/inspector before the test even starts.
  await page.evaluate(async ({ plan }) => {
    const sv = (
      window as unknown as {
        __studioViewStore?: {
          getState: () => { setSuppressSelectionSpring: (v: boolean) => void };
        };
      }
    ).__studioViewStore;
    sv?.getState().setSuppressSelectionSpring(true);
    try {
      const blockout = await import('/src/lib/sleeve/blockout.ts');
      const arm = await import('/src/lib/arm.ts');
      blockout.applyBlockout(plan as never, arm.DEFAULT_ARM);
    } finally {
      sv?.getState().setSuppressSelectionSpring(false);
    }
  }, { plan });
}

/** Raise the sheet and open the plan tab. */
async function openPlanTab(page: Page) {
  await page.getByRole('button', { name: 'expand studio panel' }).click();
  const planTab = page.getByTestId('studio-sheet-tab-plan');
  await expect(planTab).toBeVisible();
  await planTab.click();
}

// ---------------------------------------------------------------------------

test('plan-start opens the in-sheet chat; a fresh commit lands on the list at half — URL never leaves studio', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await mockChatQueue(page, [{ kind: 'sleeve_plan', text: 'here you go', args: PROPOSAL_ARGS }]);
  await createAccount(page);
  await armHashCounter(page);

  // Plan tab → no-plan intro → "plan my sleeve" flips straight to the chat
  // subview (zero handoff) and springs the sheet to full.
  await openPlanTab(page);
  await page.getByTestId('plan-start').click();
  const sheet = page.getByTestId('studio-sheet');
  await expect(sheet).toHaveAttribute('data-snap', 'full');
  const convo = page.getByTestId('assistant-modal');
  await expect(convo).toBeVisible();
  await expect(convo).toHaveAttribute('data-embedded', 'true');

  // Describe the theme → commit the proposed plan.
  await page.getByTestId('assistant-composer').fill('fine line botanical, coffee and mountains');
  await page.getByTestId('assistant-send').click();
  await expect(page.getByTestId('sleeve-plan-card')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('assistant-plan-commit').click();

  // Fresh-commit epilogue: the sheet drops to HALF on the LIST subview — the
  // plan rows are the receipt, the arm fills the top half.
  await expect(sheet).toHaveAttribute('data-snap', 'half', { timeout: 5_000 });
  await expect(page.getByTestId('sleeve-plan-panel')).toBeVisible();
  await expect(page.getByTestId('plan-generate-footer')).toBeVisible();

  // The whole loop happened without a single navigation (the dev login lands
  // on the bare studio route — any hash change would mean we left it).
  expect(await hashChanges(page)).toBe(0);
  expect(page.url()).toMatch(/(\/|#\/studio)$/);
});

test('the round trip: a revision from the studio chat host applies to the arm without leaving studio', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await mockChatQueue(page, [
    {
      kind: 'plan_revision',
      text: 'made it bigger.',
      args: {
        // Sizes that still fit the upper-outer-forearm band AND its ~8.4cm
        // arc cap without the placement solver shrinking them — the layer
        // must end up EXACTLY what the revision asked for (and since the
        // one-truth write-back, the plan piece and the layer must agree
        // exactly either way).
        summary: 'the coffee branch goes up to 8x8',
        edits: [{ op: 'update', ref: 1, widthCm: 8, heightCm: 8 }],
      },
    },
  ]);
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  await seedPlanWithBlockout(page, draftId);
  await armHashCounter(page);

  // Plan tab (list) → the pinned footer's "refine in chat" cross-link. The
  // old ~7-tap Pieces round trip is this one tap; entering via the
  // cross-link keeps the current snap (half).
  await openPlanTab(page);
  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();
  await page.getByTestId('plan-open-chat').click();
  const sheet = page.getByTestId('studio-sheet');
  await expect(sheet).toHaveAttribute('data-snap', 'half');
  await expect(page.getByTestId('assistant-modal')).toBeVisible();
  // The chat knows what's on the arm: the slim plan banner.
  await expect(page.getByTestId('chat-view-plan')).toBeVisible();

  // Send the revision → the diff card → apply.
  await page.getByTestId('assistant-composer').fill('make the coffee branch bigger');
  await page.getByTestId('assistant-send').click();
  const summary = page.getByTestId('plan-edit-summary');
  await expect(summary).toBeVisible({ timeout: 15_000 });
  await expect(summary).toContainText('coffee branch');
  await page.getByRole('button', { name: /apply to my arm/i }).click();

  // Revision epilogue: STAY in the chat at the current snap — a
  // mid-conversation edit must not eject the user. The card settles to its
  // committed receipt right here.
  await expect(page.getByText('✓ blocked out on your arm')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('assistant-modal')).toBeVisible();
  await expect(sheet).toHaveAttribute('data-snap', 'half');

  // The blockout actually updated: plan piece AND its arm layer carry the new
  // size, the piece kept its identity (revise preserves ids/layerIds).
  const state = await page.evaluate((draftId) => {
    const w = window as unknown as StoreWindow;
    const plan = w.__sleevePlanStore!.getState().plans[draftId];
    const layers = w.__designStore!.getState().layers;
    const anchor = plan.pieces.find((p) => p.id === 'pc_anchor')!;
    return {
      widthCm: anchor.widthCm,
      heightCm: anchor.heightCm,
      layer: layers.find((l) => l.id === anchor.layerId) ?? null,
    };
  }, draftId);
  expect(state.widthCm).toBe(8);
  expect(state.heightCm).toBe(8);
  // The re-blocked layer tracked the edit, and the plan piece mirrors the
  // layer EXACTLY — one truth, not a plan quoting one size
  // while the arm draws another.
  expect(state.layer).not.toBeNull();
  expect(state.layer!.widthCm).toBe(state.widthCm);
  expect(state.layer!.heightCm).toBe(state.heightCm);
  expect(state.layer!.widthCm).toBeGreaterThan(6);

  // And the URL never left studio.
  expect(await hashChanges(page)).toBe(0);
  expect(page.url()).toMatch(/(\/|#\/studio)$/);

  // Cross-link back: the banner returns to the plan rows.
  await page.getByTestId('chat-view-plan').click();
  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();
  await expect(page.getByTestId('plan-generate-footer')).toBeVisible();
});
