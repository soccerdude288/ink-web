// Shared flash-generation option lists + size presets.
//
// This module is the SOLE canonical source for STYLES / SUBJECTS /
// SUBJECT_MOTIFS / SIZE_PRESETS / COMPOSITIONS / TONES / FILLS, so the
// conversational assistant (spec card + client generator) and the Flash screen
// speak the same vocabulary. The values MUST stay in sync with the descriptor
// keys in lib/ai/prompt.ts (STYLE_DESCRIPTOR, SUBJECT_DESCRIPTOR, …).
//
// NOTE: Flash/index.tsx still declares its own (identical) copies until its
// pieces-merge refactor lands and imports from here. Until then, if you add a
// style/subject/size/motif, update both.

import type { Units } from '../types';
import { fromCm, unitLabel } from '../units';
import type {
  FlashComposition,
  FlashLineWeight,
  FlashFill,
  FlashOrientation,
  FlashSubject,
  FlashTone,
} from './types';

// Order is roughly "most asked for" first — this list is rendered as chips and
// the first few get seen. Every entry needs a matching STYLE_DESCRIPTOR in
// lib/ai/prompt.ts and a FILL_FOR_STYLE entry in screens/Pieces/CreatePanel.tsx.
export const STYLES = [
  'Fine line',
  'American traditional',
  'Neo-trad',
  'Blackwork',
  'Japanese',
  'Chicano',
  'Realism',
  'Engraving',
  'Dotwork',
  'Ornamental',
  'Script',
  'Trash polka',
  'Sketch',
] as const;

export const SUBJECTS: { id: FlashSubject; label: string }[] = [
  { id: 'auto', label: 'auto' },
  { id: 'botanical', label: 'floral · botanical' },
  { id: 'animal', label: 'animal · creature' },
  { id: 'portrait', label: 'portrait · person' },
  { id: 'lettering', label: 'lettering · script' },
  { id: 'geometric', label: 'geometric' },
  { id: 'object', label: 'object · symbol' },
];

// Suggested motif chips per subject. Optional anchors — the freeform prompt is
// the primary driver. Switching subject swaps which suggestions show.
export const SUBJECT_MOTIFS: Record<FlashSubject, string[]> = {
  auto: ['rose', 'wolf', 'snake', 'dagger', 'moth', 'mountain range', 'koi', 'hourglass'],
  botanical: [
    'peony',
    'lily of the valley',
    'fern',
    'morning glory',
    'hawthorn',
    'sunflower',
    'wildflowers',
    'ivy',
  ],
  animal: ['wolf', 'snake', 'koi', 'swallow', 'raven', 'tiger', 'butterfly', 'bee', 'horse', 'octopus'],
  portrait: ['woman portrait', 'child portrait', 'classical statue', 'saint', 'mother and child'],
  lettering: ['single word', 'quote banner', 'roman numerals', 'monogram', 'gothic blackletter'],
  geometric: ['mandala', 'sacred geometry', 'dotwork circle', 'linework grid', 'optical pattern'],
  object: ['dagger', 'anchor', 'hourglass', 'compass', 'clock', 'key', 'lantern', 'ship', 'sword'],
};

export const COMPOSITIONS: FlashComposition[] = ['centered', 'wrapping', 'banner'];
export const TONES: FlashTone[] = ['masculine', 'neutral', 'feminine'];
// Line weight is its own axis rather than an implication of `tone` — bundling
// them made "bold and ornate" impossible to ask for.
export const LINE_WEIGHTS: FlashLineWeight[] = ['fine', 'medium', 'bold'];
export const FILLS: FlashFill[] = ['outline', 'outline+greywash', 'solid', 'color'];

export type SizePreset = {
  key: string;
  label: string;
  widthCm: number;
  heightCm: number;
  orientation: FlashOrientation;
  description: string;
};

export const SIZE_PRESETS: SizePreset[] = [
  {
    key: 'standard',
    label: 'standard',
    widthCm: 9,
    heightCm: 11,
    orientation: 'vertical',
    description: 'small upright flash, fits forearm or shoulder',
  },
  {
    key: 'long-wrap',
    label: 'long wrap',
    widthCm: 8,
    heightCm: 28,
    orientation: 'vertical',
    description: 'long sleeve panel that wraps around an arm or leg',
  },
  {
    key: 'banner',
    label: 'banner',
    widthCm: 22,
    heightCm: 8,
    orientation: 'horizontal',
    description: 'horizontal piece for collarbone, ribs, or forearm length',
  },
  {
    key: 'square',
    label: 'square',
    widthCm: 10,
    heightCm: 10,
    orientation: 'square',
    description: 'balanced centered piece, good for chest or back-of-hand',
  },
];

/** "standard · 9 × 11 cm" / "standard · 3.5 × 4.3 in" — the dimensions are
 *  formatted at render time so the presets follow the user's unit setting
 *  instead of hardcoding centimetres into the label. */
export function sizePresetLabel(p: SizePreset, units: Units): string {
  const n = (cm: number) => {
    const v = fromCm(cm, units);
    return units === 'cm' ? String(Math.round(v * 10) / 10) : v.toFixed(1);
  };
  return `${p.label} · ${n(p.widthCm)} × ${n(p.heightCm)} ${unitLabel(units)}`;
}

export function sizePresetByKey(key: string): SizePreset {
  return SIZE_PRESETS.find((p) => p.key === key) ?? SIZE_PRESETS[0];
}

/** The structured generation spec the assistant proposes and the user confirms. */
export type FlashSpec = {
  userPrompt: string;
  style: string;
  subject: FlashSubject;
  motifs: string[];
  composition: FlashComposition;
  tone: FlashTone;
  /** Optional: omitted means "derive from the style" (see prompt.ts). */
  lineWeight?: FlashLineWeight;
  sizeKey: string;
  fill: FlashFill;
  variants: number;
};

/** Neutral defaults used when filling gaps in a model-proposed spec. */
export const DEFAULT_SPEC: FlashSpec = {
  userPrompt: '',
  style: 'Fine line',
  subject: 'auto',
  motifs: [],
  composition: 'centered',
  tone: 'neutral',
  sizeKey: 'standard',
  fill: 'outline+greywash',
  variants: 4,
};

const STYLE_SET = new Set<string>(STYLES);
const SUBJECT_SET = new Set<string>(SUBJECTS.map((s) => s.id));
const SIZE_SET = new Set<string>(SIZE_PRESETS.map((s) => s.key));
const COMPOSITION_SET = new Set<string>(COMPOSITIONS);
const TONE_SET = new Set<string>(TONES);
const LINE_WEIGHT_SET = new Set<string>(LINE_WEIGHTS);
const FILL_SET = new Set<string>(FILLS);

/**
 * Coerce a loosely-typed spec (e.g. from the model's tool call) into a valid
 * FlashSpec, snapping unknown enum values back to defaults and clamping the
 * variant count to the 1–6 the UI supports.
 */
export function coerceSpec(raw: Partial<FlashSpec> | null | undefined): FlashSpec {
  const r = raw ?? {};
  const variants = Number(r.variants);
  return {
    userPrompt: typeof r.userPrompt === 'string' ? r.userPrompt : DEFAULT_SPEC.userPrompt,
    style: STYLE_SET.has(r.style as string) ? (r.style as string) : DEFAULT_SPEC.style,
    subject: SUBJECT_SET.has(r.subject as string)
      ? (r.subject as FlashSubject)
      : DEFAULT_SPEC.subject,
    lineWeight: LINE_WEIGHT_SET.has(r.lineWeight as string)
      ? (r.lineWeight as FlashLineWeight)
      : undefined,
    motifs: Array.isArray(r.motifs)
      ? r.motifs.filter((m): m is string => typeof m === 'string').slice(0, 8)
      : [],
    composition: COMPOSITION_SET.has(r.composition as string)
      ? (r.composition as FlashComposition)
      : DEFAULT_SPEC.composition,
    tone: TONE_SET.has(r.tone as string) ? (r.tone as FlashTone) : DEFAULT_SPEC.tone,
    sizeKey: SIZE_SET.has(r.sizeKey as string) ? (r.sizeKey as string) : DEFAULT_SPEC.sizeKey,
    fill: FILL_SET.has(r.fill as string) ? (r.fill as FlashFill) : DEFAULT_SPEC.fill,
    variants: Number.isFinite(variants) ? Math.min(6, Math.max(1, Math.round(variants))) : 4,
  };
}
