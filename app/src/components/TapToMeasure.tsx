import { useCallback, useRef, useState } from 'react';
import type { Point } from '../lib/calibration';
import { distancePx } from '../lib/calibration';

// A focused two-tap surface over a still image. The user taps two points; we
// report the pixel distance (and the raw points) up so the caller can convert
// to cm via the measureFromPhoto helpers.
//
// This mirrors CalibrationOverlay's two-tap interaction (tap edge → tap
// opposite edge → re-tap restarts) but is a small standalone surface: the
// calibration overlay also owns coin-preset/known-cm controls + the px/cm
// readout, and it's tightly coupled to its absolute-fill camera container and
// confirm/cancel action bar. Rather than fork it, this shares only the cheap,
// dependency-free bits — the Point type and distancePx — and keeps its own
// minimal tap logic. Points are captured in the rendered image's own pixel
// space (offset within the element), matching how the calibration scale was
// derived, so both distances live in the same coordinate system.

type Props = {
  imageUrl: string;
  // Called once both points are placed (and again on each re-tap that
  // re-completes the pair). pixelDist is the straight-line distance.
  onMeasured: (pixelDist: number, p1: Point, p2: Point) => void;
  testId?: string;
};

/**
 * Two-tap measuring surface over a still image: tap two points, get the
 * straight-line pixel distance (re-tap restarts the pair).
 * @category capture
 */
export function TapToMeasure({ imageUrl, onMeasured, testId = 'tap-to-measure' }: Props) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [points, setPoints] = useState<Point[]>([]);

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const pt: Point = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      // Same restart behaviour as CalibrationOverlay: after two points, a third
      // tap starts a fresh pair.
      const next = points.length >= 2 ? [pt] : [...points, pt];
      setPoints(next);
      if (next.length === 2) {
        onMeasured(distancePx(next[0], next[1]), next[0], next[1]);
      }
    },
    [points, onMeasured],
  );

  const reset = useCallback(() => setPoints([]), []);

  return (
    <div className="flex flex-col items-start gap-2">
      <div
        ref={surfaceRef}
        data-testid={testId}
        onClick={handleClick}
        className="relative inline-block cursor-crosshair touch-none select-none overflow-hidden rounded-md border border-[var(--border)] bg-black"
      >
        <img
          src={imageUrl}
          alt="calibrated measurement photo"
          className="block max-w-full"
          draggable={false}
        />
        <svg className="pointer-events-none absolute inset-0 h-full w-full">
          {points.length === 2 && (
            <line
              x1={points[0].x}
              y1={points[0].y}
              x2={points[1].x}
              y2={points[1].y}
              stroke="#e7563a"
              strokeWidth={1.5}
              strokeDasharray="4 4"
            />
          )}
          {points.map((p, i) => (
            <g key={i} data-testid={`${testId}-point-${i}`}>
              <circle cx={p.x} cy={p.y} r={11} fill="rgba(231,86,58,0.18)" stroke="#e7563a" strokeWidth={1.2} />
              <circle cx={p.x} cy={p.y} r={3} fill="#e7563a" />
            </g>
          ))}
        </svg>
      </div>
      {points.length > 0 && (
        <button type="button" className="btn h-7 px-2 text-[11px]" data-testid={`${testId}-reset`} onClick={reset}>
          reset taps
        </button>
      )}
    </div>
  );
}
