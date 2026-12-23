# Authentication — Google sign-in

This app uses **Google sign-in** with an **httpOnly session cookie**. There is no
password: the account is your verified Google identity, and the
per-account namespace is `SHA-256("google:" + your Google subject id)` — derived
server-side, never sent by the browser.

- Sessions live in **Upstash Redis** in production and an in-memory map locally.
- The OAuth2 authorization-code flow is hand-rolled against Google's endpoints
  (no auth library / no new dependency). See `server/auth.ts`.
- Account creation is implicit on first login.

## One-time setup: create a Google OAuth client

1. Go to the [Google Cloud Console](https://console.cloud.google.com/) → pick or
   create a project.
2. **APIs & Services → OAuth consent screen** → choose **External** → fill in the
   app name + your support email. Add yourself under **Test users** (you can stay
   in "Testing" mode — no Google verification needed for personal use).
   Scopes needed: `openid`, `email`, `profile` (the default basic scopes).
3. **APIs & Services → Credentials → Create Credentials → OAuth client ID** →
   Application type **Web application**.
4. Under **Authorized redirect URIs**, add one per environment you use:
   - Production: `https://ink.example.com/api/auth/google/callback`
   - Local dev (NO_SSL Vite): `http://localhost:5180/api/auth/google/callback`
   - Standalone server (`npm start`): `http://localhost:3000/api/auth/google/callback`

   > Google allows `http://localhost` (any port) as a special case. Use
   > `localhost`, not `127.0.0.1`, and match the port you actually run on.
   > Preview deployments use per-deploy URLs that aren't registered, so Google
   > login won't work on them (they're SSO-gated anyway — test on production).
5. Copy the **Client ID** and **Client secret**.

## Wire up the credentials

**Local** (`app/.env.local`, gitignored):

```
GOOGLE_CLIENT_ID=<your client id>
GOOGLE_CLIENT_SECRET=<your client secret>
```

Then run `NO_SSL=1 npx vite --port 5180 --host localhost` and open
http://localhost:5180 — you'll get the "continue with Google" screen.

**Production (Vercel)** — set the same two vars (plus the canonical origin) for
Production + Preview:

```
vercel env add GOOGLE_CLIENT_ID production
vercel env add GOOGLE_CLIENT_SECRET production
vercel env add AUTH_BASE_URL production      # value: https://ink.example.com
```

(or add them in the Vercel dashboard → Settings → Environment Variables), then
redeploy. `AUTH_BASE_URL` makes the redirect_uri deterministic regardless of
which deployment alias served the request.

## Local testing without Google (dev login)

For quick local work or running the e2e suite you don't need real Google creds.
Set `INK_DEV_AUTH=1` and a password-less **dev login** button appears on the
sign-in screen (and `/api/auth/dev` is exposed). This is **hard-gated off on
Vercel** (it requires `VERCEL` to be unset), so it can never be a production
backdoor. The Playwright suite sets this flag automatically.

## Native (iOS) sign-in

The native app can't use the browser redirect flow, so it signs in with Google
**on-device** (the GoogleSignIn SDK) and exchanges the resulting **ID token** for
a session:

1. The app gets a Google ID token via the iOS GoogleSignIn SDK.
2. It `POST`s `{ "idToken": "<token>" }` to `/api/auth/google/native`.
3. The server verifies the token with Google (signature/expiry via Google's
   `tokeninfo`, plus an explicit **audience** check that it was minted for our
   client, an **issuer** check, and an expiry check), derives the same
   `SHA-256("google:" + sub)` namespace, and **sets the same `ink_session`
   cookie** the web callback does. The native `URLSession` stores that cookie and
   resends it on every subsequent request, so all per-account routes work
   unchanged — no header/token plumbing on the client.

### One-time setup

In the same Google Cloud project, create a second **OAuth client ID** of type
**iOS** (bundle id `com.example.ink`). Then set its client id on the server:

```
GOOGLE_IOS_CLIENT_ID=<your iOS client id>          # local: app/.env.local
vercel env add GOOGLE_IOS_CLIENT_ID production       # prod
```

The web client id is also accepted as a valid audience (for setups that pass a
`serverClientID`), so a single web client can work too. No client secret is
needed for the native flow — verification is audience + issuer + Google's own
signature/expiry check.

## What the endpoints are

| Route | Purpose |
|---|---|
| `GET /api/auth/google` | Start the OAuth redirect (sets a CSRF `state` cookie) |
| `GET /api/auth/google/callback` | Exchange the code, mint a session, set the cookie |
| `POST /api/auth/google/native` | Native (iOS) sign-in: verify a Google ID token, mint the session cookie |
| `GET /api/auth/me` | Current auth state (drives the client gate) |
| `GET\|POST /api/auth/logout` | Clear the session + cookie |
| `*  /api/auth/dev` | Dev/e2e password-less login (hard-gated; 404 in prod) |

All per-account routes (`/api/state`, `/api/blob/*`, `/api/discover`,
`/api/generate`, …) require a valid session cookie.
