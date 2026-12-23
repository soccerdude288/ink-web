// The test set.
//
// Deliberately built with the APP'S OWN prompt builders rather than
// hand-written prompt strings. The question isn't "which model is best at
// tattoos in the abstract" — it's "which model is best at what ink. actually
// sends", including the style descriptors, negatives and transparency block.
// If those change, this bake-off changes with them, which is correct.

import { buildPrompt, buildLineworkPrompt } from '../../src/lib/ai/prompt';
import { describeReferences, withReferenceEnrichment } from '../../server/vision';
import { sizePresetByKey } from '../../src/lib/ai/flashOptions';
import type { GenMode } from './candidates';

export type TestCase = {
  id: string;
  mode: GenMode;
  /** Why this case is in the set — what it's probing for. */
  probes: string;
  prompt: string;
  widthCm: number;
  heightCm: number;
  /** photo mode: filename in the inputs dir. */
  sourceFile?: string;
  /** reference mode: the sentence gpt-4o-mini produced — shown in the sheet,
   *  because seeing what survives of an image is half the finding. */
  referenceDescription?: string;
};

const constraintsFor = (
  sizeKey: string,
  over: Partial<{
    fill: 'outline' | 'outline+greywash' | 'solid' | 'color';
    composition: 'centered' | 'wrapping' | 'banner';
    tone: 'masculine' | 'neutral' | 'feminine';
    subject: 'auto' | 'botanical' | 'animal' | 'portrait' | 'lettering' | 'geometric' | 'object';
  }> = {},
) => {
  const p = sizePresetByKey(sizeKey);
  return {
    widthCm: p.widthCm,
    heightCm: p.heightCm,
    orientation: p.orientation,
    fill: over.fill ?? ('outline+greywash' as const),
    background: 'transparent' as const,
    composition: over.composition ?? ('centered' as const),
    tone: over.tone ?? ('neutral' as const),
    subject: over.subject ?? ('auto' as const),
  };
};

const text = (
  id: string,
  probes: string,
  args: { text: string; style: string; motifs?: string[]; sizeKey?: string; over?: Parameters<typeof constraintsFor>[1] },
): TestCase => {
  const constraints = constraintsFor(args.sizeKey ?? 'standard', args.over);
  return {
    id,
    mode: 'text',
    probes,
    prompt: buildPrompt({
      text: args.text,
      style: args.style,
      motifs: args.motifs ?? [],
      constraints,
    }),
    widthCm: constraints.widthCm,
    heightCm: constraints.heightCm,
  };
};

export const TEXT_CASES: TestCase[] = [
  text('fineline-botanical', 'Baseline. Thin single-needle work is where weak models produce broken, sketchy strokes.', {
    text: 'a sprig of lily of the valley',
    style: 'Fine line',
    motifs: ['lily of the valley'],
    over: { subject: 'botanical' },
  }),
  text('blackwork-solid', 'Solid black mass + negative space. Tests whether "solid" reads as flat black or muddy grey.', {
    text: 'a crescent moon over mountains',
    style: 'Blackwork',
    over: { fill: 'solid' },
  }),
  text('engraving-hatching', 'Hatching as tone. Models that only know "shading" smear this into greywash.', {
    text: 'a stag skull with antlers',
    style: 'Engraving',
    over: { fill: 'outline' },
  }),
  text('neotrad-anchor', 'Bold outline + greywash, the most common sleeve idiom.', {
    text: 'a peony with a dagger through it',
    style: 'Neo-trad',
    over: { tone: 'masculine' },
  }),
  text('wrap-band', 'The aspect-ratio hard case: a long vertical panel meant to wrap a forearm.', {
    text: 'climbing ivy and coffee branches',
    style: 'Fine line',
    sizeKey: 'long-wrap',
    over: { composition: 'wrapping', subject: 'botanical' },
  }),
  text('dotwork-geometric', 'Stippling. Tests whether dot texture survives or turns into noise.', {
    text: 'a dotwork mandala',
    style: 'Dotwork',
    over: { fill: 'outline', subject: 'geometric' },
  }),
];

/**
 * Reference conditioning — the comparison the app's architecture invites.
 *
 * In text mode ink. never sends a reference image to the image model. It sends
 * each one to gpt-4o-mini, gets ONE SENTENCE back, and splices that string
 * into the prompt (server/vision.ts). So "match this artist's line weight" is
 * structurally impossible: the pixels are discarded before generation.
 *
 * `referenceCase` reproduces that path exactly, using the app's own
 * describeReferences + withReferenceEnrichment. Run it next to the photo case
 * for the same image — which DOES condition on the pixels via the edits
 * endpoint — and the cost of the current design is visible in one row.
 */
export async function referenceCase(
  sourceFile: string,
  buffer: Buffer,
  mime: string,
  apiKey: string,
  style = 'Fine line',
): Promise<TestCase> {
  const constraints = constraintsFor('standard');
  const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
  const [description] = await describeReferences([dataUrl], apiKey);
  const base = buildPrompt({
    text: 'a piece in the spirit of the reference',
    style,
    motifs: [],
    constraints,
  });
  return {
    id: `reference__${sourceFile.replace(/\.[^.]+$/, '')}`,
    mode: 'reference',
    probes:
      'What the app ACTUALLY does with a reference image today: one gpt-4o-mini sentence, spliced into text. Compare against the photo row for the same image.',
    prompt: withReferenceEnrichment(base, [description ?? '']),
    widthCm: constraints.widthCm,
    heightCm: constraints.heightCm,
    sourceFile,
    referenceDescription: description ?? '',
  };
}

/**
 * Photo → linework. Source images come from the inputs dir at runtime; each
 * file found there is run through every photo case's prompt, so dropping in
 * three photos gives three rows without touching this file.
 */
export const PHOTO_PROMPTS: Array<{ id: string; probes: string; style: string; sizeKey?: string }> = [
  {
    id: 'photo-fineline',
    probes: 'Likeness preservation at thin line weights — the app\'s single hardest job.',
    style: 'Fine line',
  },
  {
    id: 'photo-blackwork',
    probes: 'Whether a bold-black conversion keeps the subject readable.',
    style: 'Blackwork',
  },
];

export function photoCase(
  p: (typeof PHOTO_PROMPTS)[number],
  sourceFile: string,
): TestCase {
  const constraints = constraintsFor(p.sizeKey ?? 'standard');
  return {
    id: `${p.id}__${sourceFile.replace(/\.[^.]+$/, '')}`,
    mode: 'photo',
    probes: p.probes,
    prompt: buildLineworkPrompt({ text: '', style: p.style, constraints }),
    widthCm: constraints.widthCm,
    heightCm: constraints.heightCm,
    sourceFile,
  };
}
