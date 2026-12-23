// Studio-owned overlay riser. The mobile canvas
// layer now fills the whole workspace (the StudioSheet floats OVER it), so the
// bottom-anchored overlays Studio itself renders — the empty-state cards and
// the gesture coach — must ride the sheet's visible edge exactly like Arm3D's
// dock does: translated up by the sheet's visible height with the same 260ms
// curve, hidden at full (only a 56px canvas sliver remains — context, not a
// workbench).
//
// pointer-events: none on the riser so the full-workspace wrapper never
// blocks canvas gestures; interactive children opt back in with
// pointer-events-auto (the empty-state cards already do; the coach mark's
// button sets it explicitly).

import type { ReactNode } from 'react';

export function ChromeRiser({
  insetPx,
  hidden,
  children,
}: {
  /** Sheet visible height in px — overlays translate up by exactly this. */
  insetPx: number;
  /** True at the full snap: fade + disable (visibility guarantees no taps). */
  hidden?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className="pointer-events-none absolute inset-0 z-10 motion-reduce:!transition-none"
      style={{
        transform: `translateY(${-insetPx}px)`,
        opacity: hidden ? 0 : 1,
        visibility: hidden ? 'hidden' : undefined,
        transition:
          'transform 260ms cubic-bezier(0.32, 0.72, 0, 1), opacity 120ms ease, visibility 0s ' +
          (hidden ? '120ms' : '0s'),
      }}
    >
      {children}
    </div>
  );
}
