import type { Arm } from './types';

// Landmarks down the arm with their circumference (cm).
// The unwrapped canvas width at each landmark equals its circumference.
export type LandmarkRow = {
  key: 'shoulder' | 'bicep' | 'elbow' | 'forearm' | 'wrist';
  /** Distance from shoulder (cm). */
  yCm: number;
  /** Circumference at this landmark (cm) — equals canvas width at this y. */
  widthCm: number;
};

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Total arm length in cm. */
export const totalLengthCm = (arm: Arm) =>
  arm.length.shoulderToElbow + arm.length.elbowToWrist;

/**
 * Bicep and forearm don't get individual distances in the spec — we distribute
 * them as 50% of their segment (shoulder→elbow and elbow→wrist respectively).
 * This is enough for the prototype and matches a reasonable tape measurement.
 */
export const landmarks = (arm: Arm): LandmarkRow[] => {
  const sToE = arm.length.shoulderToElbow;
  const eToW = arm.length.elbowToWrist;
  return [
    { key: 'shoulder', yCm: 0, widthCm: arm.circumference.shoulder },
    { key: 'bicep', yCm: sToE * 0.5, widthCm: arm.circumference.bicep },
    { key: 'elbow', yCm: sToE, widthCm: arm.circumference.elbow },
    { key: 'forearm', yCm: sToE + eToW * 0.5, widthCm: arm.circumference.forearm },
    { key: 'wrist', yCm: sToE + eToW, widthCm: arm.circumference.wrist },
  ];
};

/**
 * Returns the canvas width (cm) at vertical position y (cm from shoulder),
 * linearly interpolating between the surrounding landmarks. Beyond the
 * extremes, clamps to the nearest landmark width.
 */
export const widthAtY = (arm: Arm, y: number): number => {
  const rows = landmarks(arm);
  if (y <= rows[0].yCm) return rows[0].widthCm;
  if (y >= rows[rows.length - 1].yCm) return rows[rows.length - 1].widthCm;
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i];
    const b = rows[i + 1];
    if (y >= a.yCm && y <= b.yCm) {
      const t = (y - a.yCm) / (b.yCm - a.yCm);
      return lerp(a.widthCm, b.widthCm, t);
    }
  }
  return rows[rows.length - 1].widthCm;
};

/** The overall trapezoid bounding box (cm). Used as the design coordinate space. */
export const trapezoidBounds = (arm: Arm) => {
  const rows = landmarks(arm);
  const maxWidth = Math.max(...rows.map((r) => r.widthCm));
  const height = rows[rows.length - 1].yCm;
  return { widthCm: maxWidth, heightCm: height, rows };
};
