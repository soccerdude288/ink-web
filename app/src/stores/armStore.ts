import { create } from 'zustand';
import type { Arm, Side, Units } from '../lib/types';
import { DEFAULT_ARM } from '../lib/arm';

// In-memory VIEW of the active draft's arm — no persist layer. The drafts
// store (stores/draftsStore.ts) owns persistence; lib/draftBinding.ts loads
// the active draft in and writes every edit through. The public API is
// unchanged, so all consumers keep working as before the multi-draft split.

type ArmState = {
  arm: Arm;
  setSide: (side: Side) => void;
  setUnits: (units: Units) => void;
  setCircumference: (key: keyof Arm['circumference'], cm: number) => void;
  setLength: (key: keyof Arm['length'], cm: number) => void;
  reset: () => void;
};

export const useArmStore = create<ArmState>()((set) => ({
  arm: DEFAULT_ARM,
  setSide: (side) => set((s) => ({ arm: { ...s.arm, side } })),
  setUnits: (units) => set((s) => ({ arm: { ...s.arm, units } })),
  setCircumference: (key, cm) =>
    set((s) => ({
      arm: {
        ...s.arm,
        circumference: { ...s.arm.circumference, [key]: cm },
      },
    })),
  setLength: (key, cm) =>
    set((s) => ({
      arm: {
        ...s.arm,
        length: { ...s.arm.length, [key]: cm },
      },
    })),
  reset: () => set({ arm: DEFAULT_ARM }),
}));
