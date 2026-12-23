import { navigate } from '../lib/router';
import {
  Layers as LayersIcon,
  Library as LibraryIcon,
  CalendarDays,
  Users,
} from 'lucide-react';
import type { ReactNode } from 'react';

type Item = {
  key: string;
  label: string;
  route: Parameters<typeof navigate>[0];
  icon: ReactNode;
};

// Mirrors AppShell's 4-item NAV: studio / pieces / discover / sessions.
// Measurements + capture live in the header overflow menu on mobile — seven
// tabs made every target tiny and buried the two screens people actually
// bounce between (studio ↔ pieces).
const ITEMS: Item[] = [
  { key: 'studio', label: 'studio', route: 'studio', icon: <LayersIcon size={18} strokeWidth={1.6} /> },
  { key: 'pieces', label: 'pieces', route: 'pieces', icon: <LibraryIcon size={18} strokeWidth={1.6} /> },
  { key: 'discover', label: 'discover', route: 'discover', icon: <Users size={18} strokeWidth={1.6} /> },
  { key: 'sessions', label: 'sessions', route: 'sessions', icon: <CalendarDays size={18} strokeWidth={1.6} /> },
];

/**
 * Fixed four-tab bottom navigation for mobile: studio / pieces / discover /
 * sessions, highlighting the active route.
 * @category chrome
 */
export function MobileBottomNav({ route }: { route: string }) {
  return (
    <nav
      className="relative z-30 flex shrink-0 items-stretch justify-around bg-[var(--bg-1)]"
      style={{
        paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        borderTop: '1px solid var(--border)',
      }}
      aria-label="primary"
    >
      {ITEMS.map((it) => {
        const active = route === it.key;
        return (
          <button
            key={it.key}
            onClick={() => navigate(it.route)}
            aria-current={active ? 'page' : undefined}
            className={
              'flex flex-1 flex-col items-center justify-center gap-0.5 py-2.5 transition-colors ' +
              (active
                ? 'text-[var(--accent)]'
                : 'text-[var(--text-2)] active:text-[var(--text-0)]')
            }
          >
            <span
              className={
                'flex h-6 w-6 items-center justify-center rounded-md ' +
                (active ? 'bg-[var(--accent-soft)]' : '')
              }
            >
              {it.icon}
            </span>
            <span className="text-[10px] tracking-tight">{it.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
