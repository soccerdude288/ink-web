import { test, expect, createAccount, getDraftsState } from './fixtures';
import type { Page, Route } from '@playwright/test';

// The sleeve conversation as a conversation ABOUT ONE LIVE DOCUMENT.
//
// The bug this suite pins: buildWireTranscript collapsed a whole sleeve plan to
// the model's own prose summary, so on the second turn the model was asked to
// vary a design it could not see. Live, "Do it again with a fresh design"
// returned a plan whose summary differed by ONE WORD and whose pieces were
// identical. Three mechanisms answer that, and all three are testable HERE
// because the assertion surface is the /api/chat REQUEST BODY — the same trick
// assistant.spec.ts uses (route.request().postDataJSON()), which is what lets
// us test conversation state directly rather than inferring it from the UI:
//
//   1. the live plan is replayed into every transcript, read from the STORE so
//      the user's own panel edits are visible to the model,
//   2. revise_sleeve_plan edits pieces by number instead of re-rolling,
//   3. a code-side novelty gate rejects a re-skin of the live plan and retries
//      exactly once.
//
// e2e/assistant.spec.ts must stay green untouched — buildWireTranscript's
// options bag is opt-in precisely so piece mode's wire body is byte-identical.

type WireMsg = { role: string; content: string };
type ChatBody = { messages?: WireMsg[]; mode?: string };

type StoreWindow = {
  __sleevePlanStore?: {
    getState: () => {
      plans: Record<
        string,
        {
          id: string;
          pieces: Array<{
            id: string;
            title: string;
            layerId?: string;
            widthCm: number;
            heightCm: number;
          }>;
        }
      >;
    };
  };
};

const ART_DIRECTION = {
  style: 'Neo-trad',
  fill: 'outline+greywash',
  tone: 'masculine',
  lineWeight: 'bold',
  preamble: 'Heavy neo-traditional outlines, deep greywash, one consistent weight throughout.',
};

/** The reported script's plan: neo-trad, flowers and skulls. */
const PLAN_A = {
  title: 'Skulls & Peonies Half Sleeve',
  concept: 'A neo-traditional half sleeve built around a skull-and-peony anchor.',
  flowNotes: 'The bicep anchor hands off to the forearm through a vine connector.',
  artDirection: ART_DIRECTION,
  pieces: [
    {
      title: 'Skull & peonies',
      prompt: 'a horned skull cradled in open peony blooms',
      motifs: ['skull', 'peonies'],
      subject: 'object',
      composition: 'centered',
      role: 'anchor',
      zone: 'outer-bicep',
      // Inside the zone's ~9.8cm arc cap on the default arm — commit-time
      // blockout must not fit-shrink it (the write-back would then honestly
      // change the plan cm, and this spec pins exact round-tripped sizes).
      widthCm: 9,
      heightCm: 16,
      order: 1,
      estHours: 4,
      flowNote: 'Anchors the upper arm; petals trail toward the elbow.',
      needsPhoto: false,
    },
    {
      title: 'Vine connector',
      prompt: 'a trailing thorned vine with two half-open buds',
      motifs: ['thorned vine', 'buds'],
      subject: 'botanical',
      composition: 'wrapping',
      role: 'connector',
      zone: 'elbow-outer',
      widthCm: 6,
      heightCm: 7,
      order: 2,
      estHours: 2,
      flowNote: 'Trails from the Skull & peonies anchor above into the Dagger rose below.',
      needsPhoto: false,
    },
    {
      title: 'Dagger & rose',
      prompt: 'a dagger crossing a full-bloom rose, banner beneath',
      motifs: ['dagger', 'rose'],
      subject: 'object',
      composition: 'centered',
      role: 'support',
      zone: 'upper-outer-forearm',
      // Inside the band's ~10.1cm height — same no-fit-shrink reasoning as
      // the anchor above.
      widthCm: 8,
      heightCm: 10,
      order: 3,
      estHours: 3,
      flowNote: 'Echoes the anchor at a smaller scale down the forearm.',
      needsPhoto: false,
    },
  ],
  summary:
    'A neo-traditional half sleeve featuring bold floral and skull motifs, flowing from the outer bicep to the wrist.',
};

/** Genuinely different: different subjects, different zones, different style. */
const PLAN_B = {
  title: 'Tide & Heron Half Sleeve',
  concept: 'A fine-line half sleeve about water — a heron, a breaking wave, a compass.',
  flowNotes: 'The heron reads first; the wave carries the eye inward and down.',
  artDirection: {
    style: 'Fine line',
    fill: 'outline',
    tone: 'neutral',
    lineWeight: 'fine',
    preamble: 'Single-weight fine linework, generous negative space, no shading anywhere.',
  },
  pieces: [
    {
      title: 'Standing heron',
      prompt: 'a heron standing in shallow reeds, wings folded',
      motifs: ['heron', 'reeds'],
      subject: 'animal',
      composition: 'centered',
      role: 'anchor',
      zone: 'inner-bicep',
      // Inside the ~9.8cm arc cap, like PLAN_A's anchor.
      widthCm: 9,
      heightCm: 14,
      order: 1,
      estHours: 4,
      flowNote: 'Anchors the inner arm where the skin is flattest.',
      needsPhoto: false,
    },
    {
      title: 'Breaking wave',
      prompt: 'a curling wave crest with fine spray lines',
      motifs: ['wave', 'spray'],
      subject: 'object',
      composition: 'wrapping',
      role: 'support',
      zone: 'lower-inner-forearm',
      widthCm: 7,
      heightCm: 9,
      order: 2,
      estHours: 2,
      flowNote: 'Carries the eye from the Standing heron above toward the wrist.',
      needsPhoto: false,
    },
  ],
  summary: 'a fine-line half sleeve about water: a heron, a wave and a compass rose',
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

/** Open the create panel, switch to the sleeve conversation. */
async function openSleeveLane(page: Page) {
  await page.goto('/#/flash');
  const chatTab = page.getByTestId('open-assistant');
  await expect(chatTab).toBeVisible({ timeout: 15_000 });
  await chatTab.click();
  await page.getByTestId('chat-mode-sleeve').click();
  const convo = page.getByTestId('assistant-modal');
  await expect(convo).toBeVisible();
  await expect(convo.getByText(/plan a whole sleeve/i)).toBeVisible();
  return convo;
}

/** Install a chat mock that records every request body and answers from a
 *  caller-supplied queue of payloads (the last one repeats). */
async function mockChatQueue(page: Page, payloads: unknown[]) {
  const bodies: ChatBody[] = [];
  let n = 0;
  await page.route('**/api/chat', async (route: Route) => {
    bodies.push(route.request().postDataJSON() as ChatBody);
    const payload = payloads[Math.min(n, payloads.length - 1)];
    n++;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    });
  });
  return bodies;
}

const planTurn = (args: unknown) => ({ kind: 'sleeve_plan', text: 'here you go', args });

/** Every system entry in a recorded request, joined — the digest lands as one. */
function systemText(body: ChatBody): string {
  return (body.messages ?? [])
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
}

async function proposeAndCommit(page: Page) {
  await page.getByTestId('assistant-composer').fill("Let's do neo trad. I like flowers, skulls, etc");
  await page.getByTestId('assistant-send').click();
  await expect(page.getByTestId('sleeve-plan-card')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('assistant-plan-commit').click();
  // The payoff navigates you: commit closes the chat and lands
  // in Studio framed on the blockout. Follow the user there, then come back
  // to the conversation the way they would.
  await expect(page).toHaveURL(/#\/studio/, { timeout: 15_000 });
  await reopenSleeveLane(page);
  await expect(page.getByText('✓ blocked out on your arm')).toBeVisible({ timeout: 15_000 });
}

/** Return to the sleeve conversation after commit navigated away. */
async function reopenSleeveLane(page: Page) {
  await page.goto('/#/flash');
  const chatTab = page.getByTestId('open-assistant');
  await expect(chatTab).toBeVisible({ timeout: 15_000 });
  await chatTab.click();
  await page.getByTestId('chat-mode-sleeve').click();
  await expect(page.getByTestId('assistant-modal')).toBeVisible();
}

async function getPlan(page: Page, draftId: string) {
  return page.evaluate((id) => {
    const store = (window as unknown as StoreWindow).__sleevePlanStore;
    if (!store) throw new Error('__sleevePlanStore not exposed');
    return JSON.parse(JSON.stringify(store.getState().plans[id] ?? null));
  }, draftId);
}

// ---------------------------------------------------------------------------

test('the live plan is replayed into the next turn, piece by piece', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  const bodies = await mockChatQueue(page, [
    planTurn(PLAN_A),
    { kind: 'message', text: 'what would you like to change?' },
  ]);

  await openSleeveLane(page);
  await proposeAndCommit(page);

  await page.getByTestId('assistant-composer').fill('make the shoulder piece bigger');
  await page.getByTestId('assistant-send').click();
  await expect(page.getByText(/what would you like to change/i)).toBeVisible({ timeout: 15_000 });

  expect(bodies).toHaveLength(2);
  const sys = systemText(bodies[1]);
  // Framed as live, not as "a plan I once proposed".
  expect(sys).toMatch(/currently live on the user's arm/i);
  // Every piece, numbered, with the fields a revision decision needs. This is
  // the exact regression: before, the transcript carried the summary sentence
  // and NOTHING else.
  for (const piece of PLAN_A.pieces) {
    expect(sys).toContain(piece.title);
    expect(sys).toContain(piece.zone);
  }
  expect(sys).toContain('#1');
  expect(sys).toContain('#3');
  expect(sys).toContain('9x16cm');
  // The original brief rides along too — SleevePlan.theme used to be
  // permanently '' because nothing populated it.
  expect(sys).toMatch(/Original brief/i);
  expect(sys).toContain('neo trad');
});

test("a piece the user drops in the review panel disappears from the model's view", async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  const bodies = await mockChatQueue(page, [
    planTurn(PLAN_A),
    { kind: 'message', text: 'noted.' },
  ]);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;

  await openSleeveLane(page);
  await proposeAndCommit(page);

  // Drop the connector through the panel's REAL control, in Studio — the store
  // is where that write lands, and the chat message keeps a frozen snapshot
  // that still has it. Replaying the message's copy would describe a plan the
  // user has already changed.
  const plan = await getPlan(page, draftId);
  const connector = plan.pieces.find((p: { title: string }) => p.title === 'Vine connector')!;
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByTestId(`plan-piece-${connector.id}`)).toBeVisible({ timeout: 15_000 });
  await page.getByTestId(`plan-piece-${connector.id}-drop`).click();
  await expect(page.getByTestId(`plan-piece-${connector.id}`)).toHaveCount(0);

  await openSleeveLane(page);
  await page.getByTestId('assistant-composer').fill('what have we got now?');
  await page.getByTestId('assistant-send').click();
  await expect(page.getByText('noted.')).toBeVisible({ timeout: 15_000 });

  const sys = systemText(bodies[bodies.length - 1]);
  expect(sys).toContain('Skull & peonies');
  expect(sys).toContain('Dagger & rose');
  expect(sys).not.toContain('Vine connector');
  // And the survivors renumber contiguously — refs the model is handed must
  // always be 1..N or revise_sleeve_plan addresses the wrong piece.
  expect(sys).toContain('#1');
  expect(sys).toContain('#2');
  expect(sys).not.toContain('#3');
});

test('a revision edits one piece by number and keeps every other piece intact', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  await mockChatQueue(page, [
    planTurn(PLAN_A),
    {
      kind: 'plan_revision',
      text: 'made it bigger.',
      args: {
        // Bigger, but still inside outer-bicep's ~9.8cm arc cap / 19.8cm band
        // — the commit-time blockout must place it EXACTLY as asked, so the
        // one-truth write-back leaves these numbers alone.
        summary: 'the skull & peonies piece goes up to 9.5x18',
        edits: [{ op: 'update', ref: 1, widthCm: 9.5, heightCm: 18 }],
      },
    },
  ]);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;

  await openSleeveLane(page);
  await proposeAndCommit(page);

  const before = await getPlan(page, draftId);
  const anchorBefore = before.pieces.find((p: { title: string }) => p.title === 'Skull & peonies')!;
  expect(anchorBefore.layerId).toBeTruthy();

  await page.getByTestId('assistant-composer').fill('make the shoulder piece bigger');
  await page.getByTestId('assistant-send').click();

  // The revision card leads with what changed, not with ten unchanged rows.
  const summary = page.getByTestId('plan-edit-summary');
  await expect(summary).toBeVisible({ timeout: 15_000 });
  await expect(summary).toContainText('1 change');
  await expect(summary).toContainText('Skull & peonies');

  await page.getByRole('button', { name: /apply to my arm/i }).click();
  // Applying a revision is a commit too — it lands you in Studio.
  await expect(page).toHaveURL(/#\/studio/, { timeout: 15_000 });
  await reopenSleeveLane(page);
  await expect(page.getByText('✓ blocked out on your arm')).toBeVisible({ timeout: 15_000 });

  const after = await getPlan(page, draftId);
  const anchorAfter = after.pieces.find((p: { title: string }) => p.title === 'Skull & peonies')!;
  // THE guarantee a re-propose can never make: the piece is the SAME piece.
  // A fresh proposal mints new ids and throws away tileId/layerId/photoBlobId.
  expect(anchorAfter.id).toBe(anchorBefore.id);
  expect(anchorAfter.layerId).toBe(anchorBefore.layerId);
  expect(anchorAfter.widthCm).toBe(9.5);
  expect(anchorAfter.heightCm).toBe(18);
  // Untouched pieces stay untouched, ids and all.
  expect(after.pieces).toHaveLength(before.pieces.length);
  for (const p of before.pieces) {
    if (p.id === anchorBefore.id) continue;
    const same = after.pieces.find((q: { id: string }) => q.id === p.id);
    expect(same).toMatchObject({ widthCm: p.widthCm, heightCm: p.heightCm, title: p.title });
  }
});

test('a near-identical "fresh" plan is rejected in code and retried once', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  const bodies = await mockChatQueue(page, [
    planTurn(PLAN_A),
    // "Do it again with a fresh design" — the live repro: same pieces, a
    // reworded summary. The gate must never let this reach the user.
    planTurn({ ...PLAN_A, summary: 'A neo-traditional half sleeve with bold floral and skull motifs.' }),
    planTurn(PLAN_B),
  ]);

  await openSleeveLane(page);
  await proposeAndCommit(page);
  expect(bodies).toHaveLength(1);

  await page.getByTestId('assistant-composer').fill('Do it again with a fresh design.');
  await page.getByTestId('assistant-send').click();

  // Exactly one card renders, and it's the genuinely different plan.
  const card = page.getByTestId('sleeve-plan-card');
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.getByText(PLAN_B.title)).toBeVisible();
  await expect(page.getByTestId('plan-near-duplicate')).toHaveCount(0);

  // Two calls for that one turn: the rejected proposal and the single retry.
  expect(bodies).toHaveLength(3);
  const retrySys = systemText(bodies[2]);
  expect(retrySys).toMatch(/repeats the live one/i);
  // Named by the numbers, not by adjective — see lib/sleeve/novelty.ts.
  expect(retrySys).toMatch(/\d+ of \d+ motifs and \d+ of \d+ zones are identical/);
});

test('when the retry is ALSO a near-copy, the card ships with an honest banner', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  const bodies = await mockChatQueue(page, [planTurn(PLAN_A), planTurn(PLAN_A)]);

  await openSleeveLane(page);
  await proposeAndCommit(page);

  await page.getByTestId('assistant-composer').fill('Do it again with a fresh design.');
  await page.getByTestId('assistant-send').click();

  await expect(page.getByTestId('plan-near-duplicate')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('sleeve-plan-card')).toBeVisible();
  // Retry is capped at one — never a third roll.
  expect(bodies).toHaveLength(3);
});

test('a revision with no live plan degrades to a plain message and changes nothing', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  await mockChatQueue(page, [
    {
      kind: 'plan_revision',
      text: 'editing…',
      args: { summary: 'bigger', edits: [{ op: 'update', ref: 2, widthCm: 20 }] },
    },
  ]);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;

  await openSleeveLane(page);
  await page.getByTestId('assistant-composer').fill('make the shoulder piece bigger');
  await page.getByTestId('assistant-send').click();

  await expect(page.getByText(/no sleeve plan on your arm to edit yet/i)).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByTestId('sleeve-plan-card')).toHaveCount(0);
  expect(await getPlan(page, draftId)).toBeNull();
});

test('committing a second plan stops the first card claiming the arm', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  await mockChatQueue(page, [planTurn(PLAN_A), planTurn(PLAN_B)]);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;

  await openSleeveLane(page);
  await proposeAndCommit(page);
  const first = await getPlan(page, draftId);
  const firstLayerIds = first.pieces.map((p: { layerId?: string }) => p.layerId).filter(Boolean);
  expect(firstLayerIds.length).toBeGreaterThan(0);

  await page.getByTestId('assistant-composer').fill('something completely different please');
  await page.getByTestId('assistant-send').click();
  await expect(page.getByTestId('sleeve-plan-card')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('assistant-plan-commit').click();

  // Commit navigates to Studio; the teardown honesty now rides the toast.
  // The orphaned blocks came down rather than staying on the arm as
  // obstacles for the new plan (clearBlockout had zero production callers).
  await expect(page).toHaveURL(/#\/studio/, { timeout: 15_000 });
  await expect(page.getByText(/replaced \d+ blocks?/)).toBeVisible({ timeout: 15_000 });

  // The superseded card stops saying "✓ blocked out on your arm" — it wasn't,
  // any more, and it said so for as long as the thread lived.
  await reopenSleeveLane(page);
  await expect(page.getByText('· replaced by a newer plan')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('✓ blocked out on your arm')).toHaveCount(1);
});

// --- pure functions ---------------------------------------------------------

test('planDigest / novelty / revise: the pure pieces behave', async ({ freshPage: page }) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const digest = await import('/src/lib/sleeve/planDigest.ts');
    const novelty = await import('/src/lib/sleeve/novelty.ts');
    const revise = await import('/src/lib/sleeve/revise.ts');
    const types = await import('/src/lib/sleeve/types.ts');

    const mk = (raw: unknown) => types.coerceSleevePlan(raw, 'draft_1');
    const a = mk({
      artDirection: { style: 'Neo-trad' },
      pieces: [
        { id: 'p1', title: 'Skull & peonies', role: 'anchor', zone: 'outer-bicep', motifs: ['skull', 'peonies'], widthCm: 12, heightCm: 16, order: 0, estHours: 4 },
        { id: 'p2', title: 'Dagger & rose', role: 'support', zone: 'upper-outer-forearm', motifs: ['dagger', 'rose'], widthCm: 8, heightCm: 11, order: 1, estHours: 3 },
      ],
    });
    const disjoint = mk({
      artDirection: { style: 'Fine line' },
      pieces: [
        { id: 'q1', title: 'Standing heron', role: 'anchor', zone: 'inner-bicep', motifs: ['heron', 'reeds'], widthCm: 10, heightCm: 15, order: 0, estHours: 4 },
        { id: 'q2', title: 'Breaking wave', role: 'support', zone: 'lower-inner-forearm', motifs: ['wave', 'spray'], widthCm: 7, heightCm: 9, order: 1, estHours: 2 },
      ],
    });

    const withArt = { ...a, pieces: a.pieces.map((p, i) => (i === 0 ? { ...p, tileId: 't1', layerId: 'l1' } : p)) };
    const edited = revise.applyPlanEdits(withArt, [{ op: 'update', ref: 1, widthCm: 18, heightCm: 22 }]);
    const badRef = revise.applyPlanEdits(a, [{ op: 'update', ref: 11, widthCm: 30 }]);
    const dropped = revise.applyPlanEdits(a, [{ op: 'drop', ref: 1 }]);

    return {
      stable: digest.serializePlanForModel(a) === digest.serializePlanForModel(a),
      digest: digest.serializePlanForModel(a),
      refTitle: digest.pieceByRef(a, 2)?.title ?? null,
      refOutOfRange: digest.pieceByRef(a, 9),
      selfSimilarity: novelty.planNovelty(a, a).similarity,
      disjointSimilarity: novelty.planNovelty(a, disjoint).similarity,
      threshold: novelty.NOVELTY_REJECT_THRESHOLD,
      editedPiece: edited.plan.pieces.find((p) => p.id === 'p1'),
      editedOther: edited.plan.pieces.find((p) => p.id === 'p2'),
      badRefRejected: badRef.rejected,
      badRefWidths: badRef.plan.pieces.map((p) => p.widthCm),
      droppedIds: dropped.plan.pieces.map((p) => p.id),
      droppedOrders: dropped.plan.pieces.map((p) => p.order),
    };
  });

  // The digest feeds an otherwise append-only transcript; reshuffling between
  // turns would read to the model as the plan having changed when it hadn't.
  expect(result.stable).toBe(true);
  expect(result.digest).toContain('#1 [anchor] "Skull & peonies"');
  expect(result.digest).toContain('12x16cm');
  expect(result.refTitle).toBe('Dagger & rose');
  expect(result.refOutOfRange).toBeNull();

  expect(result.selfSimilarity).toBeCloseTo(1, 5);
  expect(result.disjointSimilarity).toBeLessThan(0.2);
  expect(result.selfSimilarity).toBeGreaterThanOrEqual(result.threshold);

  // A patch preserves identity and provenance; only the named fields move.
  expect(result.editedPiece).toMatchObject({
    id: 'p1',
    tileId: 't1',
    layerId: 'l1',
    widthCm: 18,
    heightCm: 22,
  });
  expect(result.editedOther).toMatchObject({ widthCm: 8, heightCm: 11 });

  // An unresolvable ref comes back as rejected rather than patching whatever
  // happened to be at that index.
  expect(result.badRefRejected).toEqual([11]);
  expect(result.badRefWidths).toEqual([12, 8]);

  expect(result.droppedIds).toEqual(['p2']);
  expect(result.droppedOrders).toEqual([0]);
});
