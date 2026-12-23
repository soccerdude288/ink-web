import type { Units } from './types';

export const CM_PER_IN = 2.54;

export const toCm = (value: number, units: Units) =>
  units === 'cm' ? value : value * CM_PER_IN;

export const fromCm = (cm: number, units: Units) =>
  units === 'cm' ? cm : cm / CM_PER_IN;

/** Suffix to print next to a converted length. */
export const unitLabel = (units: Units) => (units === 'cm' ? 'cm' : 'in');

export const fmt = (n: number | null | undefined, decimals = 1) => {
  // Global isFinite(null) returns true (Number(null) === 0); use Number.isFinite
  // so null/undefined/NaN/Infinity all fall to the placeholder. Without this,
  // a stale server payload with `angleDeg: null` would crash Inspector.
  if (n == null || !Number.isFinite(n)) return '—';
  return n.toFixed(decimals);
};

/**
 * A cm value rendered in the user's chosen units, rounded for display.
 *
 * Everything is STORED in cm; only the presentation converts. Reach for this
 * (or fromCm) at every call site that prints a length — the units toggle used
 * to change Measurements alone while the studio, inspector, layer rows and
 * piece cards all kept saying "cm" regardless.
 */
export const lengthIn = (cm: number, units: Units, decimals = 1) =>
  `${fmt(fromCm(cm, units), decimals)} ${unitLabel(units)}`;
