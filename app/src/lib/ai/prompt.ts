import type {
  FlashComposition,
  FlashGenRequest,
  FlashLineWeight,
  FlashSubject,
  FlashTone,
} from './types';

type BuildPromptArgs = {
  text: string;
  style: FlashGenRequest['style'];
  motifs: FlashGenRequest['motifs'];
  constraints: FlashGenRequest['constraints'];
  /** Which of a batch this is, so N variants don't come back near-identical. */
  variant?: { index: number; total: number };
};

// Per-style descriptor. Image models respond to *descriptions* of an aesthetic,
// not bare style names. The maps below are the only things you need to edit to
// teach the app a new aesthetic — the template structure itself stays agnostic.
//
// Style descriptors are kept TONE-NEUTRAL on purpose: the tone overlay
// (TONE_OVERLAY below) is what adds masculine/feminine weight. Previously
// "Fine line" baked in "delicate" + "storybook quality" which made every
// fine-line gen read as cottagecore-feminine regardless of user intent.
const STYLE_DESCRIPTOR: Record<string, string> = {
  Japanese:
    'Traditional Japanese irezumi tattoo flash piece, bold sumi-brush outlines, dynamic confident linework, classic motif treatment',
  'Neo-trad':
    'Neo-traditional tattoo flash piece, thick black outlines with smooth greywash shading, illustrative botanical detail, balanced negative space',
  Blackwork:
    'Bold blackwork tattoo flash piece, heavy solid-black shapes, strong negative space, graphic and confident, no mid-tone shading',
  Engraving:
    'Engraving / etching tattoo style, fine parallel hatching and cross-hatching building tone, incised woodcut line character, antique scientific-illustration feel, black ink only',
  'Fine line':
    'Fine-line tattoo flash piece, single-needle linework, controlled greywash shading, illustrative and precise',
  Dotwork:
    'Dotwork tattoo flash piece, stippled shading and pointillism, intricate fine detail, hand-drawn texture',
  Realism:
    'Black-and-grey realism tattoo flash piece, smooth gradient shading, refined detail, photographic depth in monochrome',
  // Added after a vocabulary review against how artists actually talk. American
  // traditional in particular is the single most-requested flash idiom and its
  // absence was conspicuous; script/lettering existed only as a SUBJECT with no
  // line tradition behind it, and ornamental only as "geometric".
  'American traditional':
    'American traditional tattoo flash, bold uniform black outlines, limited flat colour, heavy black shading, simple iconic shapes, Sailor Jerry lineage, built to read across a room and to age for decades',
  Chicano:
    'Chicano tattoo style, fine black-and-grey single-needle work, smooth soft greywash gradients, religious and lowrider iconography, delicate script, photorealistic tonal range in monochrome',
  Ornamental:
    'Ornamental tattoo style, symmetrical mehndi and mandala structure, filigree and lace detail, ornate repeating pattern work, jewellery-like precision, designed to follow the contour of the body',
  Script:
    'Tattoo lettering, expertly drawn letterforms with confident thick-to-thin stroke contrast, consistent slant and baseline, tails and flourishes that support legibility rather than fight it',
  'Trash polka':
    'Trash polka tattoo style, stark black-and-red composition, collage of photorealistic elements with graphic brush strokes, smears, splatters and typographic fragments, chaotic but deliberately balanced',
  Sketch:
    'Sketch-style tattoo, deliberately loose construction lines left visible, gestural hatching, the energy of a pencil study translated into ink, confident rather than tentative',
};

const FILL_DESCRIPTOR: Record<string, string> = {
  outline: 'crisp confident solid-black outlines only, no shading inside the shapes',
  // "soft mid-tones, no solid black fills" used to be the whole description,
  // and between them those two clauses talked the model out of using black at
  // all — this fill scored worst in the bake-off by a wide margin. Greywash is
  // a shading technique applied BETWEEN black lines, not a replacement for
  // them, so the black linework is now stated first and explicitly.
  'outline+greywash':
    'bold solid-black outlines with smooth greywash shading worked inside them, a full tonal range running from true black linework through soft mid-greys to open skin',
  solid: 'solid black fills inside outlines, strong negative space, no greywash',
  color:
    'restrained traditional tattoo palette inside clean outlines, flat colour fills, no gradients',
};

const DEFAULT_STYLE =
  'Illustrative tattoo flash piece, bold hand-drawn linework, balanced greywash where appropriate, generous negative space';

// Tone overlay — appended after the style descriptor. These descriptors are
// where the gender-coding lives, ISOLATED from the style so the same style
// can produce a masculine or feminine piece on demand.
// Tone describes FORM, not the subject's gender. The labels stay (they're the
// vocabulary people actually use, and they're persisted on every tile), but the
// descriptors now name the two things the axis really controls — how angular
// the forms are, and how much ornament they carry. Line weight moved OUT to its
// own axis, because bundling it here made "bold and ornate" inexpressible.
const TONE_OVERLAY: Record<FlashTone, string> = {
  masculine:
    'structural angular forms, restrained ornament, weight carried in solid masses rather than flourishes',
  feminine:
    'graceful flowing curves, generous ornamental detail, elegant tapering flourishes',
  neutral: '',
};

// Tone-aware negatives — added only when relevant so we don't, e.g., forbid
// "delicate" details on a feminine piece that wants them.
const TONE_NEGATIVES: Record<FlashTone, string[]> = {
  // 'overly thin wispy linework' used to live here, which meant a masculine
  // FINE-LINE piece — a completely normal thing to want — was fighting itself.
  // Line weight is its own axis now, so tone only forbids the mood.
  masculine: ['fairy-tale flourishes', 'sparkles or glitter', 'cute or whimsical mood'],
  feminine: [],
  neutral: [],
};

// Line weight — its own axis, because it cuts across every style and decides
// whether a design is tattooable at the size requested.
const LINE_WEIGHT_OVERLAY: Record<FlashLineWeight, string> = {
  fine: 'fine single-needle line weight, precise and restrained, consistent hairline strokes',
  medium: 'medium line weight, confident and even, the everyday tattoo line',
  bold: 'heavy bold outlines with strong thick-to-thin variation, traditional weight built to stay legible for decades',
};

/** Sensible line weight for a style when the user hasn't chosen one. */
const LINE_WEIGHT_FOR_STYLE: Record<string, FlashLineWeight> = {
  'Fine line': 'fine',
  Chicano: 'fine',
  Engraving: 'fine',
  Dotwork: 'fine',
  Ornamental: 'fine',
  'American traditional': 'bold',
  Blackwork: 'bold',
  Japanese: 'bold',
  'Trash polka': 'bold',
  'Neo-trad': 'medium',
  Realism: 'medium',
  Script: 'medium',
  Sketch: 'medium',
};

// Subject axis — WHAT the piece depicts, independent of STYLE (the line
// tradition). Each subject contributes a short framing line + a vocabulary
// nudge so any style can render any subject. This is what makes the generator
// generic: the app no longer assumes botanical flash.
const SUBJECT_DESCRIPTOR: Record<Exclude<FlashSubject, 'auto'>, string> = {
  botanical: 'Botanical subject: flowers, leaves, vines and plant forms',
  animal:
    'Animal subject: render the creature with believable anatomy and a natural, dynamic pose',
  portrait:
    'Portrait subject: a human face or figure with balanced facial proportions and an expressive, recognizable likeness',
  lettering:
    'Lettering subject: the focus is typography — clean, legible, evenly-spaced letterforms',
  geometric: 'Geometric subject: symmetry, precise construction, repeating structure',
  object: 'Object / symbol subject: a single iconic object, cleanly composed',
};

// Vocabulary nudge per subject — the *right words* so the model produces the
// genre artefact instead of a generic interpretation. Short on purpose.
const SUBJECT_HINT: Record<Exclude<FlashSubject, 'auto'>, string> = {
  botanical:
    'oak leaves, ivy, thistle, blackberry bramble, hawthorn, ferns, angular leaf structure',
  animal:
    'believable animal anatomy, fur / feather / scale texture suggested with line, natural muscular posture',
  portrait:
    'facial structure and proportion, expressive eyes, hair and feature detail, controlled shading on the planes of the face',
  lettering:
    'consistent letterforms, even baseline, deliberate spacing, flourishes only where they aid legibility',
  geometric:
    'compass-and-rule precision, radial or grid symmetry, crisp repeating motifs, fine linework',
  object: 'clean iconic silhouette, considered internal detail, single well-composed object',
};

// Japanese botanical keeps its established irezumi vocabulary (peony +
// scrollwork) instead of the generic botanical hint above.
const JAPANESE_BOTANICAL_HINT =
  'botan peonies with karakusa scrollwork tendrils, windswept curling vines, sumi water-and-wind motifs';

// Legacy keyword-triggered botanical nudge — ONLY consulted when subject is
// 'auto', so existing freeform botanical prompts keep their vocabulary without
// re-biasing every generation toward plants.
const LEGACY_SUBJECT_HINTS: Array<{ styles: string[]; match: RegExp; hint: string }> = [
  {
    styles: ['Japanese'],
    match: /\b(vine|wrap|flor|peon|botan|flower|botanical)\b/i,
    hint: JAPANESE_BOTANICAL_HINT,
  },
  {
    styles: ['Fine line', 'Blackwork', 'Neo-trad'],
    match: /\b(masculine|vine|wrap|botanical|nature)\b/i,
    hint: SUBJECT_HINT.botanical,
  },
];

// Composition axis — replaces the previous global "centered isolated subject"
// QUALITY anchor. Each composition gets its own anchor + negative set so
// "centered" still gets a tight centered piece, and "wrapping" actually
// produces a long flowing design instead of a bouquet.
const COMPOSITION_ANCHOR: Record<FlashComposition, string> = {
  centered:
    'single self-contained subject filling most of the frame, balanced symmetry, designed to read as one piece at any scale',
  wrapping:
    'long sinuous S-curve composition flowing along the vertical axis, tendrils and elements extending toward the top and bottom edges, designed to wrap around a cylindrical limb such as an arm, leg, or torso, asymmetric serpentine flow',
  banner:
    'long horizontal flowing composition, elements traveling left-to-right along the frame, suitable for collarbone or ribs placement',
};

const COMPOSITION_NEGATIVES: Record<FlashComposition, string[]> = {
  centered: [],
  wrapping: [
    'tight centered cluster',
    'small isolated bouquet',
    'single bloom centered in frame',
    'short stocky composition',
    'square or symmetric layout',
  ],
  banner: [
    'tall vertical composition',
    'centered isolated cluster',
  ],
};

// Quality anchors apply to every tattoo flash regardless of style — they're
// what makes the output "stencil-ready" instead of "decorative artwork".
//
// This used to be a single clause ("designed as a stencil-ready single piece")
// carrying the entire craft brief, while ~90 words below policed the
// background. The bake-off (scripts/bakeoff, 2026-07-26) showed what that cost:
// across four independent models, fine-line cases came back with only 12-27% of
// their visible marks dark enough to read as ink, versus 79-100% for blackwork.
// Four models agreeing means it was never a model weakness.
/** Axes a batch of variants is pushed along, so six results differ meaningfully. */
const VARIATION_AXES = [
  'composition and framing',
  'level of interior detail',
  'line weight and boldness',
  'crop and how much the subject fills the frame',
];

const QUALITY_ANCHORS = [
  'drawn as a tattoo stencil: closed, continuous, confident outlines with no broken, sketchy or searching strokes',
  'clear line-weight hierarchy — heavier outer contour, lighter interior detail, tapered line ends',
  'every element separated by open skin, so the shapes stay legible once ink spreads',
  "reads clearly as a silhouette at arm's length, not just up close",
  'built to age: no isolated hairline strokes, no detail fine enough to close up or blur after years of healing',
];

// The fix for the finding above. NOTHING in the old prompt ever said the ink
// should be dark — "controlled greywash shading" (style) plus "soft mid-tones,
// no solid black fills" (fill) both point away from black, so the models
// obligingly produced pale pencil illustrations that would be invisible on
// skin. Tattoo ink is dark by definition; say so, once, unmissably.
//
// Omitted for `color` fill, which legitimately wants pigment rather than black.
const INK_BLOCK = [
  'this is BLACK TATTOO INK deposited into skin, not pencil or graphite on paper',
  'all linework is true black (near #000000) — never grey outlines, never white or cream lines, never a pale sketch',
  'no light pencil rendering, no washed-out or faded look, no white-ink effect',
];

/**
 * How much detail the piece can physically carry at the size it will be
 * tattooed. A bare "9×11cm" figure means nothing to an image model — it has no
 * sense of scale on skin — so translate it into an instruction about density,
 * which is what actually determines whether a design survives being inked.
 */
function detailBudget(widthCm: number, heightCm: number): string {
  const longest = Math.max(widthCm, heightCm);
  if (longest <= 6) {
    return 'MICRO SCALE: about the size of a coin. Bold simple shapes only — no interior hatching, no fine texture, nothing thinner than a bold pen stroke';
  }
  if (longest <= 14) {
    return 'PALM SCALE: roughly the size of a playing card. Around a dozen distinct elements at most, and no gap between lines tighter than about 2mm';
  }
  if (longest <= 25) {
    return 'FOREARM SCALE: a hand-span of skin. Moderate interior detail is fine, but keep the overall silhouette simple enough to read across a room';
  }
  return 'LARGE PANEL: spans a limb. Detail can be rich, but it must resolve into two or three clear masses rather than uniform busy texture';
}

// Transparency block — separated and aggressive because image models love to
// paint subtle tinted backgrounds even when asked not to. Each phrase here was
// added after observing a specific failure (tan paper, brown vignette, etc).
const TRANSPARENCY_BLOCK = [
  'BACKGROUND MUST BE 100% TRANSPARENT (alpha=0 everywhere outside the subject)',
  'absolutely no background colour, no tint, no paper texture, no vignette, no gradient, no glow, no halo',
  'no shadow cast by the subject',
  'no fade-to-dark at the edges',
  'the pixels outside the inked shapes must be fully transparent, not white, not cream, not sepia, not grey',
];

const NEGATIVES = [
  'photorealism',
  'photographic skin texture',
  'watermark or signature',
  'frame or border',
  'mannequin or hand or arm in shot',
  'background scenery',
  'multiple disconnected subjects floating apart',
  'low contrast or blurry linework',
  'CGI or 3D render look',
  'painterly background wash',
  'paper texture',
  'vignette',
  'sepia tint',
  'cream-coloured backdrop',
];

function pickSubjectHint(
  subject: FlashSubject,
  style: string,
  userText: string,
): string | null {
  if (subject && subject !== 'auto') {
    if (subject === 'botanical' && style === 'Japanese') return JAPANESE_BOTANICAL_HINT;
    return SUBJECT_HINT[subject] ?? null;
  }
  // subject 'auto' → keyword-triggered legacy nudge for botanical freeform text.
  for (const entry of LEGACY_SUBJECT_HINTS) {
    if (entry.styles.includes(style) && entry.match.test(userText)) {
      return entry.hint;
    }
  }
  return null;
}

/**
 * Build the full prompt sent to the image provider.
 *
 * Order is deliberate. Image models (DALL-E / gpt-image-1 / SDXL) weight the
 * *tail* of long prompts more heavily than the head, so we sandwich the user's
 * intent: it appears once at the very start (priming) and once at the end
 * under PRIMARY INTENT (final-pass weight). Between them sits the structural
 * scaffolding: style, tone, subject hint, fill, size, composition, quality,
 * transparency, negatives.
 */
export function buildPrompt({
  text,
  style,
  motifs,
  constraints,
  variant,
}: BuildPromptArgs): string {
  const userText = (text ?? '').trim();
  const styleDesc = STYLE_DESCRIPTOR[style] ?? DEFAULT_STYLE;
  const fillDesc = FILL_DESCRIPTOR[constraints.fill] ?? '';
  const { widthCm, heightCm, orientation, composition, tone } = constraints;
  const subject: FlashSubject = constraints.subject ?? 'auto';
  const toneOverlay = TONE_OVERLAY[tone] ?? '';
  const subjectDesc = subject !== 'auto' ? SUBJECT_DESCRIPTOR[subject] : '';
  const subjectHint = pickSubjectHint(subject, style, userText);
  const compositionAnchor = COMPOSITION_ANCHOR[composition];
  const compositionNegatives = COMPOSITION_NEGATIVES[composition] ?? [];
  const toneNegatives = TONE_NEGATIVES[tone] ?? [];

  const parts: string[] = [];
  if (userText) parts.push(`${userText}.`);
  parts.push(`${styleDesc}.`);
  if (subjectDesc) parts.push(`${subjectDesc}.`);
  if (toneOverlay) parts.push(`${toneOverlay}.`);
  parts.push(
    `${LINE_WEIGHT_OVERLAY[constraints.lineWeight ?? LINE_WEIGHT_FOR_STYLE[style] ?? 'medium']}.`,
  );
  if (subjectHint) parts.push(`Stylistic vocabulary: ${subjectHint}.`);
  // Only emit a Subject line when the user picked motif chips. The previous
  // fallback ("Subject: free composition") was actively misleading the model
  // — it overrode whatever subject the user described in freeform text with
  // a vague placeholder.
  if (motifs.length > 0) {
    parts.push(`Subject: ${motifs.join(' and ')}.`);
  }
  if (fillDesc) parts.push(`${fillDesc}.`);
  parts.push(
    `${orientation} composition, intended for placement at ${widthCm}×${heightCm}cm on skin.`,
  );
  parts.push(`SCALE: ${detailBudget(widthCm, heightCm)}.`);
  parts.push(`COMPOSITION: ${compositionAnchor}.`);
  parts.push(`QUALITY: ${QUALITY_ANCHORS.join(', ')}.`);
  // Colour work wants pigment, so the black-ink anchor would fight it.
  if (constraints.fill !== 'color') parts.push(`INK: ${INK_BLOCK.join('. ')}.`);
  parts.push(`TRANSPARENCY: ${TRANSPARENCY_BLOCK.join('. ')}.`);
  // A portrait — or any Realism piece — WANTS photographic depth + skin tone,
  // so the blanket "no photorealism / photographic skin texture" ban is dropped
  // for those; otherwise it keeps stencil output clean and graphic.
  const wantsPhotoDepth = subject === 'portrait' || style === 'Realism';
  const baseNegatives = wantsPhotoDepth
    ? NEGATIVES.filter((n) => !/photoreal|photographic skin/i.test(n))
    : NEGATIVES;
  const allNegatives = [...baseNegatives, ...compositionNegatives, ...toneNegatives];
  parts.push(`DO NOT INCLUDE: ${allNegatives.join(', ')}.`);
  // Repeat the user's freeform text at the end. Image models weight the tail
  // of long prompts more heavily, so the user's actual intent gets a second,
  // louder pass after all the structural scaffolding.
  if (userText) parts.push(`PRIMARY INTENT: ${userText}.`);
  // Variants were byte-identical prompts with no seed, so a batch of six came
  // back as six near-copies — choice overload with nothing to choose between.
  // Nudge each one down a different axis. Placed after PRIMARY INTENT because
  // the tail carries the most weight.
  if (variant && variant.total > 1) {
    const axis = VARIATION_AXES[variant.index % VARIATION_AXES.length];
    parts.push(
      `VARIATION ${variant.index + 1} of ${variant.total}: explore a distinctly different ${axis} from the other variations, while keeping the same subject and style.`,
    );
  }
  return parts.join(' ');
}

type BuildLineworkPromptArgs = {
  text: string;
  style: FlashGenRequest['style'];
  constraints: FlashGenRequest['constraints'];
};

/**
 * Prompt tuned for photo → linework via the image-conditioned edits endpoint.
 * The source photo is supplied separately as the edit image; this text steers
 * the transformation toward clean tattoo linework while preserving the photo's
 * shapes. The chosen STYLE descriptor still drives line character (fine line vs
 * blackwork vs engraving).
 *
 * The edit output is keyed on the SERVER (server/imaging.ts — white →
 * transparent via corner sampling), so we explicitly ask for a pure white
 * background here.
 */
export function buildLineworkPrompt({
  text,
  style,
  constraints,
}: BuildLineworkPromptArgs): string {
  const styleDesc = STYLE_DESCRIPTOR[style] ?? DEFAULT_STYLE;
  const userText = (text ?? '').trim();
  const { widthCm, heightCm } = constraints;
  const subject: FlashSubject = constraints.subject ?? 'auto';

  // The style descriptor is a full noun phrase ("Fine-line tattoo flash piece,
  // single-needle linework, ..."), so splicing it mid-sentence produced
  // ungrammatical text AND contradicted itself: the old wording demanded
  // "uniform" lines and banned grey outright, which cancels the greywash and
  // stippling that Fine line, Realism and Dotwork are defined by.
  const wantsTone = constraints.fill !== 'outline' && style !== 'Blackwork';
  const parts: string[] = [
    `Convert the source photograph into a tattoo design in this style: ${styleDesc}.`,
    'Solid black tattoo ink on a pure white background.',
    'Preserve the main shapes and composition of the photo.',
    wantsTone
      ? 'Build tone only with the technique the style calls for — greywash, hatching or stippling between black lines. No colour, no photographic texture, no background scenery beyond the subject.'
      : 'Flat black linework only: no grey, no gradients, no colour, no halftone, no photographic texture, no background scenery beyond the subject.',
  ];
  // Subject-aware fidelity: a portrait/animal must keep its likeness, or the
  // result stops being recognizably *that* person or pet — the whole point of
  // converting a real photo (e.g. a photo of your kids) into a tattoo.
  if (subject === 'portrait') {
    parts.push(
      'Preserve the likeness, facial proportions and expression of the person in the photo.',
    );
  } else if (subject === 'animal') {
    parts.push("Preserve the animal's pose, proportions and recognizable features.");
  }
  if (userText) parts.push(`Added intent: ${userText}.`);
  parts.push(`Designed to fit ${widthCm}cm by ${heightCm}cm on skin.`);
  parts.push(`SCALE: ${detailBudget(widthCm, heightCm)}.`);
  return parts.join(' ');
}

type BuildRefinePromptArgs = {
  /** The natural-language change the user asked for ("make the leaves bolder"). */
  instruction: string;
  style: FlashGenRequest['style'];
  constraints: FlashGenRequest['constraints'];
};

/**
 * Prompt for the conversational refine path. The current generated flash design
 * is supplied to the image-conditioned EDITS endpoint as the source image (see
 * generateRefinement), and this text steers an incremental change while keeping
 * the rest of the piece intact.
 *
 * Like the linework path, the edit output is keyed on the SERVER
 * (server/imaging.ts corner-sample chromakey: white → transparent), so we
 * explicitly ask for a pure white background here rather than relying on the edits endpoint
 * to honour transparency.
 */
export function buildRefinePrompt({
  instruction,
  style,
  constraints,
}: BuildRefinePromptArgs): string {
  const styleDesc = STYLE_DESCRIPTOR[style] ?? DEFAULT_STYLE;
  const instr = (instruction ?? '').trim();
  const { widthCm, heightCm } = constraints;

  // Framed as a SURGICAL edit. The old wording asked to "keep the overall
  // composition ... unless the requested change requires otherwise", which is
  // permission to redraw, and the model took it — "make the leaves bolder"
  // could come back as a different piece. Refine is only worth anything if the
  // parts you didn't mention survive untouched.
  //
  // "uniform confident black ink linework" also used to be asserted here for
  // every style, which flattens a greywash or stippled source on every hop.
  const wantsTone = constraints.fill !== 'outline' && style !== 'Blackwork';
  const parts: string[] = [
    'The source image is an existing tattoo flash design. This is a SURGICAL EDIT of it, not a new piece.',
    instr ? `Change ONLY this: ${instr}.` : 'Redraw it cleaner without changing the design.',
    'Everything else — the composition, subject, proportions, line weight, and the position of every existing element — must stay pixel-for-pixel identical to the source.',
    `Keep the existing rendering style: ${styleDesc}.`,
    wantsTone
      ? 'Preserve the existing tonal treatment (greywash, hatching or stippling) rather than flattening it to bare outlines.'
      : 'Keep it flat black linework with no added shading.',
    'Output on a pure white background: no grey background, no paper texture, no vignette, no halo, no photographic texture, no scenery beyond the subject.',
    `Designed to fit ${widthCm}cm by ${heightCm}cm on skin.`,
  ];
  return parts.join(' ');
}
