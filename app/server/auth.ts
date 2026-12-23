// Google sign-in + session auth.
//
// The credential is an opaque, random, httpOnly session cookie tied to a
// verified Google identity. The account namespace (the storage key) is
// `SHA-256("google:" + googleSub)`. It is never accepted from the client as a
// credential, so knowing someone's namespace doesn't sign you in as them.
//
// No new dependencies: the OAuth2 authorization-code flow is hand-rolled
// against Google's endpoints, sessions live in the Redis we already run (or an
// in-memory Map for local dev + e2e), and cookies use Hono's built-in helpers.

import type { Context, Hono, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { Redis } from '@upstash/redis';
import { hasVercelStorage } from './storage/vercel.js';
import * as accounts from './accounts.js';
import {
  checkHandle,
  claimHandle,
  getAccountRecord,
  isValidHandle,
  resolveHandle,
  upsertDisplayName,
} from './handles.js';

const SESSION_COOKIE = 'ink_session';
const STATE_COOKIE = 'ink_oauth_state';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const STATE_TTL_SECONDS = 600; // 10 min — just long enough to complete the redirect

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

// A stable, syntactically-valid namespace for the local dev-login account.
const DEV_NS = 'd'.repeat(64);

export type Profile = { name?: string; email?: string; picture?: string };
type Session = { ns: string; profile: Profile };

// --- session + rate-limit store -------------------------------------------
// Redis when running on Vercel (serverless = no shared process memory), else an
// in-memory Map for local dev and the hermetic e2e suite. Mirrors the storage
// driver's selection so dev/e2e never touch production Redis.

let _redis: Redis | null = null;
function redis(): Redis {
  if (_redis) return _redis;
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('auth: Redis REST env vars missing');
  _redis = new Redis({ url, token });
  return _redis;
}

const memSessions = new Map<string, Session>();
const memRate = new Map<string, { count: number; resetAt: number }>();
const sessionKey = (sid: string) => `ink:session:${sid}`;

async function putSession(sid: string, sess: Session): Promise<void> {
  if (hasVercelStorage()) await redis().set(sessionKey(sid), sess, { ex: SESSION_TTL_SECONDS });
  else memSessions.set(sid, sess);
}
async function getSession(sid: string): Promise<Session | null> {
  if (hasVercelStorage()) return (await redis().get<Session>(sessionKey(sid))) ?? null;
  return memSessions.get(sid) ?? null;
}
async function dropSession(sid: string): Promise<void> {
  if (hasVercelStorage()) await redis().del(sessionKey(sid));
  else memSessions.delete(sid);
}

// --- helpers ---------------------------------------------------------------

function randomToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Account namespace for a verified Google subject — a 64-hex string so the
 *  existing storage layer (which validates `^[a-f0-9]{64}$`) is untouched. */
function nsForGoogle(sub: string): Promise<string> {
  return sha256Hex(`google:${sub}`);
}

/** The site origin, used to build the OAuth redirect_uri and decide cookie
 *  Secure. Prefer AUTH_BASE_URL (set it in prod to the canonical alias so it's
 *  deterministic regardless of which deployment URL served the request); else
 *  derive from the forwarded headers Vercel sets, else the request URL. */
function originOf(c: Context): string {
  const configured = process.env.AUTH_BASE_URL?.replace(/\/$/, '');
  if (configured) return configured;
  const u = new URL(c.req.url);
  const proto = c.req.header('x-forwarded-proto') ?? u.protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? u.host;
  return `${proto}://${host}`;
}

export function googleConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

/** Client IDs whose ID tokens we accept from native apps. An ID token from the
 *  iOS GoogleSignIn SDK carries the iOS OAuth client id as its `aud`; we also
 *  accept the web client id for setups that pass a serverClientID. The audience
 *  check is what proves the token was minted FOR THIS APP, not just by Google. */
function nativeAudiences(): string[] {
  return [process.env.GOOGLE_IOS_CLIENT_ID, process.env.GOOGLE_CLIENT_ID].filter(
    (x): x is string => Boolean(x),
  );
}

/** Whether native (mobile) Google sign-in is configured. */
export function googleNativeConfigured(): boolean {
  return nativeAudiences().length > 0;
}

/** Whether the password-less dev login is allowed. Hard-gated: NEVER on Vercel
 *  (VERCEL=1 in build + runtime), and only when explicitly opted in. The e2e
 *  suite sets INK_DEV_AUTH=1; a normal `npm run dev` leaves it off so the dev
 *  endpoint can't be used as a backdoor from the local network. */
export function devAuthAllowed(): boolean {
  return !process.env.VERCEL && process.env.INK_DEV_AUTH === '1';
}

async function establishSession(c: Context, ns: string, profile: Profile): Promise<void> {
  await accounts.addAccount(ns); // idempotent; registers the account on first login
  // Keep the account record's displayName fresh from the identity provider
  // (creates the record on first login; never touches a claimed handle).
  await upsertDisplayName(ns, profile.name);
  const sid = randomToken();
  await putSession(sid, { ns, profile });
  setCookie(c, SESSION_COOKIE, sid, {
    httpOnly: true,
    secure: originOf(c).startsWith('https'),
    sameSite: 'Lax', // top-level OAuth redirect must carry the cookie back
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

// --- middleware ------------------------------------------------------------

/** Gate per-account routes on a valid session cookie. Sets `accountHash` (the
 *  namespace) in context for the handlers. */
export const requireSession: MiddlewareHandler<{ Variables: { accountHash: string } }> = async (
  c,
  next,
) => {
  const sid = getCookie(c, SESSION_COOKIE);
  if (sid) {
    const sess = await getSession(sid);
    if (sess && accounts.isValidHash(sess.ns)) {
      c.set('accountHash', sess.ns);
      await next();
      return;
    }
  }
  return c.json({ error: 'not authenticated' }, 401);
};

/** Fixed-window per-account rate limit. Returns true when the call is allowed.
 *  Protects the metered /api/generate (OpenAI billing) from a single account
 *  hammering it. Redis-backed in prod, in-memory for dev/e2e. `name` separates
 *  independent buckets (e.g. 'gen' for image generation vs 'chat' for the
 *  much cheaper assistant turns) so they don't share a budget. */
export async function rateLimitOk(
  ns: string,
  max = 20,
  windowSec = 60,
  name = 'gen',
): Promise<boolean> {
  if (hasVercelStorage()) {
    const bucket = Math.floor(Date.now() / 1000 / windowSec);
    const key = `ink:rl:${name}:${ns}:${bucket}`;
    const n = await redis().incr(key);
    if (n === 1) await redis().expire(key, windowSec);
    return n <= max;
  }
  const now = Date.now();
  const memKey = `${name}:${ns}`;
  const e = memRate.get(memKey);
  if (!e || now > e.resetAt) {
    memRate.set(memKey, { count: 1, resetAt: now + windowSec * 1000 });
    return true;
  }
  e.count += 1;
  return e.count <= max;
}

// --- routes ----------------------------------------------------------------

export function registerAuthRoutes(app: Hono<{ Variables: { accountHash: string } }>): void {
  // Kick off the OAuth dance: stash a CSRF `state` in a short-lived cookie and
  // bounce to Google's consent screen.
  app.get('/api/auth/google', (c) => {
    if (!googleConfigured()) return c.json({ error: 'google sign-in is not configured' }, 503);
    const state = randomToken();
    setCookie(c, STATE_COOKIE, state, {
      httpOnly: true,
      secure: originOf(c).startsWith('https'),
      sameSite: 'Lax',
      path: '/',
      maxAge: STATE_TTL_SECONDS,
    });
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID as string,
      redirect_uri: `${originOf(c)}/api/auth/google/callback`,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
      access_type: 'online',
    });
    return c.redirect(`${GOOGLE_AUTH_URL}?${params.toString()}`);
  });

  // Google redirects back here with ?code & ?state. Verify state, exchange the
  // code for tokens, read the profile, mint a session, and land on the SPA.
  app.get('/api/auth/google/callback', async (c) => {
    if (!googleConfigured()) return c.json({ error: 'google sign-in is not configured' }, 503);
    const u = new URL(c.req.url);
    const code = u.searchParams.get('code');
    const state = u.searchParams.get('state');
    const expected = getCookie(c, STATE_COOKIE);
    if (!code || !state || !expected || state !== expected) {
      return c.redirect('/?auth=state_mismatch');
    }
    try {
      const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: process.env.GOOGLE_CLIENT_ID as string,
          client_secret: process.env.GOOGLE_CLIENT_SECRET as string,
          redirect_uri: `${originOf(c)}/api/auth/google/callback`,
          grant_type: 'authorization_code',
        }).toString(),
      });
      if (!tokenRes.ok) throw new Error(`token exchange ${tokenRes.status}`);
      const token = (await tokenRes.json()) as { access_token?: string };
      if (!token.access_token) throw new Error('no access_token in token response');

      const uiRes = await fetch(GOOGLE_USERINFO_URL, {
        headers: { authorization: `Bearer ${token.access_token}` },
      });
      if (!uiRes.ok) throw new Error(`userinfo ${uiRes.status}`);
      const ui = (await uiRes.json()) as {
        sub: string;
        name?: string;
        email?: string;
        picture?: string;
      };
      if (!ui.sub) throw new Error('no sub in userinfo');

      const ns = await nsForGoogle(ui.sub);
      await establishSession(c, ns, { name: ui.name, email: ui.email, picture: ui.picture });
      return c.redirect('/');
    } catch (err) {
      console.error('[auth] google callback failed:', err);
      return c.redirect('/?auth=error');
    }
  });

  // Native (mobile) sign-in. A native app (iOS GoogleSignIn SDK) signs in with
  // Google on-device, gets an ID token, and POSTs `{ idToken }` here. We verify
  // it with Google, then mint the SAME httpOnly session cookie the web callback
  // does — so `requireSession` and every per-account route are unchanged. A
  // native URLSession stores the Set-Cookie and resends it automatically; the
  // returned JSON is just for the client to render the profile.
  app.post('/api/auth/google/native', async (c) => {
    const audiences = nativeAudiences();
    if (audiences.length === 0) return c.json({ error: 'google sign-in is not configured' }, 503);

    // Browsers always send Origin on a cross-site POST; the native app sends
    // none. Without this, another site could post a form carrying the
    // ATTACKER's token and silently sign the visitor in to the attacker's
    // account, where anything they upload would land.
    const origin = c.req.header('origin');
    if (origin && origin !== originOf(c)) return c.json({ error: 'forbidden' }, 403);

    // This endpoint is unauthenticated and drives an outbound call to Google, so
    // throttle it per-IP (the per-account limiter has no account to key on yet).
    const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown';
    if (!(await rateLimitOk(await sha256Hex(ip), 10, 60, 'native-auth'))) {
      return c.json({ error: 'rate limited' }, 429);
    }

    let idToken: string | undefined;
    try {
      const body = (await c.req.json()) as { idToken?: unknown };
      if (typeof body.idToken === 'string' && body.idToken.length > 0) idToken = body.idToken;
    } catch {
      // malformed JSON → falls through to the 400 below
    }
    // A genuine Google ID token is well under 4KB; reject anything absurd before
    // building a tokeninfo query around it.
    if (!idToken || idToken.length > 4096) return c.json({ error: 'idToken required' }, 400);

    try {
      // Google validates the signature + expiry server-side; a non-200 means the
      // token is invalid/expired. (Local JWKS verification is an option if the
      // tokeninfo round-trip ever becomes a bottleneck.)
      const res = await fetch(`${GOOGLE_TOKENINFO_URL}?id_token=${encodeURIComponent(idToken)}`);
      if (!res.ok) return c.json({ error: 'invalid id token' }, 401);
      const claims = (await res.json()) as {
        sub?: string;
        aud?: string;
        iss?: string;
        exp?: string;
        email?: string;
        name?: string;
        picture?: string;
      };

      // Defense-in-depth on top of Google's validation: the token must be FOR US
      // (audience), issued BY Google, not expired, and carry a subject.
      if (!claims.sub) return c.json({ error: 'invalid id token' }, 401);
      if (!claims.aud || !audiences.includes(claims.aud)) return c.json({ error: 'wrong audience' }, 401);
      if (!claims.iss || !GOOGLE_ISSUERS.includes(claims.iss)) return c.json({ error: 'wrong issuer' }, 401);
      if (claims.exp && Number(claims.exp) * 1000 <= Date.now()) return c.json({ error: 'expired id token' }, 401);

      const ns = await nsForGoogle(claims.sub);
      const profile: Profile = { name: claims.name, email: claims.email, picture: claims.picture };
      await establishSession(c, ns, profile);
      return c.json({ ok: true, ns, user: profile });
    } catch (err) {
      console.error('[auth] google native sign-in failed:', err);
      return c.json({ error: 'sign-in failed' }, 401);
    }
  });

  // Current auth state. Returns 200 always (so the client can poll without a
  // 401 in the console); `authenticated` tells it which way to render.
  app.get('/api/auth/me', async (c) => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) {
      const sess = await getSession(sid);
      if (sess) {
        // `handle` is additive (null until claimed) so old bundles that ignore
        // it keep working; it lives in the account record, NOT the session, so
        // a rename shows up without re-login.
        const rec = await getAccountRecord(sess.ns);
        return c.json({
          authenticated: true,
          ns: sess.ns,
          user: sess.profile,
          handle: rec?.handle ?? null,
        });
      }
    }
    return c.json({
      authenticated: false,
      googleEnabled: googleConfigured(),
      devAuth: devAuthAllowed(),
    });
  });

  // Sign out: drop the session server-side and clear the cookie, then land on
  // the SPA (which will show the sign-in screen). GET so a plain link/redirect
  // works; the cookie clear is the load-bearing part.
  const logout = async (c: Context) => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) await dropSession(sid);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
  };
  app.get('/api/auth/logout', async (c) => {
    await logout(c);
    return c.redirect('/');
  });
  app.post('/api/auth/logout', async (c) => {
    await logout(c);
    return c.json({ ok: true });
  });

  // --- handles + identity ----------------------------------------------------
  // Registered here (not api.ts) so the identity surface lives beside the auth
  // surface it extends. All behind requireSession; none of them ever return an
  // account namespace — handle + displayName are the only public identity.

  // Availability probe for the claim UI. Same 'handle' bucket as claim (probes
  // and claims share one budget) but with a higher ceiling for live typing.
  app.get('/api/handle/check', requireSession, async (c) => {
    const ns = c.get('accountHash');
    if (!(await rateLimitOk(ns, 20, 60, 'handle'))) {
      return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
    }
    return c.json(await checkHandle(ns, c.req.query('h') ?? ''));
  });

  // Claim a handle (first claim or rename — handles.claimHandle owns the
  // atomicity, quarantine, and 30-day rename cooldown rules).
  app.post('/api/handle/claim', requireSession, async (c) => {
    const ns = c.get('accountHash');
    if (!(await rateLimitOk(ns, 10, 60, 'handle'))) {
      return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
    }
    let handle: unknown;
    try {
      handle = ((await c.req.json()) as { handle?: unknown }).handle;
    } catch {
      return c.json({ error: 'invalid json body' }, 400);
    }
    const res = await claimHandle(ns, typeof handle === 'string' ? handle : '');
    if (res.ok) return c.json({ handle: res.handle });
    if (res.reason === 'cooldown') {
      return c.json({ error: 'cooldown', retryAfterDays: res.retryAfterDays }, 403);
    }
    if (res.reason === 'taken') return c.json({ error: 'taken' }, 409);
    return c.json({ error: res.reason }, 400); // 'invalid' | 'reserved'
  });

  // Handle → public identity, for the share dialog. NEVER includes ns. Fails
  // closed (404) unless the registry AND the account record agree the handle
  // is currently claimed — a quarantined or half-renamed handle resolves to
  // nothing rather than to a stale identity.
  app.get('/api/users/resolve', requireSession, async (c) => {
    // Handles map to real display names, so make listing them all slow.
    if (!(await rateLimitOk(c.get('accountHash'), 30, 60, 'resolve'))) {
      return c.json({ error: 'rate limited — slow down and try again shortly' }, 429);
    }
    const h = c.req.query('handle') ?? '';
    if (!isValidHandle(h)) return c.json({ error: 'not found' }, 404);
    const ownerNs = await resolveHandle(h);
    if (!ownerNs) return c.json({ error: 'not found' }, 404);
    const rec = await getAccountRecord(ownerNs);
    if (!rec || rec.handle !== h) return c.json({ error: 'not found' }, 404);
    return c.json({ handle: h, displayName: rec.displayName });
  });

  // DEV/E2E ONLY — password-less login. Hard-gated by devAuthAllowed() so it
  // 404s in production and on any dev server that hasn't opted in.
  app.all('/api/auth/dev', async (c) => {
    if (!devAuthAllowed()) return c.json({ error: 'not found' }, 404);
    const u = new URL(c.req.url);
    const ns = u.searchParams.get('ns') ?? DEV_NS;
    const name = u.searchParams.get('name') ?? 'Dev User';
    if (!accounts.isValidHash(ns)) return c.json({ error: 'ns must be 64 lowercase hex' }, 400);
    await establishSession(c, ns, { name, email: `${name.replace(/\s+/g, '.').toLowerCase()}@dev.test` });
    if (c.req.method === 'GET') return c.redirect('/');
    return c.json({ ok: true, ns });
  });
}
