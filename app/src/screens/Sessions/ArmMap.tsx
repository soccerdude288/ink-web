import { useMemo } from 'react';
import { useArmStore } from '../../stores/armStore';
import { useDesignStore } from '../../stores/designStore';
import { landmarks, totalLengthCm, trapezoidBounds } from '../../lib/unwrap';

export type ArmMapSession = {
  id: string;
  color: string;
  layerIds: string[];
};

type Props = {
  sessions: ArmMapSession[];
  activeId?: string | null;
  onPick?: (id: string) => void;
};

const SVG_W = 200;
const SVG_H = 360;
const PAD_TOP = 18;
const PAD_BOTTOM = 18;
const cx = SVG_W / 2;

// Render diameter from circumference for an anatomical proportion.
const halfWidthPx = (circ: number, cmToPx: number) => (circ / Math.PI / 2) * cmToPx * 1.55;

/**
 * Sessions arm map — a small schematic of the user's arm with one zone per
 * session, positioned at the centroid (in arm-y space) of the pieces assigned
 * to that session. Sessions with no pieces are not drawn on the arm; the
 * caller can render them as floating chips alongside.
 */
export function ArmMap({ sessions, activeId, onPick }: Props) {
  const arm = useArmStore((s) => s.arm);
  const layers = useDesignStore((s) => s.layers);

  const rows = useMemo(() => landmarks(arm), [arm]);
  const heightCm = useMemo(() => totalLengthCm(arm), [arm]);
  const bounds = useMemo(() => trapezoidBounds(arm), [arm]);
  void bounds;

  const innerH = SVG_H - PAD_TOP - PAD_BOTTOM;
  const cmToPx = innerH / Math.max(heightCm, 1);

  const armPath = useMemo(() => {
    const left = rows.map((r) => ({
      x: cx - halfWidthPx(r.widthCm, cmToPx),
      y: PAD_TOP + r.yCm * cmToPx,
    }));
    const right = [...rows].reverse().map((r) => ({
      x: cx + halfWidthPx(r.widthCm, cmToPx),
      y: PAD_TOP + r.yCm * cmToPx,
    }));
    return smoothPath([...left, ...right], true);
  }, [rows, cmToPx]);

  // Position each session zone at the centroid of its assigned layers (y) and
  // at the front of the arm (x ≈ centerline). Radius scales with piece count.
  const zones = sessions
    .map((s) => {
      const sessionLayers = s.layerIds
        .map((id) => layers.find((l) => l.id === id))
        .filter(Boolean) as typeof layers;
      if (sessionLayers.length === 0) return null;
      const meanY =
        sessionLayers.reduce((acc, l) => acc + (l.y + l.heightCm / 2), 0) / sessionLayers.length;
      const sizeFromPieces = 12 + Math.min(22, sessionLayers.length * 6);
      return {
        ...s,
        y: PAD_TOP + meanY * cmToPx,
        r: sizeFromPieces,
        count: sessionLayers.length,
      };
    })
    .filter(Boolean) as Array<ArmMapSession & { y: number; r: number; count: number }>;

  return (
    <svg viewBox={`0 0 ${SVG_W} ${SVG_H}`} className="block h-full w-full">
      <defs>
        <linearGradient id="armMapGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#262a2f" />
          <stop offset="100%" stopColor="#1a1c1f" />
        </linearGradient>
      </defs>

      <path d={armPath} fill="url(#armMapGrad)" stroke="#3a3f47" strokeWidth="1" />

      {/* landmark ticks — faint */}
      {rows.map((r) => {
        const y = PAD_TOP + r.yCm * cmToPx;
        return (
          <line
            key={r.key}
            x1={cx - halfWidthPx(r.widthCm, cmToPx)}
            x2={cx + halfWidthPx(r.widthCm, cmToPx)}
            y1={y}
            y2={y}
            stroke="rgba(231,86,58,0.16)"
            strokeDasharray="2 4"
          />
        );
      })}

      {/* zones */}
      {zones.map((z, i) => {
        const active = activeId === z.id;
        // Stagger zones horizontally slightly so overlapping y values don't perfectly stack.
        const offsetX = ((i % 2 === 0 ? -1 : 1) * (i > 1 ? 8 : 0));
        return (
          <g
            key={z.id}
            className="cursor-pointer"
            onClick={() => onPick?.(z.id)}
          >
            <circle
              cx={cx + offsetX}
              cy={z.y}
              r={z.r + 3}
              fill={z.color}
              opacity={active ? 0.22 : 0.12}
            />
            <circle
              cx={cx + offsetX}
              cy={z.y}
              r={z.r}
              fill={`${z.color}33`}
              stroke={z.color}
              strokeWidth={active ? 1.6 : 1.1}
            />
            <text
              x={cx + offsetX}
              y={z.y + 4}
              textAnchor="middle"
              fontSize="11"
              fontFamily="JetBrains Mono, monospace"
              fill={z.color}
            >
              s{sessions.findIndex((s) => s.id === z.id) + 1}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function smoothPath(pts: { x: number; y: number }[], close = false) {
  if (pts.length === 0) return '';
  let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i === 0 ? 0 : i - 1];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2 < pts.length ? i + 2 : i + 1];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  if (close) d += ' Z';
  return d;
}
