import { create } from 'zustand';

// Promise-based confirmation dialog. Replaces blocking window.confirm() and
// guards destructive actions (delete collection, discard photo) with an
// on-brand modal. Call `await confirm({...})` from anywhere; it resolves to a
// boolean. A single <ConfirmHost> renders the active request.
export type ConfirmOptions = {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
};

type ConfirmState = {
  current: (ConfirmOptions & { resolve: (ok: boolean) => void }) | null;
  open: (opts: ConfirmOptions) => Promise<boolean>;
  close: (ok: boolean) => void;
};

export const useConfirmStore = create<ConfirmState>((set, get) => ({
  current: null,
  open: (opts) =>
    new Promise<boolean>((resolve) => {
      // If a dialog is already open, resolve it as cancelled before replacing.
      const prev = get().current;
      if (prev) prev.resolve(false);
      set({ current: { ...opts, resolve } });
    }),
  close: (ok) => {
    const cur = get().current;
    if (cur) cur.resolve(ok);
    set({ current: null });
  },
}));

export const confirm = (opts: ConfirmOptions) => useConfirmStore.getState().open(opts);
