import { useEffect, useState, type ReactNode } from 'react';
import { Loader2, Sparkles, Rotate3d, CalendarDays } from 'lucide-react';
import { useAccountStore } from '../stores/accountStore';
import { useDraftsStore } from '../stores/draftsStore';
import { useCaptureStore } from '../stores/captureStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useLibraryStore } from '../stores/libraryStore';
import { useRefineStore } from '../stores/refineStore';
import { useAssistantStore } from '../stores/assistantStore';
import { useAssistantUiStore } from '../stores/assistantUiStore';
import { useSleevePlanStore } from '../stores/sleevePlanStore';
import { initDraftBinding, ensureActiveDraft, migrateLegacyLocal } from '../lib/draftBinding';
import { pullAndApply, startSync, stopSync, flushSync, scheduleBlobGc } from '../lib/stateSync';

/**
 * On sign-in: rehydrate every store from its (per-account-namespaced)
 * localStorage cache first — instant, even on slow links — then pull from
 * the server which clobbers the cache with the authoritative state.
 *
 * Arm/design/sessions rehydrate via the DRAFTS store now (they're in-memory
 * views of the active draft); a first run on the drafts key folds the legacy
 * per-store caches into 'draft_main' so nothing is lost across the upgrade.
 *
 * If the server has no state yet for this account (first login), our local
 * cache values become the seed via the regular push-on-change subscription.
 */
async function doHydrateAndStartSync(hash: string): Promise<void> {
  await Promise.all([
    useDraftsStore.persist.rehydrate(),
    useCaptureStore.persist.rehydrate(),
    useSettingsStore.persist.rehydrate(),
    useLibraryStore.persist.rehydrate(),
    useRefineStore.persist.rehydrate(),
    useAssistantStore.persist.rehydrate(),
    useAssistantUiStore.persist.rehydrate(),
    useSleevePlanStore.persist.rehydrate(),
  ]);
  // Legacy fold (no-ops unless drafts is empty AND a legacy key exists), then
  // guarantee an active draft loaded into the view stores, then attach the
  // write-through binding BEFORE the pull so everything the pull applies (and
  // every edit after) flows drafts ⇄ views correctly.
  migrateLegacyLocal(hash);
  ensureActiveDraft();
  initDraftBinding();
  const serverHadState = await pullAndApply(hash);
  if (!serverHadState) {
    // Seed an empty server BEFORE attaching change subscribers, so the seed
    // sets our version baseline (currentVersion) and a user-edit push can't
    // race the seed with a stale If-Match: 0 and get a spurious 409.
    await flushSync(hash);
  } else {
    // We loaded real state — schedule a (guarded, delayed) blob GC so deleted
    // designs/tiles don't leave their image bytes lingering on the server.
    scheduleBlobGc(hash);
  }
  startSync(hash);
}

// Both the gate's status effect and React StrictMode's double-invoke can fire
// hydration for the same hash concurrently: two pulls at version 0, two seeds
// racing on If-Match:0 — one wins, the other 409s and corrupts the version
// baseline, dropping the next edit. Dedupe concurrent calls for the same hash
// to a single in-flight promise; clear it on settle so a later re-auth (after
// sign-out) still re-hydrates.
let hydrateInFlight: { hash: string; promise: Promise<void> } | null = null;

function hydrateAndStartSync(hash: string): Promise<void> {
  if (hydrateInFlight && hydrateInFlight.hash === hash) {
    return hydrateInFlight.promise;
  }
  const promise = doHydrateAndStartSync(hash).finally(() => {
    if (hydrateInFlight?.hash === hash) hydrateInFlight = null;
  });
  hydrateInFlight = { hash, promise };
  return promise;
}

/**
 * App-root gate: renders the sign-in screen until a Google session is active.
 * On sign-in, rehydrates every persisted store with the account namespace and
 * then renders {children} (the rest of the app).
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const status = useAccountStore((s) => s.status);
  const currentNs = useAccountStore((s) => s.currentNs);
  const init = useAccountStore((s) => s.init);

  const [ready, setReady] = useState(false);

  // Resolve the session once on mount.
  useEffect(() => {
    void init();
  }, [init]);

  // Drive hydration off the resolved session.
  useEffect(() => {
    if (status === 'authed' && currentNs && !ready) {
      void hydrateAndStartSync(currentNs).then(() => setReady(true));
    }
    if (status !== 'authed' && ready) {
      stopSync();
      setReady(false);
    }
  }, [status, currentNs, ready]);

  // Tear sync down when the whole gate unmounts (hot-reload / page nav).
  useEffect(() => () => stopSync(), []);

  if (status === 'loading') return <Splash />;
  if (status !== 'authed' || !currentNs) return <SignInScreen />;
  if (!ready) return <Splash />;
  return <>{children}</>;
}

// Google's OAuth page refuses to load inside embedded webviews
// (403: disallowed_useragent) — which is exactly where taps from social bios
// land. Webview detection can't be exhaustive, so this is advisory-only: we
// show a hint when we're fairly sure, and NEVER disable the button on it
// (a false positive must not lock anyone out).
const IS_IN_APP = /Instagram|FBAN|FBAV|FB_IAB|TikTok|Snapchat|Line\//i.test(navigator.userAgent);

function SignInScreen() {
  const signInWithGoogle = useAccountStore((s) => s.signInWithGoogle);
  const googleEnabled = useAccountStore((s) => s.googleEnabled);
  const devAuth = useAccountStore((s) => s.devAuth);
  const init = useAccountStore((s) => s.init);

  // Surface ?auth=error / ?auth=state_mismatch returned by the callback —
  // computed once from the URL (initializer, not an effect-setState).
  const [authError] = useState<string | null>(() => {
    const a = new URLSearchParams(window.location.search).get('auth');
    if (!a) return null;
    return a === 'state_mismatch'
      ? 'sign-in expired — please try again'
      : 'sign-in failed — please try again';
  });

  // Clean the ?auth query so a reload doesn't keep the banner (no setState here).
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('auth')) {
      window.history.replaceState({}, '', window.location.pathname + window.location.hash);
    }
  }, []);

  return (
    // Scroll container + my-auto on <main> (NOT justify-center): centers the
    // card when the viewport is tall enough, degrades to a normal scroll when
    // it isn't (justify-center would clip the top edge off-screen instead).
    <div className="h-full overflow-y-auto bg-[var(--bg-1)]">
      <div className="relative flex min-h-full flex-col">
        {/* Subtle brand glow bleeding down from the top edge. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-72"
          style={{
            background:
              'radial-gradient(600px 300px at 50% -60px, var(--accent-soft), transparent 70%)',
          }}
        />
        <main className="mx-auto my-auto w-full max-w-[420px] px-6 pt-10 pb-[calc(2.5rem+env(safe-area-inset-bottom))] text-center md:grid md:max-w-[880px] md:grid-cols-2 md:grid-rows-[auto_auto] md:gap-x-12">
          <header className="md:col-start-1 md:row-start-1">
            <Brand />
            <h1 className="mt-3 text-2xl font-medium tracking-tighter2 text-[var(--text-0)]">
              design your tattoo sleeve.
            </h1>
            <p className="mx-auto mt-2 max-w-[340px] text-sm text-[var(--text-2)]">
              see the whole sleeve — on your own arm, to scale — before the needle.
            </p>
          </header>

          {/* Hero: the real og.png screenshot doubles as product proof. The
              frame classes live on an inner div because aspect+overflow on the
              <figure> itself would clip the figcaption out of existence. */}
          <figure className="mt-8 md:col-start-2 md:row-span-2 md:row-start-1 md:mt-0 md:self-center">
            <div className="aspect-[3/2] overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--bg-0)] shadow-soft">
              <img
                src="/og.png"
                width={1200}
                height={630}
                // object-right hides the broken left rail of the screenshot.
                className="h-full w-full object-cover object-right"
                loading="eager"
                fetchPriority="high"
                decoding="async"
                alt="AI-generated fine-line floral tattoo flash in the ink. flash screen — placeable pieces sized in cm"
              />
            </div>
            <figcaption className="mt-2 text-[11px] leading-snug text-[var(--text-3)]">
              real flash generated in ink. — every piece places on the 3D arm, to scale
            </figcaption>
          </figure>

          <div className="md:col-start-1 md:row-start-2">
            <ul className="mx-auto mt-8 w-fit space-y-3 text-left">
              <li className="flex items-start gap-3 text-sm text-[var(--text-1)]">
                <Sparkles
                  size={15}
                  strokeWidth={1.6}
                  className="mt-0.5 shrink-0 text-[var(--accent)]"
                />
                <span>generate flash with AI — or upload your own art</span>
              </li>
              <li className="flex items-start gap-3 text-sm text-[var(--text-1)]">
                <Rotate3d
                  size={15}
                  strokeWidth={1.6}
                  className="mt-0.5 shrink-0 text-[var(--accent)]"
                />
                <span>place it on a 3D model of your own arm, to scale</span>
              </li>
              <li className="flex items-start gap-3 text-sm text-[var(--text-1)]">
                <CalendarDays
                  size={15}
                  strokeWidth={1.6}
                  className="mt-0.5 shrink-0 text-[var(--accent)]"
                />
                <span>split the sleeve into bookable sittings</span>
              </li>
            </ul>

            <p className="mt-6 font-mono text-[11px] tracking-wide text-[var(--text-3)]">
              measure → generate → place → plan
            </p>

            {authError && (
              <p
                role="alert"
                className="mx-auto mt-6 w-full max-w-[280px] rounded border border-[rgba(212,162,74,.4)] bg-[rgba(212,162,74,.08)] px-3 py-2 text-xs text-[var(--warning)]"
              >
                {authError}
              </p>
            )}

            <div className="mx-auto mt-8 flex w-full max-w-[280px] flex-col gap-2">
              <button
                className="btn btn-primary justify-center gap-2 py-3"
                onClick={signInWithGoogle}
                disabled={!googleEnabled}
              >
                <GoogleMark />
                continue with Google
              </button>
              {IS_IN_APP && googleEnabled && (
                <p className="mt-1 text-[11px] leading-snug text-[var(--text-3)]">
                  {'in Instagram or TikTok? Google blocks sign-in inside in-app browsers — tap ⋯ and choose "open in browser".'}
                </p>
              )}
              {!googleEnabled && (
                <>
                  <p className="mt-1 text-[11px] text-[var(--text-3)]">
                    Google sign-in isn't configured on this server yet.
                  </p>
                  {/* Re-runs the /api/auth/config probe — covers the "server
                      came up before its env did" case without a full reload. */}
                  <button className="btn h-7 self-center px-3 text-xs" onClick={() => void init()}>
                    retry
                  </button>
                </>
              )}
              {devAuth && (
                <button
                  className="btn justify-center py-3"
                  onClick={() => {
                    window.location.href = '/api/auth/dev';
                  }}
                >
                  dev login (local)
                </button>
              )}
              {googleEnabled && (
                <p className="mt-1 text-[11px] leading-snug text-[var(--text-3)]">
                  we only use Google to sign you in — never to post or read your data.
                </p>
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}

function Splash() {
  return (
    <Backdrop>
      <Brand />
      <Loader2 size={18} strokeWidth={1.6} className="mt-6 animate-spin text-[var(--text-3)]" />
    </Backdrop>
  );
}

function Backdrop({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center bg-[var(--bg-1)] px-6 text-center no-select">
      {children}
    </div>
  );
}

function Brand() {
  return (
    // inline-flex so the row centers under text-center parents (sign-in) and
    // under Backdrop's items-center column (Splash) alike.
    <div className="inline-flex items-center gap-2 text-[var(--text-2)]">
      <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full bg-[var(--accent)]" />
      <span className="eyebrow">ink.</span>
    </div>
  );
}

function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.02-3.7H.96v2.34A9 9 0 0 0 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.98 10.72a5.4 5.4 0 0 1 0-3.44V4.94H.96a9 9 0 0 0 0 8.12l3.02-2.34z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.5.46 3.44 1.35l2.58-2.58C13.47.9 11.43 0 9 0A9 9 0 0 0 .96 4.94l3.02 2.34C4.68 5.16 6.66 3.58 9 3.58z"
      />
    </svg>
  );
}
