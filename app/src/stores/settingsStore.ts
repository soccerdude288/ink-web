import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { namespacedLocalStorage } from '../lib/storage/namespacedStorage';

export type ProviderId = 'fal' | 'placeholder';

type SettingsState = {
  apiKey: string | null;
  providerId: ProviderId;
  /**
   * Optional self-set handle for the Discover feed. Appears alongside tiles
   * you've shared. Blank → "anonymous". Mutable; only NEW tiles snapshot it,
   * so renaming yourself doesn't rewrite history.
   */
  displayName: string;
  /** First-run welcome banner dismissed? Local-device preference (not synced). */
  onboardingDismissed: boolean;
  /**
   * Measurements is no longer the landing screen, so new users may never see
   * the calibrate flow. This tracks whether the one-time "calibrate your arm"
   * nudge has been shown. Per-device (not synced) — each device nudges once.
   */
  calibrateNudgeShown: boolean;
  /**
   * The studio's "a blank canvas" first-run card can be dismissed with its ✕.
   * Per-device + permanent: once someone closes it they know the add-a-piece
   * flow, and re-showing it on every fresh draft (the multi-draft era makes
   * empty surfaces routine) just camps over the mannequin.
   */
  studioEmptyDismissed: boolean;
  /**
   * One-time gesture coach mark ("drag to move · corner to resize · twist to
   * rotate") shown on the FIRST layer selection ever. Per-device + permanent:
   * once it has been seen (dismissed or timed out) it never shows again.
   */
  gestureCoachShown: boolean;
  /**
   * Last-used flash variant count (the create form's "variants" pills). A
   * user who dials this down to 1 to control spend must NOT get silently
   * re-armed at the most expensive default (6) after a run completes or the
   * screen remounts — so the choice persists per-device and seeds the form.
   */
  lastVariantCount: number;
  setApiKey: (key: string | null) => void;
  setProviderId: (id: ProviderId) => void;
  setDisplayName: (name: string) => void;
  dismissOnboarding: () => void;
  setCalibrateNudgeShown: (shown: boolean) => void;
  dismissStudioEmpty: () => void;
  setGestureCoachShown: () => void;
  setLastVariantCount: (n: number) => void;
};

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      apiKey: null,
      providerId: 'placeholder',
      displayName: '',
      onboardingDismissed: false,
      calibrateNudgeShown: false,
      studioEmptyDismissed: false,
      gestureCoachShown: false,
      // Default 6 so a full first batch fills the 2-up grid (matches e2e).
      lastVariantCount: 6,
      setApiKey: (apiKey) =>
        set({
          apiKey: apiKey && apiKey.length > 0 ? apiKey : null,
          providerId: apiKey && apiKey.length > 0 ? 'fal' : 'placeholder',
        }),
      setProviderId: (providerId) => set({ providerId }),
      setDisplayName: (displayName) => set({ displayName }),
      dismissOnboarding: () => set({ onboardingDismissed: true }),
      setCalibrateNudgeShown: (calibrateNudgeShown) => set({ calibrateNudgeShown }),
      dismissStudioEmpty: () => set({ studioEmptyDismissed: true }),
      setGestureCoachShown: () => set({ gestureCoachShown: true }),
      setLastVariantCount: (lastVariantCount) => set({ lastVariantCount }),
    }),
    {
      name: 'ink.settings',
      storage: namespacedLocalStorage(),
      skipHydration: true,
    },
  ),
);
