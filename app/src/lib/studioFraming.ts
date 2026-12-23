// Camera framing for the Studio arm — the "payoff navigates you" rule. Payoff flows (place a piece, commit a sleeve plan) call
// frameStudioAt(angleDeg); the Studio arm consumes the request via
// stores/studioViewStore — a live azimuth tween when the arm is already
// mounted (Studio no longer remounts per
// navigation), or a mount-time initial pose otherwise. The store's
// `consumedSeq` watermark preserves the old one-shot semantics: a request is
// consumed exactly once, and requests expire after a short TTL so a frame
// queued for a navigation that never mounted the arm can't spring a stale
// camera jump minutes later.
//
// This module survives as a thin shim so every caller (PieceSheet,
// AssistantConversation, RefineThreadModal) keeps compiling untouched.

import { useStudioViewStore } from '../stores/studioViewStore';

/** Ask the Studio arm to face `angleDeg` (Layer.angleDeg convention). */
export function frameStudioAt(angleDeg: number): void {
  useStudioViewStore.getState().requestFrame(angleDeg);
}

/**
 * Circular mean of a set of layer angles — where a committed sleeve blockout
 * "mostly is", for pointing the camera at it. Angles on opposite sides cancel;
 * when they cancel to nothing, the first angle wins (any placed piece beats
 * the bare default side).
 */
export function meanAngleDeg(angles: number[]): number | null {
  if (angles.length === 0) return null;
  let x = 0;
  let y = 0;
  for (const a of angles) {
    const r = (a * Math.PI) / 180;
    x += Math.cos(r);
    y += Math.sin(r);
  }
  if (Math.hypot(x, y) < 1e-6) return angles[0];
  return (Math.atan2(y, x) * 180) / Math.PI;
}
