# Ink

<img src="app/public/favicon.svg" width="72" alt="Ink icon">

A tattoo sleeve planner for the web. Measure your arm, place art on a 3D arm at
true scale, and split the work into sittings to talk over with your artist.

This is a personal project. It plans a sleeve; it doesn't replace a consult.

## What it does

- **Measure.** Type in your arm's circumferences and lengths, or read them off a
  photo that includes something of known size. Everything after this is to scale.
- **Studio.** Drag, resize, rotate and crop pieces on a 3D arm or back. Long
  pieces wrap around. It works with a mouse or by touch.
- **Pieces.** Upload art, generate it from a description, or turn a photo into
  linework. Sort pieces into collections.
- **Assistant.** Chat about an idea for one piece, or ask for a whole sleeve
  plan. A plan shows up as colored blocks on the arm before any art is made.
- **Sessions.** Group pieces into sittings with hours and cost.
- **Reference sheet.** A printable page set for your artist, with sizes and
  positions.
- **Sharing.** Give someone view or edit access to a draft by their handle, or
  publish a single piece to the Discover page for other signed-in users.

## How it works

```
React app ── session cookie ──> Hono API ──> OpenAI or fal.ai
                                   └──────> Vercel Blob + Upstash Redis
                                            (or ~/.ink on your own machine)
```

- **The model proposes, code decides.** The assistant picks subjects, sizes and
  zones. Plain code checks them against your measurements, balances the sittings
  and finds each piece a spot. See `app/src/lib/sleeve/`.
- **Keys stay on the server.** The browser never talks to an AI provider.
  Without keys, the API returns colored placeholder images, so the rest of the
  app still works.
- **Syncs across devices.** State is saved with a version number. A stale device
  gets a conflict and merges instead of overwriting.
- **Backgrounds are removed on the server.** Doing it in the browser used enough
  memory to crash Safari on phones.

## Privacy and security

- Your images are readable by you, by people you share a draft with (only the
  images placed in it), and by signed-in users for pieces you publish.
- On Vercel, image files sit at long random public URLs. The server never sends
  those URLs to the browser, but this is not the same as private storage.
- Photos you convert, and reference images you attach, go to the AI provider.
- AI calls are limited per minute and per day, for each account and for the whole
  site. The limits are in `app/server/limits.ts` and `app/.env.example`.
- Someone with edit access to a draft can add images to it. They can't replace
  or delete yours. They can read another of your images only if they already know
  its random ID.

## Run it

You need Node 22 or later.

```sh
cd app
npm install
cp .env.example .env.local     # every key is optional
INK_DEV_AUTH=1 npm run dev     # then use the dev login
```

The dev server uses a self-signed certificate, so phones on your network can use
the camera. Expect a browser warning. Set `NO_SSL=1` for plain HTTP. Anyone who
can reach the server can use the dev login, so only turn it on where you trust
the network. For Google sign-in, see [app/AUTH.md](app/AUTH.md).

## Test it

```sh
npm run test:server    # security rules, with a fake network
npm run test:e2e       # Playwright, against a temporary local server
npm run lint
npm run build
```

No test needs a real key. The Playwright suite needs Chromium
(`npx playwright install chromium`) and starts its own server on port 5188.

## Layout

| Path | What it holds |
|---|---|
| `app/server/` | API: sign-in, sync, images, sharing, AI providers, storage |
| `app/src/screens/` | One folder per screen |
| `app/src/components/Arm3D/` | The 3D arm, and how art is painted onto it |
| `app/src/lib/sleeve/` | Sleeve plans: zones, placement, sittings |
| `app/e2e/` | Playwright tests |
| `app/scripts/bakeoff/` | Compares image models on the app's own prompts. Spends money |

## Limits

- The arm is a simple shape built from your measurements, not a scan.
- The page loads its fonts from Google Fonts and rsms.me.
- There is no "delete my account" button.
- Tested in Chromium only.

## License

[MIT](LICENSE). The preview image (`app/public/og.png`) shows art made with an AI
image model.
