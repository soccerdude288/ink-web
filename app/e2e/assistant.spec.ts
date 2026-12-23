import { test, expect, createAccount } from './fixtures';
import type { Page, Route } from '@playwright/test';

// Conversational design assistant, end-to-end. It lives EMBEDDED in the pieces
// screen's create panel now (chat lane of the chat|form pill) — there is no
// separate modal. The TEXT brain (/api/chat) needs OpenAI, which the hermetic
// e2e env deliberately omits, so we MOCK two things:
//   - /api/health → chat:true, so the chat lane renders (keyless servers
//     default to the form lane otherwise — that fallback has its own test below)
//   - /api/chat   → deterministic responses
// and let the rest of the loop run for real: the client orchestration, the
// editable spec card, the actual image generation (placeholder provider) and
// the refine path (placeholder edits).
//
// The chat mock branches on the transcript so one handler serves the whole flow:
//   - user asks for a wolf            -> propose a generate spec
//   - a system note ("images shown")  -> a plain reaction message
//   - user asks to make one "bolder"  -> propose a refine on image 1
type WireMsg = { role: string; content: string };

const SPEC = {
  userPrompt: 'a fine line wolf',
  style: 'Fine line',
  subject: 'animal',
  motifs: ['wolf'],
  composition: 'centered',
  tone: 'neutral',
  sizeKey: 'standard',
  fill: 'outline+greywash',
  variants: 2,
  summary: 'a fine-line wolf, ~9x11cm, 2 variants',
};

async function mockChat(route: Route) {
  const body = route.request().postDataJSON() as { messages?: WireMsg[] };
  const msgs = body.messages ?? [];
  const last = msgs[msgs.length - 1] ?? { role: '', content: '' };
  const text = last.content ?? '';

  let payload: unknown;
  if (last.role === 'system') {
    // Post-generation / post-refine reaction.
    payload = { kind: 'message', text: 'Here are your variants — tell me what to change.' };
  } else if (last.role === 'user' && /attached photo/i.test(text)) {
    // The user attached a photo → propose converting it (transform_upload).
    payload = {
      kind: 'transform',
      text: 'I can turn that photo into a tattoo.',
      args: {
        style: 'Blackwork',
        subject: 'animal',
        sizeKey: 'standard',
        summary: 'convert your photo into a blackwork tattoo',
      },
    };
  } else if (last.role === 'user' && /bold|refine|change|edit/i.test(text)) {
    payload = {
      kind: 'refine',
      text: 'Making image 1 bolder.',
      args: { instruction: 'make the linework bolder', target: '1', summary: 'bolder linework on image 1' },
    };
  } else {
    payload = { kind: 'generate', text: SPEC.summary, args: SPEC };
  }
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  });
}

/** Make the keyless e2e server LOOK chat-capable so the chat lane renders.
 *  Everything else in the health payload matches the real server. */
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

/** Open the create panel on the chat lane (the segment carries the
 *  'open-assistant' testid) and wait for the embedded conversation. */
async function openChatLane(page: Page) {
  await page.goto('/#/flash');
  const chatTab = page.getByTestId('open-assistant');
  await expect(chatTab).toBeVisible({ timeout: 15_000 });
  await chatTab.click();
  const convo = page.getByTestId('assistant-modal');
  await expect(convo).toBeVisible();
  return convo;
}

test('design assistant: chat → confirm spec → generate → refine, all inline', async ({
  freshPage: page,
}) => {
  // Mock the brain + health before anything can call them.
  await mockChatCapableHealth(page);
  await createAccount(page);
  await page.route('**/api/chat', mockChat);

  const modal = await openChatLane(page);
  // The greeting is seeded client-side (no API call).
  await expect(modal.getByText(/what kind of tattoo/i)).toBeVisible();

  // Send the first message → mock returns a generate proposal → spec card shows.
  await page.getByTestId('assistant-composer').fill('a fine line wolf for my forearm, 2 variations');
  await page.getByTestId('assistant-send').click();

  await expect(modal.getByText('generation spec')).toBeVisible({ timeout: 15_000 });
  const generateBtn = page.getByTestId('assistant-generate');
  await expect(generateBtn).toBeVisible();
  // The proposed spec is reflected in the editable card.
  await expect(modal.getByText(/a fine line wolf/i).first()).toBeVisible();

  // Confirm → real placeholder generation runs → two variant images render and
  // the assistant reacts (second /api/chat call, mocked to a message).
  await generateBtn.click();
  await expect(modal.locator('img')).toHaveCount(2, { timeout: 30_000 });
  await expect(modal.getByText(/here are your variants/i)).toBeVisible({ timeout: 15_000 });

  // Tap a variant to view it full-screen, then close the lightbox.
  await page.getByTestId('zoom-variant').first().click();
  await expect(page.getByTestId('flash-lightbox')).toBeVisible();
  await page.getByTestId('lightbox-close').click();
  await expect(page.getByTestId('flash-lightbox')).toBeHidden();

  // Generated variants auto-save to the library (like a direct generation): the
  // grid beside the panel now shows two pieces.
  await expect(page.getByText(/pieces · 2/)).toBeVisible({ timeout: 15_000 });

  // Ask to refine image 1 → mock returns a refine proposal → refine card shows.
  await page.getByTestId('assistant-composer').fill('make number 1 bolder');
  await page.getByTestId('assistant-send').click();
  await expect(modal.getByText(/refine image #1/i)).toBeVisible({ timeout: 15_000 });

  // Apply the change → real placeholder edit runs → a third image appears.
  await page.getByRole('button', { name: /apply change/i }).click();
  await expect(modal.locator('img')).toHaveCount(3, { timeout: 30_000 });

  // Refine results are NOT auto-saved to the library (the user saves them
  // explicitly), so the count is still two.
  await expect(page.getByText(/pieces · 2/)).toBeVisible();
});

test('design assistant: convert an uploaded photo into a tattoo', async ({ freshPage: page }) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  await page.route('**/api/chat', mockChat);
  // /api/describe needs OpenAI (omitted in e2e) — the client falls back, but mock
  // it for determinism so the attach turn is clean.
  await page.route('**/api/describe', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ descriptions: ['a photo of a dog'] }),
    }),
  );

  const modal = await openChatLane(page);

  // Attach a photo via the assistant's (hidden) file input → the attach triggers
  // a chat turn → mock returns a transform_upload action → the convert card shows.
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  await modal
    .locator('input[type="file"][accept="image/*"]')
    .setInputFiles({ name: 'dog.png', mimeType: 'image/png', buffer: pngBytes });

  await expect(modal.getByText(/convert photo/i)).toBeVisible({ timeout: 15_000 });
  const convertBtn = page.getByTestId('assistant-transform');
  await expect(convertBtn).toBeVisible();

  // Confirm → the placeholder photo→linework edit runs on the upload → the card
  // settles to "converted" and the result auto-saves to the library.
  await convertBtn.click();
  await expect(modal.getByText(/converted/i)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/pieces · 1/)).toBeVisible({ timeout: 15_000 });
});

test('design assistant: place a generated variant into the studio', async ({ freshPage: page }) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  await page.route('**/api/chat', mockChat);

  const modal = await openChatLane(page);

  await page.getByTestId('assistant-composer').fill('a fine line wolf, 2 variations');
  await page.getByTestId('assistant-send').click();
  await page.getByTestId('assistant-generate').click();
  await expect(modal.locator('img')).toHaveCount(2, { timeout: 30_000 });
  // Wait for the post-generation reaction so the auto-scroll has settled before
  // we click (otherwise the click can race the scroll).
  await expect(modal.getByText(/here are your variants/i)).toBeVisible({ timeout: 15_000 });

  // Drop the first variant onto the studio canvas. Scope to the conversation so
  // we don't match a grid card's place button beside the panel.
  await modal.getByRole('button', { name: /^place/ }).first().click();
  await expect(page.getByText('placed on your arm')).toBeVisible();

  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/fine line/i).first()).toBeVisible();
});

test('chat lane: thread resumes across close/reopen; "new" starts fresh; keyless note', async ({
  freshPage: page,
}) => {
  // Part 1+2 need a chat-capable server; install the mocks first.
  await mockChatCapableHealth(page);
  await createAccount(page);
  await page.route('**/api/chat', mockChat);

  const modal = await openChatLane(page);
  await page.getByTestId('assistant-composer').fill('a fine line wolf, 2 variations');
  await page.getByTestId('assistant-send').click();
  await expect(modal.getByText('generation spec')).toBeVisible({ timeout: 15_000 });

  // Close the create panel and reopen it — the SAME thread resumes (the panel
  // hides rather than unmounting, and the thread id is sticky).
  await page.getByRole('button', { name: 'close create panel' }).click();
  await page.getByRole('button', { name: 'new piece' }).first().click();
  await expect(modal).toBeVisible();
  await expect(modal.getByText('generation spec')).toBeVisible();

  // "new" chip on a non-empty thread asks first (the conversation is real
  // content now), then starts fresh: greeting only, no spec card.
  await page.getByRole('button', { name: 'new', exact: true }).click();
  await expect(page.getByText('start a fresh conversation?')).toBeVisible();
  await page.getByTestId('confirm-ok').click();
  await expect(modal.getByText(/what kind of tattoo/i)).toBeVisible();
  await expect(modal.getByText('generation spec')).toHaveCount(0);

  // The old conversation moved to HISTORY, not the void: the clock icon lists
  // both threads (newest first — the fresh one is row 0), and tapping the old
  // row resumes it, spec card and all.
  await page.getByTestId('chat-history-open').click();
  await expect(page.getByTestId('chat-history-row')).toHaveCount(2);
  await page.getByTestId('chat-history-row').nth(1).click();
  await expect(modal.getByText('generation spec')).toBeVisible();

  // Delete drains history for real (removeThread finally has a caller):
  // dropping the fresh thread (row 0 — newest) leaves just the resumed one.
  await page.getByTestId('chat-history-open').click();
  await page.getByTestId('chat-history-delete').first().click();
  await page.getByTestId('confirm-ok').click();
  await expect(page.getByTestId('chat-history-row')).toHaveCount(1);
});

test('spec card: a hand edit persists to the store and reaches the next turn', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  // First user turn proposes a spec; every later turn is a plain message, so
  // the card stays live while we check nothing reverts it.
  const bodies: { messages?: WireMsg[] }[] = [];
  let n = 0;
  await page.route('**/api/chat', async (route) => {
    bodies.push(route.request().postDataJSON() as { messages?: WireMsg[] });
    const payload =
      n === 0
        ? { kind: 'generate', text: SPEC.summary, args: SPEC }
        : { kind: 'message', text: 'noted — keeping your edits.' };
    n++;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    });
  });

  const modal = await openChatLane(page);
  await page.getByTestId('assistant-composer').fill('a fine line wolf, 2 variations');
  await page.getByTestId('assistant-send').click();
  await expect(modal.getByText('generation spec')).toBeVisible({ timeout: 15_000 });

  // Edit the style by hand in the one bottom-sheet editor.
  await page.getByTestId('spec-edit').click();
  await page.getByLabel('style').selectOption('Blackwork');
  await page.getByTestId('spec-editor-done').click();
  // The receipt reflects the edit immediately — it renders the MESSAGE's spec.
  await expect(modal.getByText('Blackwork')).toBeVisible();

  // Next model turn: the wire transcript carries the EDITED spec…
  await page.getByTestId('assistant-composer').fill('sounds good so far');
  await page.getByTestId('assistant-send').click();
  await expect(modal.getByText(/keeping your edits/i)).toBeVisible({ timeout: 15_000 });
  const sys = (bodies[1].messages ?? [])
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
  expect(sys).toContain('style: Blackwork');
  expect(sys).toMatch(/edits they made by hand/i);

  // …and the assistant's reply did not visually revert the card.
  await expect(modal.getByText('Blackwork')).toBeVisible();
  await expect(page.getByTestId('assistant-generate')).toHaveCount(1);
});

test('spec card: a second proposal supersedes the first — one live card ever', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  await page.route('**/api/chat', mockChat); // every user turn proposes a spec

  const modal = await openChatLane(page);
  await page.getByTestId('assistant-composer').fill('a fine line wolf');
  await page.getByTestId('assistant-send').click();
  await expect(page.getByTestId('assistant-generate')).toHaveCount(1, { timeout: 15_000 });

  await page.getByTestId('assistant-composer').fill('hmm, what about a moon instead');
  await page.getByTestId('assistant-send').click();
  // The older card compacts to a receipt; exactly one generate button remains.
  await expect(modal.getByText('· replaced by a newer spec')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('assistant-generate')).toHaveCount(1);
  await expect(modal.getByText('generation spec')).toHaveCount(1);

  // Re-arming the superseded receipt swaps which card is live — never adds one.
  await page.getByTestId('spec-rearm').click();
  await expect(page.getByTestId('assistant-generate')).toHaveCount(1);
  await expect(modal.getByText('· replaced by a newer spec')).toBeVisible();
  await expect(modal.getByText('generation spec')).toHaveCount(1);
});

test('spec card: the model cannot revert a hand edit — variants 4→2 survives a re-proposal', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  // Every user turn proposes a spec with variants: 4 — deliberately including
  // the turns AFTER the user hand-sets 2, reproducing a bug where
  // the model's next propose_spec discarded the edit despite the transcript
  // flagging it authoritative. The client-side merge is what must hold.
  const bodies: { messages?: WireMsg[] }[] = [];
  let n = 0;
  await page.route('**/api/chat', async (route) => {
    bodies.push(route.request().postDataJSON() as { messages?: WireMsg[] });
    const payload = {
      kind: 'generate',
      text: 'a fine line wolf, 4 variants',
      args: {
        ...SPEC,
        variants: 4,
        userPrompt: n === 0 ? 'a fine line wolf' : 'a fine line wolf with a crescent moon',
      },
    };
    n++;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    });
  });

  const modal = await openChatLane(page);
  await page.getByTestId('assistant-composer').fill('a wolf piece for my forearm');
  await page.getByTestId('assistant-send').click();
  await expect(modal.getByText('generation spec')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('assistant-generate')).toHaveText(/generate 4/);

  // Hand-edit variants 4 → 2 in the editor sheet.
  await page.getByTestId('spec-edit').click();
  await page.getByRole('button', { name: 'fewer variants' }).click();
  await page.getByRole('button', { name: 'fewer variants' }).click();
  await page.getByTestId('spec-editor-done').click();
  await expect(page.getByTestId('assistant-generate')).toHaveText(/generate 2/);

  // The next message doesn't mention variants — the model's fresh proposal
  // (variants: 4) must NOT undo the edit, and the override must be legible.
  await page.getByTestId('assistant-composer').fill('add a crescent moon behind it');
  await page.getByTestId('assistant-send').click();
  await expect(modal.getByText('· replaced by a newer spec')).toBeVisible({ timeout: 15_000 });
  // The model's contribution (the new description) lands…
  await expect(modal.getByText(/crescent moon/i).first()).toBeVisible();
  // …but the user's variant count wins, with a receipt saying so.
  await expect(page.getByTestId('assistant-generate')).toHaveText(/generate 2/);
  await expect(page.getByTestId('spec-kept-edits')).toHaveText(/variants 2/);

  // The wire told the model which fields were user-chosen before it proposed.
  const sys = (bodies[1].messages ?? [])
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
  expect(sys).toMatch(/user-edited fields/i);
  expect(sys).toContain('variants: 2');

  // Asking to change the field RELEASES it — "variant" is in the user's
  // message, so the model's value (4) wins and no kept-note renders.
  await page.getByTestId('assistant-composer').fill('actually go back to more variants');
  await page.getByTestId('assistant-send').click();
  await expect(page.getByTestId('assistant-generate')).toHaveText(/generate 4/, {
    timeout: 15_000,
  });
  await expect(page.getByTestId('spec-kept-edits')).toHaveCount(0);
});

test('create panel: a chat↔form flip keeps the composer draft (lanes stay mounted)', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  await page.route('**/api/chat', mockChat);

  await openChatLane(page);
  const composer = page.getByTestId('assistant-composer');
  await composer.fill('half-typed thought about a moth');

  // Flip to the form lane and back — the chat lane hides, never unmounts.
  await page.getByRole('tab', { name: 'form' }).click();
  await expect(composer).toBeHidden();
  await expect(page.getByRole('button', { name: /generate 6/ })).toBeVisible();
  await page.getByTestId('open-assistant').click();
  await expect(composer).toBeVisible();
  await expect(composer).toHaveValue('half-typed thought about a moth');
});

// Sleeve mode (server/assistant.ts: mode 'piece' | 'sleeve', propose_sleeve_plan)
// now HAS a client surface — CreatePanel's chat lane grew a "one piece" /
// "a whole sleeve" toggle, and a sleeve_plan turn renders as PlanCard. What
// this hermetic suite can verify (same mocked-/api/chat approach as the
// specs above — the e2e server is keyless, so a real call 503s) is the CLIENT
// wiring end to end: the mode toggle sends mode:'sleeve', the turn becomes an
// editable plan card, and confirming it saves to sleevePlanStore + blocks it
// out as a placeholder layer on the arm. What it can NOT verify is the sleeve
// system prompt's own judgement (anchor counts, sitting-hour arithmetic,
// theme coverage) — server/assistant.ts's SLEEVE_SYSTEM_PROMPT only runs past
// the env.openaiKey check, so that's exercised by hand against a live key.
test('api: /api/chat threads mode without changing keyless behaviour', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const messages = [{ role: 'user', content: 'help me plan a sleeve' }];

  const piece = await page.request.post('/api/chat', { data: { messages } });
  expect(piece.status()).toBe(503);
  const pieceBody = await piece.json();
  expect(pieceBody.error).toMatch(/OPENAI_API_KEY/i);

  const sleeve = await page.request.post('/api/chat', { data: { messages, mode: 'sleeve' } });
  expect(sleeve.status()).toBe(503);
  expect(await sleeve.json()).toEqual(pieceBody);

  // Malformed/unknown mode values must fall back to 'piece', not 400.
  const bogus = await page.request.post('/api/chat', { data: { messages, mode: 'not-a-mode' } });
  expect(bogus.status()).toBe(503);
  expect(await bogus.json()).toEqual(pieceBody);
});

const SLEEVE_PLAN_ARGS = {
  title: 'Coffee & Pines Half Sleeve',
  concept:
    'A half sleeve built around a coffee branch anchor and a pine ridgeline, tied together with fine botanical linework.',
  flowNotes:
    'The coffee branch anchors the bicep; the ridgeline carries the eye down through the forearm into a wrist band.',
  artDirection: {
    style: 'Fine line',
    fill: 'outline+greywash',
    tone: 'neutral',
    lineWeight: 'fine',
    preamble: 'Consistent fine-line botanical linework, single weight throughout, no shading.',
  },
  pieces: [
    {
      title: 'Coffee branch & cherries',
      motifs: ['coffee branch', 'coffee cherries'],
      subject: 'botanical',
      composition: 'centered',
      role: 'anchor',
      zone: 'outer-bicep',
      widthCm: 12,
      heightCm: 14,
      order: 1,
      sittingIndex: 0,
      estHours: 3,
      flowNote: 'Anchors the upper arm; the branch trails toward the elbow.',
      needsPhoto: false,
    },
    {
      title: 'Pine ridgeline',
      motifs: ['pine ridgeline'],
      subject: 'botanical',
      composition: 'wrapping',
      role: 'support',
      zone: 'upper-outer-forearm',
      widthCm: 9,
      heightCm: 10,
      order: 2,
      sittingIndex: 1,
      estHours: 2,
      flowNote: 'Continues the branch line down toward the wrist.',
      needsPhoto: false,
    },
    {
      title: "Sisters' star",
      motifs: ['five-point star, two points picked out for two sisters'],
      subject: 'geometric',
      composition: 'centered',
      role: 'filler',
      zone: 'wrist-inner',
      widthCm: 4,
      heightCm: 4,
      order: 3,
      sittingIndex: 1,
      estHours: 1,
      flowNote: 'Small filler at the wrist, closes the band.',
      needsPhoto: true,
    },
  ],
  summary:
    'a fine-line half sleeve: coffee branch anchor, pine ridgeline, and a wrist star for two sisters',
};

test('sleeve mode: chat lane can plan a sleeve and block it out on the arm', async ({
  freshPage: page,
}) => {
  await mockChatCapableHealth(page);
  await createAccount(page);
  // Branch on `mode` rather than transcript content — this is the one thing
  // that actually distinguishes a sleeve turn from a piece turn on the wire.
  await page.route('**/api/chat', async (route) => {
    const body = route.request().postDataJSON() as { mode?: string };
    if (body.mode === 'sleeve') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ kind: 'sleeve_plan', text: SLEEVE_PLAN_ARGS.summary, args: SLEEVE_PLAN_ARGS }),
      });
      return;
    }
    await mockChat(route);
  });

  const modal = await openChatLane(page);

  // Default lands on the single-piece conversation (unchanged behaviour) —
  // switching lanes is an explicit act, and it opens a SEPARATE resumable
  // thread rather than repurposing the intake one.
  await expect(modal.getByText(/what kind of tattoo/i)).toBeVisible();
  await page.getByTestId('chat-mode-sleeve').click();
  await expect(modal.getByText(/plan a whole sleeve/i)).toBeVisible();

  await page.getByTestId('assistant-composer').fill('half sleeve, botanical, one wrist piece for my sisters');
  await page.getByTestId('assistant-send').click();

  // The plan renders as an editable card — title, every piece (including the
  // needsPhoto flag on the real-person piece), before anything is saved.
  const planCard = modal.getByTestId('sleeve-plan-card');
  await expect(planCard).toBeVisible({ timeout: 15_000 });
  await expect(planCard.getByText(SLEEVE_PLAN_ARGS.title)).toBeVisible();
  // exact: true — the concept/flowNotes prose above the piece rows mentions
  // "pine ridgeline" in passing, which a substring match would also hit.
  await expect(planCard.getByText('Coffee branch & cherries', { exact: true })).toBeVisible();
  await expect(planCard.getByText('Pine ridgeline', { exact: true })).toBeVisible();
  await expect(planCard.getByText(/flagged for a real photo/i)).toBeVisible();

  // Confirm: saves to sleevePlanStore + blocks the pieces out as placeholder
  // layers (lib/sleeve/blockout.ts) — no image model call, so unlike
  // generate/refine this can't fail on a missing key. Committing NAVIGATES to
  // Studio (the payoff navigates you — the camera arrives facing the
  // blockout); the toast is confirmation only.
  await page.getByTestId('assistant-plan-commit').click();
  await expect(page.getByText('sleeve blocked out on your arm — nothing generated yet')).toBeVisible();

  // The blockout actually landed on the draft: its layer shows up in Studio,
  // labelled with the piece's title (blockout layers have no imageBlobId yet,
  // so layerDisplayName falls back to the name blockout gave it verbatim).
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/coffee branch/i).first()).toBeVisible();

  // The thread survives the jump: reopening the sleeve lane shows the plan
  // card settled into its committed (non-testid) form, same as SpecCard/
  // RefineCard/TransformCard.
  const modal2 = await openChatLane(page);
  await page.getByTestId('chat-mode-sleeve').click();
  await expect(modal2.getByText('✓ blocked out on your arm')).toBeVisible({ timeout: 15_000 });
});

test('keyless server: chat lane shows a friendly note, not a 503', async ({
  freshPage: page,
}) => {
  // NO health mock — the real e2e server is keyless (chat:false), so the form
  // lane is the default and the chat lane degrades to an explanation.
  await createAccount(page);
  await page.goto('/#/flash');
  const chatTab = page.getByTestId('open-assistant');
  await expect(chatTab).toBeVisible({ timeout: 15_000 });
  await chatTab.click();
  await expect(
    page.getByText(/the assistant needs an openai key on the server/i),
  ).toBeVisible();
  // The escape hatch drops back to the quick form.
  await page.getByRole('button', { name: 'quick form' }).click();
  await expect(page.getByRole('button', { name: /generate 6/ })).toBeVisible();
});
