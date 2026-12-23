import { create } from 'zustand';

/**
 * Account = a verified Google identity. The browser holds NO credential — auth
 * is an httpOnly session cookie the server set on Google login, sent
 * automatically on same-origin requests. This store just mirrors the server's
 * answer to `/api/auth/me`.
 *
 * `currentNs` is the per-account namespace (a 64-hex string the server derives
 * from the Google subject). It is NOT a secret and never authenticates anything
 * — it's only used to scope this account's localStorage cache (see
 * namespacedStorage) and as the sync identity key. The session cookie is the
 * credential.
 */
type User = { name?: string; email?: string; picture?: string };
type AuthStatus = 'loading' | 'authed' | 'anon';

type AccountState = {
  /** Current account namespace, or null when signed out. */
  currentNs: string | null;
  /** The signed-in user's Google profile, or null. */
  user: User | null;
  /**
   * This account's claimed @handle, or null until one is claimed. Mirrors
   * /api/auth/me (the server reads it from the account record, so renames on
   * another device show up on the next init). draftBinding reads it for
   * lastEditedBy attribution; the share dialog requires it before sharing.
   */
  handle: string | null;
  status: AuthStatus;
  /** Whether the server has Google OAuth configured (drives the sign-in UI). */
  googleEnabled: boolean;
  /** Whether the server exposes the dev login (local/e2e only). */
  devAuth: boolean;
  /** Fetch /api/auth/me and update status. Called once by the gate on mount. */
  init: () => Promise<void>;
  /** Update the cached handle (after a successful claim/rename in settings). */
  setHandle: (handle: string | null) => void;
  /** Begin the Google OAuth redirect. */
  signInWithGoogle: () => void;
  /** Sign out (clears the server session + cookie, then reloads to the gate). */
  signOut: () => void;
  /** Back-compat alias for the settings/nav "lock" actions → sign out. */
  lock: () => void;
};

export const useAccountStore = create<AccountState>()((set) => ({
  currentNs: null,
  user: null,
  handle: null,
  status: 'loading',
  googleEnabled: false,
  devAuth: false,

  init: async () => {
    try {
      const r = await fetch('/api/auth/me', { credentials: 'same-origin' });
      const j = (await r.json()) as {
        authenticated?: boolean;
        ns?: string;
        user?: User;
        handle?: string | null;
        googleEnabled?: boolean;
        devAuth?: boolean;
      };
      if (j.authenticated && j.ns) {
        set({
          currentNs: j.ns,
          user: j.user ?? null,
          handle: typeof j.handle === 'string' ? j.handle : null,
          status: 'authed',
        });
      } else {
        set({
          currentNs: null,
          user: null,
          handle: null,
          status: 'anon',
          googleEnabled: !!j.googleEnabled,
          devAuth: !!j.devAuth,
        });
      }
    } catch {
      // Server unreachable (transient network blip / cold start). Present the
      // signed-out screen rather than spin — but optimistically ENABLE Google
      // sign-in instead of leaving googleEnabled:false. A failed /api/auth/me
      // says nothing about whether Google is configured; defaulting to disabled
      // turned a momentary fetch error into a permanent dead-end ("sign-in
      // isn't configured" + a disabled button). Letting the user click means a
      // real OAuth attempt surfaces a real error if one exists, instead of a
      // hard wall on every flaky-network first load.
      set({ status: 'anon', googleEnabled: true });
    }
  },

  setHandle: (handle) => set({ handle }),

  signInWithGoogle: () => {
    window.location.href = '/api/auth/google';
  },
  signOut: () => {
    window.location.href = '/api/auth/logout';
  },
  lock: () => {
    window.location.href = '/api/auth/logout';
  },
}));
