import type { Browser, BrowserContext, Page } from '@playwright/test';
import {
  test,
  expect,
  signIn,
  nextLabel,
  fakeHash,
  uniqueHandle,
  seedLayer,
  getDraftsState,
  createDraftE2E,
  waitForServerState,
} from './fixtures';

// Live collaboration through real browsers: two isolated contexts (owner +
// grantee, DIFFERENT accounts) where the only data path is the server. The
// grantee drives the collab channel (2s conditional GET + debounced If-Match
// PUT); the owner stays on the untouched account channel. Includes the
// draft_main ID COLLISION regression — both accounts own a deterministic
// 'draft_main', and opening the other person's must never contaminate yours.

type Person = { context: BrowserContext; page: Page; ns: string; handle: string };

/** Boot a signed-in person with a claimed handle in an isolated context. */
async function bootPerson(browser: Browser, prefix: string): Promise<Person> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const label = nextLabel();
  const ns = fakeHash(label);
  // Login + claim through the context's cookie jar BEFORE the app boots, so
  // /api/auth/me already carries the handle on first render.
  await page.request.post(`/api/auth/dev?ns=${ns}&name=${encodeURIComponent(label)}`);
  const handle = uniqueHandle(prefix);
  const claim = await page.request.post('/api/handle/claim', { data: { handle } });
  if (!claim.ok()) throw new Error(`claim failed: ${claim.status()}`);
  await signIn(page, label);
  return { context, page, ns, handle };
}

/** Owner shares their draft_main with `granteeHandle` (waits for the draft to
 *  exist server-side first — the share route checks the stored doc). */
async function shareMainDraft(
  owner: Person,
  granteeHandle: string,
  role: 'view' | 'edit',
): Promise<void> {
  await waitForServerState(owner.page, (s) => {
    const drafts = (s ?? {}).drafts as Record<string, unknown> | undefined;
    return Boolean(drafts && drafts['draft_main']);
  });
  const r = await owner.page.request.post('/api/drafts/draft_main/shares', {
    data: { handle: granteeHandle, role },
  });
  if (!r.ok()) throw new Error(`share failed: ${r.status()}`);
}

/** Grantee opens the owner's share from the draft menu ("shared with you"). */
async function openShare(grantee: Person, ownerHandle: string): Promise<void> {
  await grantee.page.getByTestId('draft-menu-trigger').click(); // triggers a shares refresh
  const row = grantee.page.getByRole('menuitem').filter({ hasText: `by @${ownerHandle}` });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.click();
  await expect(grantee.page.getByTestId('shared-by-chip')).toBeVisible({ timeout: 10_000 });
}

/** Names of the layers currently on screen (the design view store). */
async function viewLayerNames(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    (
      window as unknown as {
        __designStore: { getState: () => { layers: Array<{ name: string }> } };
      }
    ).__designStore
      .getState()
      .layers.map((l) => l.name),
  );
}

test('live co-editing on colliding draft_main ids: sync both ways, attribution, zero contamination', async ({
  browser,
}) => {
  test.slow(); // two WebGL contexts + several sync round-trips
  const owner = await bootPerson(browser, 'own');
  const grantee = await bootPerson(browser, 'gra');
  try {
    // Both accounts genuinely own a 'draft_main' — the collision under test.
    await seedLayer(owner.page, { name: 'owners-piece' });
    await seedLayer(grantee.page, { name: 'mine' });
    // Grantee's own doc must be on the server before the share opens, so we
    // can later prove it never changed.
    await waitForServerState(grantee.page, (s) => {
      const drafts = (s ?? {}).drafts as
        | Record<string, { design: { layers: unknown[] } }>
        | undefined;
      return (drafts?.['draft_main']?.design.layers.length ?? 0) === 1;
    });

    await shareMainDraft(owner, grantee.handle, 'edit');
    await openShare(grantee, owner.handle);

    // The shared content replaces the view (pull channel), within a poll tick.
    await expect.poll(() => viewLayerNames(grantee.page), { timeout: 10_000 }).toEqual([
      'owners-piece',
    ]);
    await expect(grantee.page.getByTestId('shared-by-chip')).toContainText(
      `shared by @${owner.handle} · can edit`,
    );

    // CONTAMINATION CHECKS — the grantee's OWN draft_main and account doc are
    // untouched by the foreign draft with the same id.
    const ds = await getDraftsState(grantee.page);
    expect(ds.foreignActive).toMatchObject({
      ownerHandle: owner.handle,
      draftId: 'draft_main',
      role: 'edit',
    });
    expect(ds.drafts['draft_main'].design.layers.map((l) => l.name)).toEqual(['mine']);
    const stored = await grantee.page.evaluate((ns) => {
      return {
        activeRaw: localStorage.getItem(`${ns}:ink.activeDraft`),
        drafts: localStorage.getItem(`${ns}:ink.drafts`),
        legacyDesign: localStorage.getItem(`${ns}:ink.design`),
      };
    }, grantee.ns);
    // The per-device active key uses the collision-proof 'shared:' form…
    expect(stored.activeRaw).toBe(`shared:${owner.handle}/draft_main`);
    // …and neither the drafts cache nor the legacy mirror absorbed foreign content.
    const persisted = JSON.parse(stored.drafts!) as {
      state: { drafts: Record<string, { design: { layers: Array<{ name: string }> } }> };
    };
    expect(persisted.state.drafts['draft_main'].design.layers.map((l) => l.name)).toEqual([
      'mine',
    ]);
    const legacy = JSON.parse(stored.legacyDesign!) as {
      state: { layers: Array<{ name: string }> };
    };
    expect(legacy.state.layers.map((l) => l.name)).toEqual(['mine']);

    // Owner edits → the grantee converges through the 2s collab poll.
    await seedLayer(owner.page, { name: 'owners-second' });
    await expect
      .poll(() => viewLayerNames(grantee.page), { timeout: 10_000 })
      .toEqual(['owners-second', 'owners-piece']); // addLayer prepends (top of stack)

    // Grantee edits → flows to the OWNER's doc (collab PUT + owner account
    // poll), with the edit attributed to the grantee in the owner's header.
    await seedLayer(grantee.page, { name: 'from-grantee' });
    await expect
      .poll(() => viewLayerNames(owner.page), { timeout: 10_000 })
      .toEqual(['from-grantee', 'owners-second', 'owners-piece']);
    await expect(owner.page.getByTestId('last-editor-chip')).toContainText(
      `last edit by @${grantee.handle}`,
    );

    // Closing the share (switching to the OWN draft with the SAME id) restores
    // the grantee's own content.
    await grantee.page.getByTestId('draft-menu-trigger').click();
    await grantee.page.getByTestId('draft-row-draft_main').click();
    await expect.poll(() => viewLayerNames(grantee.page)).toEqual(['mine']);
    const after = await getDraftsState(grantee.page);
    expect(after.foreignActive).toBeNull();
    expect(after.drafts['draft_main'].design.layers.map((l) => l.name)).toEqual(['mine']);

    // And the grantee's SERVER doc still holds only their own layer.
    const granteeServer = await waitForServerState(grantee.page, (s) => Boolean(s));
    const granteeDrafts = granteeServer!.drafts as Record<
      string,
      { design: { layers: Array<{ name: string }> } }
    >;
    expect(granteeDrafts['draft_main'].design.layers.map((l) => l.name)).toEqual(['mine']);
  } finally {
    await owner.context.close();
    await grantee.context.close();
  }
});

test('interleaved pushes inside one debounce window: last push wins, the loser sees the conflict', async ({
  browser,
}) => {
  test.slow();
  const owner = await bootPerson(browser, 'own');
  const grantee = await bootPerson(browser, 'gra');
  try {
    await seedLayer(owner.page, { name: 'seed' });
    await shareMainDraft(owner, grantee.handle, 'edit');
    await openShare(grantee, owner.handle);
    await expect.poll(() => viewLayerNames(grantee.page), { timeout: 10_000 }).toEqual(['seed']);

    // Make the race deterministic: hold the grantee's collab PUT on the wire
    // long enough for the owner's push to land first, so the grantee's
    // If-Match rev is guaranteed stale → 409 → adopt + visible conflict.
    await grantee.page.route('**/api/collab/**', async (route) => {
      if (route.request().method() === 'PUT') {
        await new Promise((r) => setTimeout(r, 2500));
      }
      await route.continue();
    });

    await seedLayer(grantee.page, { name: 'grantee-conflict' });
    await seedLayer(owner.page, { name: 'owner-conflict' });

    // The loser (grantee) renders the conflict, attributed to the winner.
    await expect(grantee.page.getByTestId('sync-indicator')).toContainText(
      /loaded newer changes/,
      { timeout: 15_000 },
    );

    // Both sides converge on the server's serialization (owner's write won).
    await expect
      .poll(() => viewLayerNames(owner.page), { timeout: 15_000 })
      .toEqual(['owner-conflict', 'seed']);
    await expect
      .poll(() => viewLayerNames(grantee.page), { timeout: 15_000 })
      .toEqual(['owner-conflict', 'seed']);
  } finally {
    await owner.context.close();
    await grantee.context.close();
  }
});

test('view role is pure spectate: zero collab PUTs, no add affordances, read-only inspector', async ({
  browser,
}) => {
  test.slow();
  const owner = await bootPerson(browser, 'own');
  const grantee = await bootPerson(browser, 'gra');
  try {
    const layerId = await seedLayer(owner.page, { name: 'look-dont-touch' });
    await shareMainDraft(owner, grantee.handle, 'view');

    // Record every collab PUT the grantee page ever issues.
    const collabPuts: string[] = [];
    grantee.page.on('request', (req) => {
      if (req.method() === 'PUT' && req.url().includes('/api/collab/')) {
        collabPuts.push(req.url());
      }
    });

    await openShare(grantee, owner.handle);
    await expect
      .poll(() => viewLayerNames(grantee.page), { timeout: 10_000 })
      .toEqual(['look-dont-touch']);

    // Read-only chrome: "view only" indicator, no add-piece entry anywhere.
    await expect(grantee.page.getByTestId('sync-indicator')).toHaveText('view only');
    await expect(grantee.page.getByTestId('studio-add-piece')).toHaveCount(0);
    await expect(grantee.page.getByTestId('add-first-piece')).toHaveCount(0);

    // The inspector renders numbers but no mutation surface.
    await grantee.page.evaluate((id) => {
      (
        window as unknown as {
          __designStore: { getState: () => { select: (id: string) => void } };
        }
      ).__designStore
        .getState()
        .select(id);
    }, layerId);
    await expect(grantee.page.getByTestId('inspector-view-only')).toBeVisible();

    // Even a forced store mutation produces NO push (the write-through drops
    // view-role edits): the owner's doc never sees it, and the next remote
    // change snaps the spectator's view back to the truth.
    await seedLayer(grantee.page, { name: 'should-never-stick' });
    await grantee.page.waitForTimeout(1500); // > debounce — a push would have fired
    await expect.poll(() => viewLayerNames(owner.page)).toEqual(['look-dont-touch']);
    await seedLayer(owner.page, { name: 'owner-extra' });
    await expect
      .poll(() => viewLayerNames(grantee.page), { timeout: 10_000 })
      .toEqual(['owner-extra', 'look-dont-touch']);

    // A few poll ticks' worth of settling time, then: zero PUTs, ever.
    await grantee.page.waitForTimeout(3000);
    expect(collabPuts).toEqual([]);
  } finally {
    await owner.context.close();
    await grantee.context.close();
  }
});

test('revoke mid-session: the grantee lands back on their own draft without a crash', async ({
  browser,
}) => {
  test.slow();
  const owner = await bootPerson(browser, 'own');
  const grantee = await bootPerson(browser, 'gra');
  try {
    await seedLayer(owner.page, { name: 'owners-piece' });
    await seedLayer(grantee.page, { name: 'mine' });
    await shareMainDraft(owner, grantee.handle, 'edit');
    await openShare(grantee, owner.handle);
    await expect
      .poll(() => viewLayerNames(grantee.page), { timeout: 10_000 })
      .toEqual(['owners-piece']);

    const revoke = await owner.page.request.delete(
      `/api/drafts/draft_main/shares/${grantee.handle}`,
    );
    expect(revoke.ok()).toBeTruthy();

    // Within a poll tick the grantee is bounced to their own draft — informed,
    // not crashed.
    await expect(
      grantee.page.getByText('your access to this shared draft was removed'),
    ).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => viewLayerNames(grantee.page)).toEqual(['mine']);
    const ds = await getDraftsState(grantee.page);
    expect(ds.foreignActive).toBeNull();
    expect(ds.activeDraftId).toBe('draft_main');
    // The studio is alive and editable again.
    await expect(grantee.page.getByTestId('surface-switch')).toBeVisible();
    await seedLayer(grantee.page, { name: 'still-works' });
    await expect.poll(() => viewLayerNames(grantee.page)).toEqual(['still-works', 'mine']);
  } finally {
    await owner.context.close();
    await grantee.context.close();
  }
});

test('owner deletes the shared draft mid-session: tombstone panel, dismiss returns home', async ({
  browser,
}) => {
  test.slow();
  const owner = await bootPerson(browser, 'own');
  const grantee = await bootPerson(browser, 'gra');
  try {
    await seedLayer(owner.page, { name: 'doomed-piece' });
    await seedLayer(grantee.page, { name: 'mine' });
    await shareMainDraft(owner, grantee.handle, 'edit');
    await openShare(grantee, owner.handle);
    await expect
      .poll(() => viewLayerNames(grantee.page), { timeout: 10_000 })
      .toEqual(['doomed-piece']);

    // The owner needs a second draft (the last one can't be deleted), then
    // deletes the shared one.
    await createDraftE2E(owner.page, { name: 'survivor', side: 'right' });
    await owner.page.evaluate(() => {
      const ok = (
        window as unknown as {
          __draftsStore: { getState: () => { deleteDraft: (id: string) => boolean } };
        }
      ).__draftsStore
        .getState()
        .deleteDraft('draft_main');
      if (!ok) throw new Error('deleteDraft refused');
    });

    // Grantee's next poll gets the tombstone 404 → the panel replaces the studio.
    const panel = grantee.page.getByTestId('shared-tombstone');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel).toContainText(`removed by @${owner.handle}`);

    await grantee.page.getByTestId('shared-tombstone-dismiss').click();
    await expect(panel).toHaveCount(0);
    await expect.poll(() => viewLayerNames(grantee.page)).toEqual(['mine']);
    const ds = await getDraftsState(grantee.page);
    expect(ds.foreignActive).toBeNull();
    // The dismiss also deleted the grant server-side — the share row is gone.
    const rows = (await (await grantee.page.request.get('/api/shares/in')).json()) as unknown[];
    expect(rows).toEqual([]);
  } finally {
    await owner.context.close();
    await grantee.context.close();
  }
});
