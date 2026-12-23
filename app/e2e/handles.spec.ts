import { test, expect, newApiContext, uniqueHandle } from './fixtures';
import { E2E_BASE_URL } from '../playwright.config';

// The identity layer: handle claim / check / resolve semantics, entirely at
// the API level. Handles are the PUBLIC name for sharing — the wire must never
// echo an account namespace back for one.

test('claim → 200; duplicate claim from another account → 409', async ({ playwright }) => {
  const a = await newApiContext(playwright);
  const b = await newApiContext(playwright);
  try {
    const h = uniqueHandle();
    const claim = await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h } });
    expect(claim.status()).toBe(200);
    expect(await claim.json()).toEqual({ handle: h });

    // Idempotent re-claim by the same account stays 200.
    const again = await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h } });
    expect(again.status()).toBe(200);

    // Someone else wanting the same handle is refused.
    const stolen = await b.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h } });
    expect(stolen.status()).toBe(409);
    expect((await stolen.json()).error).toBe('taken');
  } finally {
    await a.ctx.dispose();
    await b.ctx.dispose();
  }
});

test('invalid and reserved handles → 400', async ({ playwright }) => {
  const a = await newApiContext(playwright);
  try {
    for (const bad of ['ab', 'UPPER', 'x'.repeat(21), 'has space', '@at']) {
      const r = await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: bad } });
      expect(r.status(), `claim '${bad}'`).toBe(400);
      expect((await r.json()).error).toBe('invalid');
    }
    const reserved = await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, {
      data: { handle: 'admin' },
    });
    expect(reserved.status()).toBe(400);
    expect((await reserved.json()).error).toBe('reserved');
  } finally {
    await a.ctx.dispose();
  }
});

test('check reports validity/availability without mutating', async ({ playwright }) => {
  const a = await newApiContext(playwright);
  const b = await newApiContext(playwright);
  try {
    const h = uniqueHandle();
    const free = await a.ctx.get(`${E2E_BASE_URL}/api/handle/check?h=${h}`);
    expect(await free.json()).toEqual({ valid: true, available: true });

    await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h } });

    // Taken for others, still "available" (no-op re-claim) for the owner.
    const mine = await a.ctx.get(`${E2E_BASE_URL}/api/handle/check?h=${h}`);
    expect(await mine.json()).toEqual({ valid: true, available: true });
    const taken = await b.ctx.get(`${E2E_BASE_URL}/api/handle/check?h=${h}`);
    expect(await taken.json()).toEqual({ valid: true, available: false, reason: 'taken' });

    const invalid = await b.ctx.get(`${E2E_BASE_URL}/api/handle/check?h=NOPE`);
    expect(await invalid.json()).toEqual({ valid: false, available: false, reason: 'invalid' });
  } finally {
    await a.ctx.dispose();
    await b.ctx.dispose();
  }
});

test('resolve returns handle + displayName and NEVER the account namespace', async ({
  playwright,
}) => {
  const a = await newApiContext(playwright, undefined);
  const b = await newApiContext(playwright);
  try {
    const h = uniqueHandle();
    await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h } });

    const r = await b.ctx.get(`${E2E_BASE_URL}/api/users/resolve?handle=${h}`);
    expect(r.status()).toBe(200);
    const body = (await r.json()) as Record<string, unknown>;
    expect(body.handle).toBe(h);
    expect(typeof body.displayName === 'string' || body.displayName === null).toBe(true);
    // The security invariant: handle + displayName are the ONLY keys — no ns.
    expect(Object.keys(body).sort()).toEqual(['displayName', 'handle']);
    expect(JSON.stringify(body)).not.toContain(a.ns);

    const missing = await b.ctx.get(`${E2E_BASE_URL}/api/users/resolve?handle=${uniqueHandle()}`);
    expect(missing.status()).toBe(404);
  } finally {
    await a.ctx.dispose();
    await b.ctx.dispose();
  }
});

test('renames: the first (typo-fix) is free, the second inside the cooldown → 403', async ({
  playwright,
}) => {
  const a = await newApiContext(playwright);
  try {
    const h1 = uniqueHandle();
    const h2 = uniqueHandle();
    const h3 = uniqueHandle();
    expect((await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h1 } })).status()).toBe(200);
    // First rename: allowed immediately (handleChangedAt is only stamped on
    // renames, so a brand-new account can fix a typo'd first pick).
    expect((await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h2 } })).status()).toBe(200);

    // Second rename inside the 30-day window → 403 cooldown.
    const blocked = await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h3 } });
    expect(blocked.status()).toBe(403);
    const body = (await blocked.json()) as { error: string; retryAfterDays: number };
    expect(body.error).toBe('cooldown');
    expect(body.retryAfterDays).toBeGreaterThan(0);

    // The renamed-away handle is quarantined — nobody else can grab it.
    const b = await newApiContext(playwright);
    try {
      const grab = await b.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h1 } });
      expect(grab.status()).toBe(409);
    } finally {
      await b.ctx.dispose();
    }
  } finally {
    await a.ctx.dispose();
  }
});

test('/api/auth/me carries the claimed handle', async ({ playwright }) => {
  const a = await newApiContext(playwright);
  try {
    const before = await a.ctx.get(`${E2E_BASE_URL}/api/auth/me`);
    expect(((await before.json()) as { handle: string | null }).handle).toBeNull();

    const h = uniqueHandle();
    await a.ctx.post(`${E2E_BASE_URL}/api/handle/claim`, { data: { handle: h } });

    const after = await a.ctx.get(`${E2E_BASE_URL}/api/auth/me`);
    const body = (await after.json()) as { authenticated: boolean; handle: string | null };
    expect(body.authenticated).toBe(true);
    expect(body.handle).toBe(h);
  } finally {
    await a.ctx.dispose();
  }
});
