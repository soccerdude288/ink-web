import {
  test,
  expect,
  createAccount,
  seedLayer,
  generateSixPieces,
  getDraftsState,
  createDraftE2E,
  switchDraftE2E,
  waitForServerState,
} from './fixtures';

// Multi-draft CRUD + scoping. Every account starts with one deterministic
// 'draft_main' ("left sleeve"); the header's DraftMenu owns create / rename /
// duplicate / delete / switch. Placement, measurements, sessions, and undo are
// all PER-DRAFT — these specs pin each of those seams.

test('new-draft dialog: name/side prefill + measurements carried from the last same-side draft', async ({
  freshPage: page,
}) => {
  await createAccount(page);

  // Give draft 1 (left) a distinctive wrist measurement via the real form.
  await page.goto('/#/measurements');
  const wrist = page.getByLabel('wrist', { exact: false }).first();
  await expect(wrist).toBeVisible({ timeout: 15_000 });
  await wrist.fill('20');
  await expect
    .poll(async () => (await getDraftsState(page)).drafts['draft_main'].arm.circumference.wrist)
    .toBe(20);

  // Open the dialog: name prefilled '{side} sleeve #2' (base name taken), side
  // prefilled from the active draft.
  await page.getByTestId('draft-menu-trigger').click();
  await page.getByTestId('draft-new').click();
  // Scope to the dialog — the measurements screen behind it has its own
  // left/right arm pill group.
  const dialog = page.getByRole('dialog', { name: 'new draft' });
  const nameInput = page.getByTestId('draft-new-name');
  await expect(nameInput).toHaveValue('left sleeve #2');
  await expect(dialog.getByRole('button', { name: 'left arm' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByTestId('draft-new-create').click();

  // Same side → measurements carry over from draft 1.
  let ds = await getDraftsState(page);
  expect(ds.draftOrder).toHaveLength(2);
  const secondId = ds.draftOrder[1];
  expect(ds.activeDraftId).toBe(secondId);
  expect(ds.drafts[secondId].name).toBe('left sleeve #2');
  expect(ds.drafts[secondId].arm.side).toBe('left');
  expect(ds.drafts[secondId].arm.circumference.wrist).toBe(20);
  // A fresh draft, not a duplicate: blank canvas.
  expect(ds.drafts[secondId].design.layers).toHaveLength(0);

  // Different side → no same-side source, so the mannequin defaults apply
  // (and the untouched name prefill follows the side toggle).
  await page.getByTestId('draft-menu-trigger').click();
  await page.getByTestId('draft-new').click();
  await page
    .getByRole('dialog', { name: 'new draft' })
    .getByRole('button', { name: 'right arm' })
    .click();
  await expect(page.getByTestId('draft-new-name')).toHaveValue('right sleeve');
  await page.getByTestId('draft-new-create').click();

  ds = await getDraftsState(page);
  const thirdId = ds.draftOrder[2];
  expect(ds.drafts[thirdId].arm.side).toBe('right');
  expect(ds.drafts[thirdId].arm.circumference.wrist).toBe(17.5);
});

test('rename a draft inline from the menu', async ({ freshPage: page }) => {
  await createAccount(page);

  await page.getByTestId('draft-menu-trigger').click();
  await page.getByRole('button', { name: 'draft actions for left sleeve' }).click();
  await page.getByRole('menuitem', { name: 'rename' }).click();
  const input = page.getByTestId('draft-rename-input');
  await input.fill('summer sleeve');
  await input.press('Enter');

  await expect(page.getByTestId('draft-row-draft_main')).toContainText('summer sleeve');
  const ds = await getDraftsState(page);
  expect(ds.drafts['draft_main'].name).toBe('summer sleeve');
  // The header trigger shows the active draft's new name.
  await expect(page.getByTestId('draft-menu-trigger')).toContainText('summer sleeve');
});

test('duplicate: "{name} copy" with identical layers + session assignments, then independent edits', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const layerId = await seedLayer(page, { name: 'wave piece' });

  // Assign the layer to session 1 through the sessions screen.
  await page.goto('/#/sessions');
  await page.getByRole('button', { name: 'add', exact: true }).first().click();
  await page.getByRole('button', { name: 'wave piece' }).click();
  await expect
    .poll(async () => {
      const ds = await getDraftsState(page);
      return ds.drafts['draft_main'].sessions.sessions[0].layerIds;
    })
    .toEqual([layerId]);

  // Duplicate from the menu (activates the copy).
  await page.getByTestId('draft-menu-trigger').click();
  await page.getByRole('button', { name: 'draft actions for left sleeve' }).click();
  await page.getByRole('menuitem', { name: 'duplicate' }).click();

  const ds = await getDraftsState(page);
  expect(ds.draftOrder).toHaveLength(2);
  const copyId = ds.draftOrder[1];
  expect(ds.activeDraftId).toBe(copyId);
  const original = ds.drafts['draft_main'];
  const copy = ds.drafts[copyId];
  expect(copy.name).toBe('left sleeve copy');
  expect(copy.forkedFrom).toBe('draft_main');
  // Layer + session ids are kept verbatim (all references are intra-draft).
  expect(copy.design.layers).toEqual(original.design.layers);
  expect(copy.sessions.sessions).toEqual(original.sessions.sessions);
  expect(copy.sessions.sessions[0].layerIds).toEqual([layerId]);

  // Edits to the copy don't touch the original.
  await seedLayer(page, { name: 'copy-only piece' });
  const after = await getDraftsState(page);
  expect(after.drafts[copyId].design.layers).toHaveLength(2);
  expect(after.drafts['draft_main'].design.layers).toHaveLength(1);
});

test('delete requires confirm; the last draft can never be deleted', async ({
  freshPage: page,
}) => {
  await createAccount(page);

  // Only one draft → delete is disabled (the guard, not a confirm).
  await page.getByTestId('draft-menu-trigger').click();
  await page.getByRole('button', { name: 'draft actions for left sleeve' }).click();
  await expect(page.getByRole('menuitem', { name: 'delete' })).toBeDisabled();
  await page.keyboard.press('Escape');

  const bId = await createDraftE2E(page, { name: 'doomed', side: 'right' });

  // Two drafts → delete works, behind the confirm dialog.
  await page.getByTestId('draft-menu-trigger').click();
  await page.getByRole('button', { name: 'draft actions for doomed' }).click();
  await page.getByRole('menuitem', { name: 'delete' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('delete "doomed"?');
  await page.getByTestId('confirm-ok').click();

  await expect(page.getByTestId(`draft-row-${bId}`)).toHaveCount(0);
  const ds = await getDraftsState(page);
  expect(ds.draftOrder).toEqual(['draft_main']);
  // Deleting the active draft lands back on the survivor.
  expect(ds.activeDraftId).toBe('draft_main');
});

test('switching drafts clears undo history', async ({ freshPage: page }) => {
  await createAccount(page);
  await seedLayer(page, { name: 'undoable' });

  const bId = await createDraftE2E(page, { name: 'blank two', side: 'left' });

  // The switch loaded draft B with EMPTY history — Ctrl+Z must be a no-op,
  // not "undo the add that happened in draft A".
  const past = await page.evaluate(
    () =>
      (
        window as unknown as {
          __designStore: { getState: () => { past: unknown[]; layers: unknown[] } };
        }
      ).__designStore.getState().past.length,
  );
  expect(past).toBe(0);

  await page.keyboard.press('Control+z');
  await page.waitForTimeout(200);
  const ds = await getDraftsState(page);
  expect(ds.activeDraftId).toBe(bId);
  expect(ds.drafts[bId].design.layers).toHaveLength(0);
  // Draft A keeps its layer — the undo didn't reach across the switch.
  expect(ds.drafts['draft_main'].design.layers).toHaveLength(1);
});

test('the active draft is per-device and survives a reload', async ({ freshPage: page }) => {
  await createAccount(page);
  const bId = await createDraftE2E(page, { name: 'reload target', side: 'right' });

  // Wait for the push so the post-reload server adopt still contains draft B
  // (otherwise the adopt would legitimately drop it again).
  await waitForServerState(page, (s) => {
    const drafts = (s ?? {}).drafts as Record<string, unknown> | undefined;
    return Boolean(drafts && drafts[bId]);
  });

  await page.reload({ waitUntil: 'commit' });
  await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });

  const ds = await getDraftsState(page);
  expect(ds.activeDraftId).toBe(bId);
  await expect(page.getByTestId('draft-menu-trigger')).toContainText('reload target');
});

test('placed chips are scoped per draft: "placed" on the active draft, "in {other}" elsewhere', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  const firstCard = page.getByTestId('libraryCard').first();
  await firstCard.getByRole('button', { name: 'place', exact: true }).click();
  // Placing navigates to Studio (the payoff navigates you) — come back to
  // the pieces grid to check the derived chips.
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'pieces', exact: true }).first().click();
  await expect(firstCard.getByText('placed', { exact: true })).toBeVisible();
  await expect(firstCard.getByRole('button', { name: 'in studio ✓' })).toBeVisible();

  // Switch to a fresh draft → the SAME tile is no longer "placed" here; it
  // shows the muted provenance chip naming the draft it lives on, and the
  // place action is available again for this draft.
  await createDraftE2E(page, { name: 'second canvas', side: 'left' });
  await expect(firstCard.getByText('in left sleeve', { exact: true })).toBeVisible();
  await expect(firstCard.getByRole('button', { name: 'place', exact: true })).toBeVisible();
  await expect(firstCard.getByText('placed', { exact: true })).toHaveCount(0);

  // And switching back restores the placed state.
  await switchDraftE2E(page, 'draft_main');
  await expect(firstCard.getByText('placed', { exact: true })).toBeVisible();
});
