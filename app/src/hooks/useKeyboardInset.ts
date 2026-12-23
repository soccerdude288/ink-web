import { useEffect, useState } from 'react';

/**
 * Height in px of the on-screen keyboard currently covering the layout
 * viewport, derived from visualViewport (0 when the keyboard is closed or
 * the browser resizes the layout viewport itself, as Android usually does).
 *
 * iOS Safari does NOT resize the layout viewport when the keyboard opens —
 * fixed/bottom-anchored elements keep their position and end up hidden
 * behind the keyboard. Consumers should translate or pad by this value:
 *
 *   const kb = useKeyboardInset();
 *   <div style={{ transform: `translateY(-${kb}px)` }} …>   // pinned bars
 *   <div style={{ paddingBottom: kb }} …>                    // sheets
 *
 * Values are rounded and small jitters (<2px) are ignored so scroll-linked
 * visualViewport noise doesn't re-render consumers per frame.
 */
export function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    let last = 0;
    const update = () => {
      // The keyboard shrinks the visual viewport but not the layout viewport;
      // offsetTop accounts for the visual viewport being scrolled down.
      const covered = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      if (Math.abs(covered - last) < 2) return;
      last = covered;
      setInset(covered);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
  return inset;
}
