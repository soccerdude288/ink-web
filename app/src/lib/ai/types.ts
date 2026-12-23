// Types for AI flash generation. Provider-agnostic.

export type Style = string;
export type Motif = string;

export type FlashOrientation = 'vertical' | 'horizontal' | 'square';
export type FlashFill = 'outline' | 'outline+greywash' | 'solid' | 'color';

/**
 * Layout intent for the piece.
 *  - 'centered': single self-contained motif filling the frame (default for
 *                small standalone flash).
 *  - 'wrapping': long sinuous design intended to wrap a cylindrical limb;
 *                S-curve composition, tendrils extending toward edges.
 *  - 'banner':   horizontal flowing piece, e.g. across collarbone or ribs.
 */
export type FlashComposition = 'centered' | 'wrapping' | 'banner';

/**
 * Aesthetic tone overlay that runs orthogonally to the style chip. The same
 * "Fine line" style descriptor produces very different output for a masculine
 * bramble vs a feminine peony, so we apply tone-specific descriptor + negative
 * overlays on top of the base style.
 */
export type FlashLineWeight = 'fine' | 'medium' | 'bold';

export type FlashTone = 'masculine' | 'feminine' | 'neutral';

/**
 * WHAT the piece depicts, decoupled from `style` (the line / shading
 * tradition). The same style can render a portrait, an animal, or a botanical;
 * this axis injects the right subject framing + vocabulary and relaxes the
 * stencil negatives where a genre needs it (e.g. a portrait wants photographic
 * depth). 'auto' applies NO subject scaffolding — the piece is driven purely by
 * the user's words, which keeps the app generic out of the box.
 */
export type FlashSubject =
  | 'auto'
  | 'botanical'
  | 'animal'
  | 'portrait'
  | 'lettering'
  | 'geometric'
  | 'object';

export type FlashConstraints = {
  widthCm: number;
  heightCm: number;
  orientation: FlashOrientation;
  fill: FlashFill;
  background: 'transparent';
  composition: FlashComposition;
  tone: FlashTone;
  /**
   * How heavy the linework is — the single most load-bearing tattoo control
   * there was no way to express. It used to be smuggled inside `tone`
   * ("masculine" implied bold), which conflated three unrelated things: line
   * weight, ornateness, and angularity. Someone who wants bold AND ornate
   * couldn't say so. Optional: omitted means "derive it from the style".
   */
  lineWeight?: FlashLineWeight;
  // Optional so older constraint literals / persisted requests stay valid;
  // the prompt builder defaults a missing value to 'auto'.
  subject?: FlashSubject;
};

export type FlashGenRequest = {
  prompt: string;
  style: Style; // single
  motifs: Motif[]; // multi
  constraints: FlashConstraints;
  // In 'text' mode these are vibe references (text-enriched server-side). In
  // 'photo' mode references[0] is the SOURCE photo being converted to linework.
  references: Blob[];
  variants: number; // default 6
  // 'text' = text→image; 'photo' = photo→linework. Defaults to 'text'.
  mode?: 'text' | 'photo';
  // Fidelity to the source photo for img2img (fal); advisory for openai edits.
  strength?: number;
  // Reproducibility seed for fal; ignored by gpt-image-1 (no seed param).
  seed?: number;
};

export type FlashGenResult = {
  id: string;
  imageBlob: Blob; // PNG with transparency (when provider supports it)
  prompt: string;
  widthCm: number;
  heightCm: number;
  createdAt: number;
  /** Which upstream produced the image. */
  provider?: 'openai' | 'fal' | 'placeholder' | string;
};

/** Per-call options. `signal` lets a background job (stores/genJobsStore.ts)
 *  abort the in-flight request when the user cancels a run. Optional — every
 *  existing call site without one keeps working. */
export type FlashGenOpts = { signal?: AbortSignal };

export type FlashProvider = {
  id: string;
  generateFlash(req: FlashGenRequest, opts?: FlashGenOpts): Promise<FlashGenResult[]>;
};
