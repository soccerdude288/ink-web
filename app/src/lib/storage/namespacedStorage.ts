import { createJSONStorage, type PersistStorage } from 'zustand/middleware';
import { useAccountStore } from '../../stores/accountStore';

/**
 * Zustand persist storage adapter that prepends the current account
 * namespace to every key. When no account is active, reads
 * return null and writes are dropped — so a still-mounted store can't
 * leak data into a "logged out" state.
 *
 * Pair with `skipHydration: true` on the store's persist config and
 * call `useFooStore.persist.rehydrate()` whenever the account changes.
 */
export function namespacedLocalStorage<T>(): PersistStorage<T> | undefined {
  return createJSONStorage<T>(() => ({
    getItem: (name: string): string | null => {
      const ns = useAccountStore.getState().currentNs;
      if (!ns) return null;
      return localStorage.getItem(`${ns}:${name}`);
    },
    setItem: (name: string, value: string): void => {
      const ns = useAccountStore.getState().currentNs;
      if (!ns) return;
      localStorage.setItem(`${ns}:${name}`, value);
    },
    removeItem: (name: string): void => {
      const ns = useAccountStore.getState().currentNs;
      if (!ns) return;
      localStorage.removeItem(`${ns}:${name}`);
    },
  }));
}
