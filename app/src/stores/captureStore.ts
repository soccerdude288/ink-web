import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { namespacedLocalStorage } from '../lib/storage/namespacedStorage';

export type CaptureMode = 'existing' | 'measure' | 'reference';

// NOTE: CapturedItem used to carry `autoSegmentPending` — write-only vaporware
// for a segmentation pass that never shipped (the convert path in
// lib/captureToPiece.ts is what actually happens to a capture now). Dropped
// from the type; the stray key in old synced docs is ignored harmlessly by the
// wholesale-copy adopt path.
export type CapturedItem = {
  id: string;
  mode: CaptureMode;
  blobKey: string;
  /** Captured wall-clock time (ms). */
  createdAt: number;
  /** Calibration in effect at capture time (measure mode only). */
  pxPerCm?: number;
};

type CaptureState = {
  pxPerCm: number | null;
  calibratedAt: number | null;
  /** Diameter (cm) of the coin/card used for the last calibration. */
  calibratedWithCm: number | null;
  capturedBlobs: CapturedItem[];
  setCalibration: (pxPerCm: number, knownCm: number) => void;
  clearCalibration: () => void;
  addCapture: (item: Omit<CapturedItem, 'id' | 'createdAt'>) => string;
  /** Patch an existing capture with a calibration result. Desktop calibrate
   *  used to addCapture() a SECOND record for the same blob just to attach
   *  px/cm — this updates the one that's already there instead. */
  setCapturePxPerCm: (id: string, pxPerCm: number) => void;
  removeCapture: (id: string) => void;
  reset: () => void;
};

function uid(): string {
  const g = globalThis as unknown as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export const useCaptureStore = create<CaptureState>()(
  persist(
    (set) => ({
      pxPerCm: null,
      calibratedAt: null,
      calibratedWithCm: null,
      capturedBlobs: [],
      setCalibration: (pxPerCm, knownCm) =>
        set({
          pxPerCm,
          calibratedAt: Date.now(),
          calibratedWithCm: knownCm,
        }),
      clearCalibration: () =>
        set({ pxPerCm: null, calibratedAt: null, calibratedWithCm: null }),
      addCapture: (item) => {
        const id = uid();
        set((s) => ({
          capturedBlobs: [
            { id, createdAt: Date.now(), ...item },
            ...s.capturedBlobs,
          ],
        }));
        return id;
      },
      setCapturePxPerCm: (id, pxPerCm) =>
        set((s) => ({
          capturedBlobs: s.capturedBlobs.map((c) =>
            c.id === id ? { ...c, pxPerCm } : c,
          ),
        })),
      removeCapture: (id) =>
        set((s) => ({
          capturedBlobs: s.capturedBlobs.filter((c) => c.id !== id),
        })),
      reset: () =>
        set({
          pxPerCm: null,
          calibratedAt: null,
          calibratedWithCm: null,
          capturedBlobs: [],
        }),
    }),
    {
      name: 'ink.capture',
      storage: namespacedLocalStorage(),
      skipHydration: true,
    },
  ),
);
