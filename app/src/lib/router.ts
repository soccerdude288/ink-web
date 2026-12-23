import { useEffect, useState } from 'react';

export type Route =
  | { name: 'measurements' }
  | { name: 'studio' }
  // "pieces" absorbed the old flash + library screens: one place to create,
  // browse, and manage art. `create` opens the create panel on arrival;
  // `chat: 'sleeve'` additionally lands it on the chat lane in sleeve-plan
  // mode (the studio plan tab's "plan my sleeve" CTA).
  | { name: 'pieces'; create?: boolean; chat?: 'sleeve' }
  | { name: 'discover' }
  | { name: 'sessions' }
  | { name: 'capture' }
  | { name: 'sandbox' };

const parse = (hash: string): Route => {
  const [h, query = ''] = hash.replace(/^#\/?/, '').split('?');
  switch (h) {
    case 'measurements':
      return { name: 'measurements' };
    case 'studio':
      return { name: 'studio' };
    // Legacy aliases: old bookmarks / deep links keep working. '#/flash' was
    // "go make something", so it lands on pieces with the create panel open.
    case 'flash':
      return { name: 'pieces', create: true };
    case 'library':
      return { name: 'pieces' };
    case 'pieces': {
      // '#/pieces?create' → open the create panel (URLSearchParams treats a
      // bare 'create' key the same as 'create=1'). '&chat=sleeve' → open it
      // on the chat lane in sleeve mode.
      const params = new URLSearchParams(query);
      if (!params.has('create')) return { name: 'pieces' };
      return params.get('chat') === 'sleeve'
        ? { name: 'pieces', create: true, chat: 'sleeve' }
        : { name: 'pieces', create: true };
    }
    case 'discover':
      return { name: 'discover' };
    case 'sessions':
      return { name: 'sessions' };
    case 'capture':
      return { name: 'capture' };
    case 'sandbox':
      return { name: 'sandbox' };
    default:
      // Empty/unknown hash lands on the studio — the arm canvas is the app's
      // home now; measurements is reachable from the header/overflow menu.
      return { name: 'studio' };
  }
};

export const navigate = (name: Route['name']) => {
  window.location.hash = `#/${name}`;
};

/**
 * Jump to pieces with the create panel open. Kept as its own helper (rather
 * than overloading navigate) so callers don't hand-build query strings.
 * `{ chat: 'sleeve' }` opens straight onto the chat lane in sleeve-plan mode.
 * (Callers may also pass this bare as an onClick handler — the MouseEvent has
 * no `chat` key, so it degrades to the plain open.)
 */
export const openCreatePanel = (opts?: { chat?: 'sleeve' }) => {
  window.location.hash =
    opts?.chat === 'sleeve' ? '#/pieces?create&chat=sleeve' : '#/pieces?create';
};

export const useRoute = (): Route => {
  const [route, setRoute] = useState<Route>(() => parse(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parse(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
};
