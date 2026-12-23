import type { Page } from '@playwright/test';
import {
  test,
  expect,
  createAccount,
  signIn,
  nextLabel,
  getDraftsState,
  createDraftE2E,
  waitForServerState,
} from './fixtures';

// sleevePlanStore + its stateSync wiring (src/stores/sleevePlanStore.ts,
// src/lib/sleeve/types.ts, the `plans` section in src/lib/stateSync.ts).
//
// Three things this spec exists to pin down, matching the design constraints:
//   1. coerceSleevePlan never trusts model/wire output — caps piece count,
//      snaps unknown enums to defaults, and never leaves a piece pointing at
//      a sitting that doesn't exist.
//   2. The store's CRUD is generic-patch shaped (like touchDraft /
//      updateMessage elsewhere) and a plan follows its draft when the draft
//      is deleted, rather than lingering as an orphan.
//   3. A plan set on one device is readable from another purely through the
//      existing account-sync pipe (push → GET /api/state), the same "plans"
//      section stateSync.snapshot()/applyState() now carry.

/** Minimal window surface this spec drives directly (dev-only exposure in
 *  main.tsx, same pattern as __draftsStore/__designStore). */
type PlanStoreWindow = {
  __sleevePlanStore?: {
    getState: () => {
      plans: Record<string, unknown>;
      setPlan: (draftId: string, plan: unknown) => void;
      deletePlan: (draftId: string) => void;
      updatePiece: (draftId: string, pieceId: string, patch: Record<string, unknown>) => void;
      removePiece: (draftId: string, pieceId: string) => void;
      updateArtDirection: (draftId: string, patch: Record<string, unknown>) => void;
      updateSitting: (draftId: string, sittingIndex: number, patch: Record<string, unknown>) => void;
    };
  };
  __draftsStore?: {
    getState: () => { deleteDraft: (id: string) => boolean };
  };
};

/** JSON-safe shape of a persisted SleevePlan, as read back through
 *  getPlans() — just the fields these specs assert on, not the full
 *  SleevePlan type (this file intentionally stays decoupled from importing
 *  app source types, same as fixtures.ts's makeLayer/makeDraft). */
type PlanJson = {
  id: string;
  draftId: string;
  theme: string;
  artDirection: { style: string; fill: string; tone: string; lineWeight: string; preamble: string };
  pieces: Array<{
    id: string;
    role: string;
    zone: string;
    status: string;
    tileId?: string;
    widthCm: number;
    heightCm: number;
    sittingIndex: number;
  }>;
  sittings: Array<{ index: number; label: string; estHours: number }>;
};

async function getPlans(page: Page): Promise<Record<string, PlanJson>> {
  return page.evaluate(() => {
    const store = (window as unknown as PlanStoreWindow).__sleevePlanStore;
    if (!store) throw new Error('__sleevePlanStore not exposed');
    // Round-trip through JSON so the result is plain data, not a live proxy.
    return JSON.parse(JSON.stringify(store.getState().plans));
  });
}

async function setPlan(page: Page, draftId: string, plan: unknown): Promise<void> {
  await page.evaluate(
    ({ draftId, plan }) => {
      const store = (window as unknown as PlanStoreWindow).__sleevePlanStore;
      if (!store) throw new Error('__sleevePlanStore not exposed');
      store.getState().setPlan(draftId, plan);
    },
    { draftId, plan },
  );
}

/** A structurally valid plan (bypasses coercion) for CRUD-focused specs —
 *  coercion itself is pinned by its own test below. */
function makePlan(draftId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    id: `plan_${Math.random().toString(36).slice(2, 8)}`,
    draftId,
    theme: 'floral, vines, masculine, coffee, outdoors, sailing',
    artDirection: {
      style: 'Fine line',
      fill: 'outline+greywash',
      tone: 'masculine',
      lineWeight: 'medium',
      preamble: 'cohesive fine-line botanical sleeve, consistent weight throughout',
    },
    pieces: [
      {
        id: 'pc_anchor',
        role: 'anchor',
        zone: 'upper-outer-forearm',
        subject: 'botanical',
        motifs: ['peony'],
        prompt: 'a peony in full bloom',
        widthCm: 12,
        heightCm: 14,
        order: 0,
        sittingIndex: 0,
        estHours: 3,
        status: 'planned',
        flowNote: 'the anchor piece the rest of the forearm builds around',
      },
      {
        id: 'pc_support',
        role: 'support',
        zone: 'wrist-cuff',
        subject: 'botanical',
        motifs: ['ivy'],
        prompt: 'trailing ivy',
        widthCm: 6,
        heightCm: 8,
        order: 1,
        sittingIndex: 1,
        estHours: 1.5,
        status: 'planned',
        flowNote: 'echoes the peony stem down toward the wrist',
      },
    ],
    sittings: [
      { index: 0, label: 'sitting 1 — anchor outline', estHours: 4 },
      { index: 1, label: 'sitting 2 — wrist + touch-ups', estHours: 2 },
    ],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('coerceSleevePlan caps piece count, snaps unknown enums, and never orphans a sittingIndex', async ({
  freshPage: page,
}) => {
  // The pure function touches no store — createAccount just gets the app
  // module graph loaded so the dynamic import below resolves (same reasoning
  // as reference-sheet.spec.ts / sleeve-place.spec.ts).
  await createAccount(page);

  const result = await page.evaluate(async () => {
    const mod = await import('/src/lib/sleeve/types.ts');
    const untrusted = {
      // No `sittings` at all — the planner's tool schema never emits the array,
      // only a per-piece sittingIndex, so coercion has to derive the sittings.
      pieces: Array.from({ length: 15 }, (_, i) => ({
        id: `raw_${i}`,
        role: 'boss', // unknown role
        zone: 'outer-space', // unknown zone
        status: 'vibing', // unknown status
        widthCm: -50, // below the clamp floor
        heightCm: 9999, // above the clamp ceiling
        motifs: Array.from({ length: 10 }, (_, m) => `motif_${m}`), // over the 6 cap
        sittingIndex: 99, // no such sitting once coerced
        needsPhoto: 'yes', // not a real boolean
      })),
      artDirection: {
        style: 'not a real style',
        fill: 'not a real fill',
        tone: 'not a real tone',
        lineWeight: 'not a real weight',
      },
    };
    const plan = mod.coerceSleevePlan(untrusted, 'draft_test');
    return {
      draftId: plan.draftId,
      pieceCount: plan.pieces.length,
      sittingCount: plan.sittings.length,
      firstPiece: plan.pieces[0],
      style: plan.artDirection.style,
      fill: plan.artDirection.fill,
      tone: plan.artDirection.tone,
      lineWeight: plan.artDirection.lineWeight,
      allSittingIndicesValid: plan.pieces.every(
        (p: { sittingIndex: number }) => p.sittingIndex >= 0 && p.sittingIndex < plan.sittings.length,
      ),
      sittingHours: plan.sittings.map((s: { estHours: number }) => s.estHours),
      // Every sitting's stated hours must equal what's actually booked into it.
      sittingHoursMatchPieces: plan.sittings.every(
        (s: { index: number; estHours: number }) =>
          Math.abs(
            s.estHours -
              plan.pieces
                .filter((p: { sittingIndex: number }) => p.sittingIndex === s.index)
                .reduce((sum: number, p: { estHours: number }) => sum + p.estHours, 0),
          ) < 0.05,
      ),
    };
  });

  expect(result.draftId).toBe('draft_test');
  // Capped at 12 even though 15 were offered.
  expect(result.pieceCount).toBe(12);
  // No sittings offered → they're DERIVED from the pieces' estHours rather
  // than everything collapsing into sitting 0. That collapse was a real bug:
  // a live ten-piece plan came back as a single 21.5-hour session, because the
  // model emits sittingIndex but never a sittings array to clamp against.
  expect(result.sittingCount).toBeGreaterThan(1);
  expect(result.allSittingIndicesValid).toBe(true);
  // No session is longer than a human will actually sit for. This is enforced
  // in code, not by asking the model nicely — ten live runs across three
  // different prompt phrasings never got that reliable.
  for (const hours of result.sittingHours) expect(hours).toBeLessThanOrEqual(4.5);
  expect(result.sittingHoursMatchPieces).toBe(true);

  const p = result.firstPiece;
  expect(p.id).toBe('raw_0'); // a valid supplied id is kept, not regenerated
  expect(p.role).toBe('support'); // 'boss' snapped to the default role
  expect(p.zone).toBe('upper-outer-forearm'); // unknown zone snapped to the default
  expect(p.status).toBe('planned'); // unknown status snapped to the default
  expect(p.widthCm).toBeGreaterThanOrEqual(2); // clamped up off the floor
  expect(p.heightCm).toBeLessThanOrEqual(35); // clamped down off the ceiling
  expect(p.motifs.length).toBeLessThanOrEqual(6);
  expect(p.sittingIndex).toBe(0); // only sitting that exists
  expect(p.needsPhoto).toBe(false); // 'yes' is not `true`, coerces to false

  expect(result.style).toBe('Fine line');
  expect(result.fill).toBe('outline+greywash');
  expect(result.tone).toBe('neutral');
  expect(result.lineWeight).toBe('medium');
});

// Composition post-pass (finalizeRoleMix / finalizeSizeVariety /
// finalizeZoneCoverage in src/lib/sleeve/types.ts). Added alongside the
// role-mix/spatial-coverage/size-variety composition work: measured against
// the live model, "keep anchors to a formula" and "cover the whole limb"
// held most of the time on their own but not always — a live run came back
// with 5 anchors out of 10 pieces against a stated cap of 3. Same lesson as
// finalizeSittings above: counting roles against a formula, comparing two
// areas, and checking a zone bucket isn't empty are arithmetic, so they're
// asserted here directly rather than only sampled against the live model.
test('coerceSleevePlan caps anchors, grows undersized anchors, shrinks oversized filler, and spreads pieces across empty zone buckets', async ({
  freshPage: page,
}) => {
  await createAccount(page);

  const result = await page.evaluate(async () => {
    const mod = await import('/src/lib/sleeve/types.ts');

    // 10 pieces, ALL zoned into the upper-arm bucket (deltoid) — a
    // deliberately extreme version of "three pieces stacked in one zone and
    // a bare forearm". 5 of them claim role 'anchor' (cap for 10 pieces is
    // 3), and the anchors are sized SMALLER than the filler/connector pieces
    // (backwards from what a sleeve wants), so both the role cap and the
    // size-variety pass have something to actually correct.
    const untrusted = {
      pieces: [
        { id: 'a1', role: 'anchor', zone: 'deltoid', widthCm: 10, heightCm: 10, order: 0, title: 'a1' },
        { id: 'a2', role: 'anchor', zone: 'deltoid', widthCm: 10, heightCm: 10, order: 1, title: 'a2' },
        { id: 'a3', role: 'anchor', zone: 'deltoid', widthCm: 10, heightCm: 10, order: 2, title: 'a3' },
        { id: 'a4', role: 'anchor', zone: 'deltoid', widthCm: 10, heightCm: 10, order: 3, title: 'a4' },
        { id: 'a5', role: 'anchor', zone: 'deltoid', widthCm: 10, heightCm: 10, order: 4, title: 'a5' },
        { id: 's1', role: 'support', zone: 'deltoid', widthCm: 8, heightCm: 8, order: 5, title: 's1' },
        { id: 's2', role: 'support', zone: 'deltoid', widthCm: 8, heightCm: 8, order: 6, title: 's2' },
        { id: 'f1', role: 'connector', zone: 'deltoid', widthCm: 20, heightCm: 20, order: 7, title: 'f1' },
        { id: 'f2', role: 'filler', zone: 'deltoid', widthCm: 20, heightCm: 20, order: 8, title: 'f2' },
        { id: 'f3', role: 'connector', zone: 'deltoid', widthCm: 20, heightCm: 20, order: 9, title: 'f3' },
      ],
    };

    const plan = mod.coerceSleevePlan(untrusted, 'draft_composition');
    const byId = Object.fromEntries(plan.pieces.map((p: { id: string }) => [p.id, p]));

    // Idempotency: a plan already run through coerceSleevePlan (e.g. read
    // back off a sync pull) must come out byte-identical on a second pass —
    // see this file's "Composition post-pass" header for why that has to
    // hold given coerceSleevePlan runs on every sync poll, not just a fresh
    // model proposal.
    const roundTripped = JSON.parse(JSON.stringify(plan));
    const plan2 = mod.coerceSleevePlan(roundTripped, 'draft_composition');

    return {
      roles: Object.fromEntries(plan.pieces.map((p: { id: string; role: string }) => [p.id, p.role])),
      zones: Object.fromEntries(plan.pieces.map((p: { id: string; zone: string }) => [p.id, p.zone])),
      anchorArea: byId.a1.widthCm * byId.a1.heightCm,
      fillerArea: byId.f2.widthCm * byId.f2.heightCm,
      // Whole-cm-or-half sizes only — never a raw sqrt-ratio float leaking
      // into a spec card.
      anchorWidthIsRounded: Number.isInteger(byId.a1.widthCm * 2),
      piecesSecondPass: plan2.pieces,
      piecesFirstPass: plan.pieces,
    };
  });

  // --- anchor cap: 5 -> capped at 3, earliest by `order` kept ---
  expect(result.roles.a1).toBe('anchor');
  expect(result.roles.a2).toBe('anchor');
  expect(result.roles.a3).toBe('anchor');
  expect(result.roles.a4).toBe('support'); // demoted — over the 10-piece cap of 3
  expect(result.roles.a5).toBe('support'); // demoted — over the 10-piece cap of 3
  expect(result.roles.s1).toBe('support'); // untouched — was never an anchor
  expect(result.roles.f1).toBe('connector'); // untouched — role cap only ever demotes anchors

  // --- size variety: anchors grown, oversized filler/connector shrunk ---
  expect(result.anchorWidthIsRounded).toBe(true);
  expect(result.anchorArea).toBeGreaterThan(100); // grew off its original 10x10
  expect(result.fillerArea).toBeLessThan(400); // shrank off its original 20x20
  // The whole point: an anchor should read as bigger than a filler, not
  // smaller (which is where these two pieces started).
  expect(result.anchorArea).toBeGreaterThan(result.fillerArea);

  // --- zone coverage: donates from the crowded upper-arm bucket into the
  // empty buckets, in bucket order, until it runs out of filler/connector
  // donors (only 3 exist, so the 4th empty bucket — wrist — is left honest
  // rather than raided from an anchor/support piece). ---
  expect(result.zones.f1).toBe('elbow-outer'); // 1st empty bucket: elbow
  expect(result.zones.f2).toBe('upper-outer-forearm'); // 2nd: upper-forearm
  expect(result.zones.f3).toBe('lower-outer-forearm'); // 3rd: lower-forearm
  // No donor left for the 4th (wrist) — every anchor/support piece keeps its
  // original zone rather than being moved to paper over the gap.
  for (const id of ['a1', 'a2', 'a3', 'a4', 'a5', 's1', 's2']) {
    expect(result.zones[id]).toBe('deltoid');
  }

  // --- idempotency ---
  expect(result.piecesSecondPass).toEqual(result.piecesFirstPass);
});

test('setPlan/updatePiece/removePiece/updateArtDirection/updateSitting round-trip through the store', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;

  await setPlan(page, draftId, makePlan(draftId));
  let plans = await getPlans(page);
  expect(plans[draftId].pieces).toHaveLength(2);

  // updatePiece: a generic patch, same shape as draftsStore.touchDraft.
  await page.evaluate(
    ({ draftId }) => {
      const store = (window as unknown as PlanStoreWindow).__sleevePlanStore!;
      store.getState().updatePiece(draftId, 'pc_anchor', { status: 'generated', tileId: 'tile_1' });
    },
    { draftId },
  );
  plans = await getPlans(page);
  const anchor = plans[draftId].pieces.find((p: { id: string }) => p.id === 'pc_anchor');
  expect(anchor.status).toBe('generated');
  expect(anchor.tileId).toBe('tile_1');
  // Untouched sibling piece proves the patch was scoped to one piece.
  const support = plans[draftId].pieces.find((p: { id: string }) => p.id === 'pc_support');
  expect(support.status).toBe('planned');

  // updateArtDirection.
  await page.evaluate(
    ({ draftId }) => {
      const store = (window as unknown as PlanStoreWindow).__sleevePlanStore!;
      store.getState().updateArtDirection(draftId, { preamble: 'new preamble' });
    },
    { draftId },
  );
  plans = await getPlans(page);
  expect(plans[draftId].artDirection.preamble).toBe('new preamble');
  expect(plans[draftId].artDirection.style).toBe('Fine line'); // untouched fields survive

  // updateSitting.
  await page.evaluate(
    ({ draftId }) => {
      const store = (window as unknown as PlanStoreWindow).__sleevePlanStore!;
      store.getState().updateSitting(draftId, 1, { estHours: 5 });
    },
    { draftId },
  );
  plans = await getPlans(page);
  expect(plans[draftId].sittings[1].estHours).toBe(5);
  expect(plans[draftId].sittings[1].label).toBe('sitting 2 — wrist + touch-ups');

  // removePiece: harder delete, distinct from status: 'rejected'.
  await page.evaluate(
    ({ draftId }) => {
      const store = (window as unknown as PlanStoreWindow).__sleevePlanStore!;
      store.getState().removePiece(draftId, 'pc_support');
    },
    { draftId },
  );
  plans = await getPlans(page);
  expect(plans[draftId].pieces.map((p: { id: string }) => p.id)).toEqual(['pc_anchor']);
});

test('deleting a draft cascades to its plan', async ({ freshPage: page }) => {
  await createAccount(page);

  const secondId = await createDraftE2E(page, { name: 'right sleeve', side: 'right' });
  await setPlan(page, secondId, makePlan(secondId));
  let plans = await getPlans(page);
  expect(plans[secondId]).toBeTruthy();

  await page.evaluate((id) => {
    const store = (window as unknown as PlanStoreWindow).__draftsStore;
    if (!store) throw new Error('__draftsStore not exposed');
    const ok = store.getState().deleteDraft(id);
    if (!ok) throw new Error('deleteDraft refused');
  }, secondId);

  plans = await getPlans(page);
  expect(plans[secondId]).toBeUndefined();
});

test('a plan set on one device is readable from another purely through account sync', async ({
  browser,
}) => {
  const label = nextLabel();
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();

  try {
    await signIn(a, label);
    const dsA = await getDraftsState(a);
    const draftId = dsA.activeDraftId!;

    await setPlan(a, draftId, makePlan(draftId));

    // Confirm the push actually landed in the account doc's `plans` section
    // before bringing up a second device — this is the assertion that pins
    // the wire shape stateSync.snapshot()/applyState() now carry.
    const serverState = (await waitForServerState(a, (s) => {
      const plans = s?.plans as Record<string, { pieces?: unknown[] }> | undefined;
      return !!plans?.[draftId]?.pieces && plans[draftId].pieces!.length === 2;
    })) as { plans: Record<string, { draftId: string; pieces: unknown[] }> };
    expect(serverState.plans[draftId].draftId).toBe(draftId);

    // A second, cookie-isolated context signing into the SAME account pulls
    // that state on its own initial hydrate (AuthGate's pullAndApply) — no
    // realtime poll needed to prove the round trip.
    const ctxB = await browser.newContext();
    const b = await ctxB.newPage();
    try {
      await signIn(b, label);
      await expect
        .poll(async () => {
          const plans = await getPlans(b);
          return plans[draftId]?.pieces?.length ?? 0;
        }, { timeout: 15_000 })
        .toBe(2);
      const plansB = await getPlans(b);
      expect(plansB[draftId].theme).toBe(
        'floral, vines, masculine, coffee, outdoors, sailing',
      );
    } finally {
      await ctxB.close();
    }
  } finally {
    await ctxA.close();
  }
});
