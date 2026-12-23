import {
  test as base,
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Page,
  type PlaywrightWorkerArgs,
} from '@playwright/test';
import { E2E_BASE_URL } from '../playwright.config';

/** The `playwright` worker fixture's type (the library object). */
type PlaywrightLib = PlaywrightWorkerArgs['playwright'];

/**
 * Auth in tests goes through the server's password-less DEV login
 * (`/api/auth/dev`), which is hard-gated to non-Vercel + INK_DEV_AUTH=1 (set in
 * playwright.config). No real Google round-trip — each distinct label maps to a
 * distinct account namespace, so tests get isolated accounts without OAuth.
 */
// Seed the label space per WORKER PROCESS, not per module load: Playwright
// restarts the worker after a test failure, which used to reset a bare
// counter to 0 and hand already-used account labels (= same fakeHash = same
// server account) to later tests — one genuine failure then cascaded into
// contaminated-account failures across the rest of the run.
const RUN_SEED = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
let labelCounter = 0;
export function nextLabel(): string {
  labelCounter = (labelCounter + 1) % 1_000_000;
  return `acct-${RUN_SEED}-${labelCounter}`;
}

/**
 * A syntactically-valid account namespace (64 lowercase hex) seeded from a
 * label. Deterministic per label so re-signing-in with the same label returns
 * the same account. Used both for the dev login and for API-level tests.
 */
export function fakeHash(label: string): string {
  let out = '';
  let n = 0;
  for (let i = 0; i < label.length; i++) n = (n * 31 + label.charCodeAt(i)) >>> 0;
  for (let i = 0; out.length < 64; i++) {
    n = (n * 1103515245 + 12345 + i) >>> 0;
    out += n.toString(16).padStart(8, '0');
  }
  return out.slice(0, 64);
}

/**
 * Sign in via the dev endpoint and land on the studio (the app's home route
 * since the 4-tab IA). Each distinct label is a distinct account; the same
 * label re-signs into the same account (so a sign-out → sign-in round-trip
 * lands back on the same data).
 */
export async function signIn(page: Page, label: string = nextLabel()): Promise<string> {
  const ns = fakeHash(label);
  // waitUntil:'commit' — resolve as soon as the redirect lands, not on the full
  // 'load' event (which can lag on the SPA under suite load). The explicit
  // marker assertion below is what actually waits for the app to be ready.
  await page.goto(`/api/auth/dev?ns=${ns}&name=${encodeURIComponent(label)}`, {
    waitUntil: 'commit',
  });
  // The arm|back surface switch is plain DOM (no WebGL paint dependency) and
  // renders on both breakpoints — the one stable "the studio landed" marker.
  await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });
  return ns;
}

/** Sign out (clears the server session + cookie) and land on the sign-in screen. */
export async function signOut(page: Page): Promise<void> {
  await page.goto('/api/auth/logout', { waitUntil: 'commit' });
  await expect(page.getByRole('button', { name: /continue with google/i })).toBeVisible({
    timeout: 15_000,
  });
}

/**
 * For specs that just need to BE in the app as some
 * account. Uses the dev login.
 * `label` keys the account namespace. Returns the namespace.
 */
export async function createAccount(page: Page, label: string = nextLabel()): Promise<string> {
  return signIn(page, label);
}

// ---------------------------------------------------------------------------
// Seeding helpers — fresh accounts start with ZERO layers (SAMPLE_LAYERS are
// gone), so specs that need studio layers create their
// own through the same store API the app uses.
// ---------------------------------------------------------------------------

/** Subset of the designStore Layer the specs seed. Everything is optional —
 *  addLayer() fills the same defaults the app uses. */
export type SeedLayerSpec = Partial<{
  name: string;
  angleDeg: number;
  y: number;
  widthCm: number;
  heightCm: number;
  rotation: number;
  wrapCorrection: number;
  opacity: number;
  fillMode: 'blackwork' | 'greywash' | 'outline';
  swatch: string;
  region: 'arm' | 'back';
  imageBlobId: string;
}>;

/**
 * Add a layer through window.__designStore (exposed in main.tsx). Returns the
 * new layer id. The store must be booted — i.e. the app shell is mounted —
 * which every helper below guarantees before calling this.
 */
export async function seedLayer(page: Page, spec: SeedLayerSpec = {}): Promise<string> {
  return page.evaluate((s) => {
    const store = (
      window as unknown as {
        __designStore?: { getState: () => { addLayer: (l?: object) => string } };
      }
    ).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    return store.getState().addLayer(s);
  }, spec as object);
}

/**
 * The three probe layers the old SAMPLE_LAYERS shipped with — the hit-test
 * spec's geometry assertions are calibrated to these exact values (against the
 * 59.5cm default arm).
 */
export const PROBE_LAYERS: SeedLayerSpec[] = [
  {
    name: 'peony · shoulder',
    angleDeg: -25,
    y: 3,
    widthCm: 14,
    heightCm: 12,
    rotation: -8,
    wrapCorrection: 0.6,
    fillMode: 'blackwork',
    swatch: '#e7563a',
  },
  {
    name: 'koi · bicep',
    angleDeg: 20,
    y: 18,
    widthCm: 11,
    heightCm: 18,
    rotation: 12,
    wrapCorrection: 0.6,
    fillMode: 'greywash',
    swatch: '#6e8fd9',
  },
  {
    name: 'wave · forearm',
    angleDeg: 0,
    y: 42,
    widthCm: 16,
    heightCm: 8,
    rotation: 0,
    wrapCorrection: 0.4,
    fillMode: 'blackwork',
    swatch: '#4ea672',
  },
];

/** Seed all three probe layers (in order) and give the painter a beat. */
export async function seedProbeLayers(page: Page): Promise<void> {
  for (const l of PROBE_LAYERS) await seedLayer(page, l);
  await page.waitForTimeout(600); // texture repaint under SwiftShader
}

// ---------------------------------------------------------------------------
// Pieces-screen helpers — the merged flash+library screen ("pieces") hosts the
// create panel with a chat|form lane pill. Keyless e2e servers report
// health.chat=false which already defaults the panel to the form lane, but the
// helper clicks the segment explicitly so specs don't ride on that default.
// ---------------------------------------------------------------------------

/**
 * Open the pieces screen with the create panel on the FORM lane. '#/flash' is
 * the legacy alias that lands on pieces with the panel open.
 */
export async function openCreateForm(page: Page): Promise<void> {
  await page.goto('/#/flash');
  const formTab = page.getByRole('tab', { name: 'form', exact: true });
  await expect(formTab).toBeVisible({ timeout: 15_000 });
  await formTab.click();
  // The label carries the count + a rough duration now ("generate 6 · ~4 min").
  await expect(page.getByRole('button', { name: /generate 6/ })).toBeVisible();
}

/**
 * Seed the library with the placeholder provider's 6 instant variants and wait
 * for the grid header to confirm ("pieces · 6").
 */
export async function generateSixPieces(page: Page): Promise<void> {
  await openCreateForm(page);
  // Generate gates on an empty prompt now. "fine line" keeps the derived layer
  // names identical to the old empty-prompt fallback (which fell back to the
  // style, "fine line"), so downstream name assertions don't move.
  await page.getByPlaceholder(/describe your tattoo/i).fill('fine line');
  await page.getByRole('button', { name: /generate 6/ }).click();
  await expect(page.getByText(/pieces · 6/)).toBeVisible({ timeout: 30_000 });
}

/**
 * Open the PieceSheet (the per-piece detail dialog) for the nth grid card by
 * tapping its art. Returns the sheet locator (data-testid="flash-lightbox" is
 * preserved on the sheet root).
 */
export async function openPieceSheet(page: Page, index = 0) {
  const zoom = page.getByTestId('zoom-flash').nth(index);
  await expect(zoom).toBeVisible({ timeout: 15_000 });
  await zoom.click();
  const sheet = page.getByTestId('flash-lightbox');
  await expect(sheet).toBeVisible();
  return sheet;
}

// ---------------------------------------------------------------------------
// Multi-account API helpers — the sharing/collab specs need a SECOND (or third)
// account in an isolated cookie jar. `playwright.request.newContext()` gives a
// fresh jar per call; dev-login inside it keys the account off `label` exactly
// like signIn does for pages (same label ⇒ same ns across page + API contexts).
// ---------------------------------------------------------------------------

/** Dev-login inside an existing request context (page.request or an isolated
 *  one). The context's cookie jar carries the session afterwards. */
export async function apiLogin(
  request: APIRequestContext,
  label: string = nextLabel(),
): Promise<string> {
  const ns = fakeHash(label);
  const r = await request.post(
    `${E2E_BASE_URL}/api/auth/dev?ns=${ns}&name=${encodeURIComponent(label)}`,
  );
  if (!r.ok()) throw new Error(`dev login failed: ${r.status()}`);
  return ns;
}

/** A brand-new, isolated APIRequestContext logged in as `label`'s account —
 *  the "second device / second person" for API-level specs. Caller disposes. */
export async function newApiContext(
  playwright: PlaywrightLib,
  label: string = nextLabel(),
): Promise<{ ctx: APIRequestContext; ns: string; label: string }> {
  const ctx = await playwright.request.newContext({ baseURL: E2E_BASE_URL });
  const ns = await apiLogin(ctx, label);
  return { ctx, ns, label };
}

// Handles are GLOBAL on the test server (one registry per suite run), so every
// claim needs a run-unique name. Also seeded per worker like nextLabel.
let handleCounter = 0;
export function uniqueHandle(prefix = 'h'): string {
  handleCounter += 1;
  // ^[a-z0-9-]{3,20}$ — prefix + counter + run-seed tail, clamped to 20.
  const tail = RUN_SEED.replace(/-/g, '').slice(-8);
  return `${prefix}${handleCounter.toString(36)}${tail}`.slice(0, 20);
}

/** POST /api/handle/claim and assert it succeeded. Returns the handle. */
export async function claimHandleApi(ctx: APIRequestContext, handle: string): Promise<string> {
  const r = await ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle } });
  if (!r.ok()) throw new Error(`handle claim '${handle}' failed: ${r.status()}`);
  return handle;
}

/** POST /api/drafts/:id/shares as the owner context. */
export async function shareDraftApi(
  ownerCtx: APIRequestContext,
  draftId: string,
  handle: string,
  role: 'view' | 'edit',
): Promise<void> {
  const r = await ownerCtx.post(`${E2E_BASE_URL}/api/drafts/${draftId}/shares`, {
    data: { handle, role },
  });
  if (!r.ok()) throw new Error(`share ${draftId}→@${handle} failed: ${r.status()}`);
}

// ---------------------------------------------------------------------------
// Wire-v2 doc builders for API-level specs (sharing / concurrency / gc) — the
// exact envelope shape stateSync.snapshot() emits, minus the client stores.
// ---------------------------------------------------------------------------

/** A structurally valid layer (passes sanitizeLayers + the 3D painter). */
export function makeLayer(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: `ly_${Math.random().toString(36).slice(2, 8)}`,
    name: 'test piece',
    angleDeg: 10,
    y: 20,
    widthCm: 10,
    heightCm: 8,
    rotation: 0,
    wrapCorrection: 0.5,
    opacity: 1,
    fillMode: 'blackwork',
    swatch: '#6e8fd9',
    ...overrides,
  };
}

export function makeArm(side: 'left' | 'right' = 'left'): Record<string, unknown> {
  return {
    side,
    units: 'cm',
    circumference: { shoulder: 38, bicep: 32, elbow: 28, forearm: 26, wrist: 17.5 },
    length: { shoulderToElbow: 33, elbowToWrist: 26.5 },
  };
}

export function makeDraft(
  id: string,
  opts: {
    name?: string;
    side?: 'left' | 'right';
    layers?: Record<string, unknown>[];
    rev?: number;
    sessions?: Record<string, unknown>[];
  } = {},
): Record<string, unknown> {
  const now = Date.now();
  return {
    id,
    name: opts.name ?? 'left sleeve',
    createdAt: now,
    updatedAt: now,
    rev: opts.rev ?? 0,
    arm: makeArm(opts.side ?? 'left'),
    design: {
      layers: opts.layers ?? [],
      selectedId: null,
      activeRegion: 'arm',
      tool: 'select',
      showGrid: true,
      snapToGrid: true,
      zoom: 1,
    },
    sessions: {
      sessions: opts.sessions ?? [
        { id: 's1', phase: 'outlining', hours: 5, layerIds: [], color: '#e7563a' },
      ],
      rate: 180,
    },
  };
}

/** A schema:2 account doc wrapping the given drafts (first = mirror). */
export function makeV2Doc(
  drafts: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  const order: string[] = [];
  for (const d of drafts) {
    const id = (d as { id: string }).id;
    map[id] = d;
    order.push(id);
  }
  const mirror = drafts[0] as Record<string, unknown>;
  return {
    schema: 2,
    drafts: map,
    draftOrder: order,
    mirrorDraftId: mirror.id,
    arm: mirror.arm,
    design: mirror.design,
    sessions: mirror.sessions,
    library: { tiles: [], collections: [] },
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// draftsStore evaluate helpers — the store is exposed in dev builds
// (window.__draftsStore, main.tsx) exactly like __designStore.
// ---------------------------------------------------------------------------

type DraftsSnapshot = {
  draftOrder: string[];
  activeDraftId: string | null;
  mirrorDraftId: string | null;
  foreignActive: { ownerHandle: string; draftId: string; role: string; tombstone?: boolean } | null;
  drafts: Record<
    string,
    {
      id: string;
      name: string;
      rev: number;
      lastEditedBy?: string;
      forkedFrom?: string;
      arm: { side: string; circumference: Record<string, number> };
      design: { layers: Array<Record<string, unknown>>; selectedId: string | null };
      sessions: { sessions: Array<{ id: string; phase: string; layerIds: string[] }>; rate: number };
    }
  >;
};

/** A JSON-safe snapshot of the drafts store. */
export async function getDraftsState(page: Page): Promise<DraftsSnapshot> {
  return page.evaluate(() => {
    const store = (
      window as unknown as { __draftsStore?: { getState: () => unknown } }
    ).__draftsStore;
    if (!store) throw new Error('__draftsStore not exposed');
    const s = store.getState() as DraftsSnapshot;
    return JSON.parse(
      JSON.stringify({
        draftOrder: s.draftOrder,
        activeDraftId: s.activeDraftId,
        mirrorDraftId: s.mirrorDraftId,
        foreignActive: s.foreignActive,
        drafts: s.drafts,
      }),
    ) as DraftsSnapshot;
  });
}

/** Create a draft through the store API (same path the dialog uses). */
export async function createDraftE2E(
  page: Page,
  opts: { name: string; side: 'left' | 'right'; activate?: boolean },
): Promise<string> {
  return page.evaluate((o) => {
    const store = (
      window as unknown as {
        __draftsStore?: {
          getState: () => {
            createDraft: (a: { name: string; side: string }) => string | null;
            setActiveDraft: (id: string) => void;
          };
        };
      }
    ).__draftsStore;
    if (!store) throw new Error('__draftsStore not exposed');
    const id = store.getState().createDraft({ name: o.name, side: o.side });
    if (!id) throw new Error('createDraft refused (cap hit?)');
    if (o.activate !== false) store.getState().setActiveDraft(id);
    return id;
  }, opts);
}

/** Switch the active draft through the store API. */
export async function switchDraftE2E(page: Page, id: string): Promise<void> {
  await page.evaluate((draftId) => {
    const store = (
      window as unknown as {
        __draftsStore?: { getState: () => { setActiveDraft: (id: string) => void } };
      }
    ).__draftsStore;
    if (!store) throw new Error('__draftsStore not exposed');
    store.getState().setActiveDraft(draftId);
  }, id);
}

/**
 * Wait until this page's account doc on the SERVER satisfies `predicate`
 * (polled via the page's own cookie jar). Returns the last-seen state.
 */
export async function waitForServerState(
  page: Page,
  predicate: (state: Record<string, unknown> | null) => boolean,
  timeout = 15_000,
): Promise<Record<string, unknown> | null> {
  let last: Record<string, unknown> | null = null;
  await expect
    .poll(
      async () => {
        const r = await page.request.get('/api/state');
        const j = (await r.json()) as { state: Record<string, unknown> | null };
        last = j.state;
        return predicate(j.state);
      },
      { timeout },
    )
    .toBe(true);
  return last;
}

/**
 * Playwright fixture providing a `freshPage` whose browser context is brand new
 * per test — a clean cookie jar / localStorage so a prior test's session can't
 * bleed into the next.
 */
export const test = base.extend<{ freshPage: Page; freshContext: BrowserContext }>({
  freshContext: async ({ browser, viewport, hasTouch, userAgent, deviceScaleFactor, isMobile }, use) => {
    // Forward the standard context options so per-spec `test.use({ viewport,
    // hasTouch })` overrides apply to the fresh context too.
    const context = await browser.newContext({
      viewport,
      hasTouch,
      userAgent,
      isMobile,
      ...(deviceScaleFactor ? { deviceScaleFactor } : {}),
    });
    await use(context);
    await context.close();
  },
  freshPage: async ({ freshContext }, use) => {
    const page = await freshContext.newPage();
    await use(page);
  },
});

export { expect };
