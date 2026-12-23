// Conversational flash assistant — the "brain" that drives the design chat.
//
// This is the only place a *text* model steers the experience (everything else
// in the app is image generation or one-shot image description). It runs ONE
// GPT-4o turn per request: the client POSTs the running transcript to
// /api/chat, we call OpenAI chat-completions with a tool set picked by `mode`,
// and return either
//   - a plain assistant message (a question / proposal narrative), or
//   - a structured ACTION the client executes (generate, refine, transform,
//     or — in sleeve mode — propose a whole-sleeve plan, or revise the plan
//     already on the user's arm).
//
// Client-orchestrated by design: we never call the image model here. When the
// model decides it's time to make pixels it emits a tool call; we hand the
// structured args back and the client runs the EXISTING generation pipeline
// (build prompt → /api/generate → upload blob → library), then sends a short
// system note back into the transcript so the model can react. This keeps each
// request short, reuses all the image plumbing untouched, and keeps the server
// stateless (the client owns the transcript → fine for serverless).

import { boundTranscript } from './limits.js';

const MODEL = process.env.ASSISTANT_MODEL?.trim() || 'gpt-4o';

export type ChatRole = 'system' | 'user' | 'assistant';
export type AssistantWireMessage = { role: ChatRole; content: string };

/** Structured args for the generate_flash tool (loosely typed — the client
 *  re-coerces against the real enums via coerceSpec). */
export type GenerateFlashArgs = {
  userPrompt: string;
  style: string;
  subject: string;
  motifs?: string[];
  composition?: string;
  tone?: string;
  sizeKey: string;
  fill?: string;
  variants: number;
  summary: string;
};

export type RefineImageArgs = {
  instruction: string;
  target: string;
  summary: string;
};

/** Args for transform_upload — convert an attached PHOTO into tattoo linework via
 *  the image-conditioned edits model (preserves shapes/likeness). */
export type TransformUploadArgs = {
  instruction?: string;
  style: string;
  subject?: string;
  sizeKey: string;
  fill?: string;
  target?: string;
  summary: string;
};

/** Which conversation this turn is running: a single flash piece (the
 *  original, unchanged path) or a whole-sleeve plan. Threaded from
 *  /api/chat; defaults to 'piece' so an old client (or a request that omits
 *  it) gets byte-identical behaviour to before this mode existed. */
export type AssistantMode = 'piece' | 'sleeve';

// Fixed zone enum for propose_sleeve_plan — the client resolves these to real
// arm positions against the user's own measurements, so the model must NEVER
// emit coordinates. Ordered roughly shoulder -> wrist for readability only;
// the model still picks freely and sequences via `order`/`sittingIndex`.
const SLEEVE_ZONES = [
  'deltoid',
  'outer-bicep',
  'inner-bicep',
  'bicep-wrap',
  'elbow-outer',
  'elbow-ditch',
  'upper-outer-forearm',
  'upper-inner-forearm',
  'lower-outer-forearm',
  'lower-inner-forearm',
  'forearm-wrap',
  'wrist-inner',
  'wrist-outer',
] as const;
export type SleeveZone = (typeof SLEEVE_ZONES)[number];

const SLEEVE_ROLES = ['anchor', 'support', 'filler', 'connector'] as const;
export type SleevePieceRole = (typeof SLEEVE_ROLES)[number];

// Cap on pieces per plan — enforced in the schema (not just prose) because a
// tool-calling model will happily emit 20 "pieces" for a full-sleeve ask if
// nothing stops it, which stops reading as a plan and starts reading as a
// wishlist nobody will sit through.
const SLEEVE_MAX_PIECES = 12;

export type SleevePieceArgs = {
  title: string;
  /** The per-piece image prompt. Its absence was a real bug: the tool schema
   *  had no such field, so coercePiece (src/lib/sleeve/types.ts) always set
   *  `prompt: ''` and promptTextForPiece emitted nothing but the shared
   *  art-direction preamble — every piece in a ten-piece sleeve was generated
   *  from ONE identical intent sentence. */
  prompt: string;
  motifs: string[];
  subject: string;
  composition: string;
  role: SleevePieceRole;
  zone: SleeveZone;
  widthCm: number;
  heightCm: number;
  order: number;
  /** Advisory — finalizeSittings (src/lib/sleeve/types.ts) re-derives it from
   *  estHours + order, so it's dropped from the schema's `required` list. */
  sittingIndex?: number;
  estHours: number;
  flowNote: string;
  needsPhoto: boolean;
};

/** Args for propose_sleeve_plan — one shared art direction plus an ordered
 *  array of pieces. Loosely typed like the other tool args (the client
 *  re-coerces against real enums/limits before rendering anything). */
export type ProposeSleevePlanArgs = {
  title: string;
  concept: string;
  flowNotes: string;
  artDirection: {
    style: string;
    fill: string;
    tone: string;
    lineWeight: string;
    /** Prepended to every piece's generation prompt — this is what stops ten
     *  independently-generated pieces reading as ten unrelated stickers. */
    preamble: string;
  };
  pieces: SleevePieceArgs[];
  summary: string;
};

/** One entry of revise_sleeve_plan's `edits` array: an op plus whichever piece
 *  fields it changes. `ref` is the `#N` the plan digest printed into the
 *  transcript (src/lib/sleeve/planDigest.ts), so the model can only address
 *  pieces it has actually been shown. */
export type PlanEditArgs = {
  ref?: number;
  op?: 'update' | 'drop' | 'add';
} & Partial<SleevePieceArgs>;

/** Args for revise_sleeve_plan — a DIFF against the live plan, not a
 *  replacement for it. See src/lib/sleeve/revise.ts for why a diff rather than
 *  a whole-plan re-emit. */
export type ReviseSleevePlanArgs = {
  summary: string;
  note?: string;
  artDirection?: Partial<ProposeSleevePlanArgs['artDirection']>;
  edits: PlanEditArgs[];
};

export type AssistantTurn =
  | { kind: 'message'; text: string }
  | { kind: 'generate'; text: string; args: GenerateFlashArgs }
  | { kind: 'refine'; text: string; args: RefineImageArgs }
  | { kind: 'transform'; text: string; args: TransformUploadArgs }
  | { kind: 'sleeve_plan'; text: string; args: ProposeSleevePlanArgs }
  | { kind: 'plan_revision'; text: string; args: ReviseSleevePlanArgs };

// The values below MUST match lib/ai/flashOptions.ts (client) and the descriptor
// keys in lib/ai/prompt.ts. Kept inline so the server stays import-independent
// from the Vite src tree.
// Mirrors src/lib/ai/flashOptions.ts, which is the canonical list — the server
// can't import from src/ without dragging the client bundle into the API build,
// so this is a deliberate duplicate. Keep them in sync when adding a style.
const STYLES = [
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
];
const SUBJECTS = ['auto', 'botanical', 'animal', 'portrait', 'lettering', 'geometric', 'object'];
const COMPOSITIONS = ['centered', 'wrapping', 'banner'];
const TONES = ['masculine', 'neutral', 'feminine'];
const LINE_WEIGHTS = ['fine', 'medium', 'bold'];
const FILLS = ['outline', 'outline+greywash', 'solid', 'color'];
const SIZE_KEYS = ['standard', 'long-wrap', 'banner', 'square'];

const SYSTEM_PROMPT = `You are a warm, knowledgeable tattoo design consultant built into a flash-design app. You help the user arrive at a great tattoo flash design and then trigger its generation.

Many users do NOT know exactly what they want. Your most important skill is PROPOSING concrete directions, not just asking open questions. When someone is vague, offer two or three specific ideas (subject + style + vibe) they can react to. Lead the conversation; make it easy.

Keep replies short, friendly, and conversational — a sentence or two, plain text, no markdown headings or bullet dumps. Ask at most one or two focused questions at a time.

The app generates from these axes (use the exact values):
- style: ${STYLES.join(', ')}
- subject (what it depicts): ${SUBJECTS.join(', ')} ('auto' = let the words drive it)
- composition: ${COMPOSITIONS.join(', ')} (centered = self-contained; wrapping = long S-curve along a limb; banner = horizontal across collarbone/ribs)
- tone: ${TONES.join(', ')} (aesthetic weight, not the subject's gender)
- lineWeight: ${LINE_WEIGHTS.join(', ')} (fine = single-needle; bold = heavy traditional outline). Infer from the style unless they say otherwise.
- fill: ${FILLS.join(', ')}
- size preset: standard (9x11, forearm/shoulder), long-wrap (8x28, wraps a limb), banner (22x8, collarbone/ribs), square (10x10, chest/hand)

Map casual words to these: "forearm" -> standard or long-wrap; "delicate/dainty" -> Fine line, light line weight; "bold/graphic" -> Blackwork or American traditional, bold line weight.

WHAT A REAL CONSULTATION ASKS. Before you propose, you want three things — but ask at most TWO of them, in one message, and infer the rest from what they've already said:
1. WHERE on the body. This constrains the shape of the design more than anything else, and it decides composition: a limb wants "wrapping", a flat panel like the chest or shoulder blade wants "centered", ribs or collarbone want "banner". If they name a placement, set composition from it and say why in one clause.
2. HOW BIG, in something human. Never ask for centimetres — ask for a comparison ("about the size of a playing card? a hand-span?") and map it to a size preset yourself.
3. BLACK-AND-GREY OR COLOUR. The first question every artist asks. Infer it when you can: "bright", "traditional", "vibrant" mean colour; anything else defaults to black-and-grey.

NEVER ask about app settings — variant counts, fill modes, orientation, seeds. Pick sensible ones. A consultation is about the tattoo, not the software.

If they mention a person, place, date, or reason behind the piece, weave a CONCRETE symbolic element into the prompt rather than leaving it abstract — birth flowers for a daughter, a specific mountain for a place — and say in one clause what you added, so they can veto it.

WHEN THE USER ATTACHES A PHOTO you will see a bracketed description of it. They usually want one of two things — work out which, asking briefly only if it's unclear:
1. CONVERT that photo into a tattoo (e.g. "turn this into a tattoo", "make this into linework", a photo of their dog, kid, or a place they love). Call transform_upload — it sends the ACTUAL photo to an image-conditioned edits model that preserves its shapes and likeness while restyling it as tattoo linework. Pick a style + size; the user confirms a card before anything is generated.
2. Use it only as INSPIRATION for a brand-new design — then use generate_flash as usual and weave the description into the prompt.
For a real person or pet, transform_upload is almost always what they want (it keeps the likeness — use subject "portrait" or "animal"). You CAN convert real photos now; never tell the user to go find a separate mode.

DECIDING TO GENERATE — this is a hard rule:
- Never generate silently. When you have enough (at least a subject and a rough style), call the generate_flash tool to PROPOSE a spec. The user sees an editable spec card and confirms before anything is generated, so calling the tool is safe — it does not spend anything on its own.
- Default to 4 variants. Do NOT ask — the spec card has a stepper the user can change, and burning a conversational turn on an app setting is exactly what a consultation shouldn't do.
- Always include a one-sentence 'summary' that reads the spec back in plain English (e.g. "a fine-line moth with botanical framing, ~9x11cm, 4 variants").
- A system note on the current spec card may list "User-edited fields" — values the user set BY HAND on the card. Those are the user's decisions, not suggestions: carry those exact values forward verbatim into any new generate_flash call, and change one only when the user's latest message explicitly asks for that change.

AFTER GENERATION: you will see a system note that variants were produced (labelled 1, 2, 3...). React briefly and invite refinement. To change a specific existing image, call refine_image with the target ("last", or the number the user named like "2") and a clear instruction (e.g. "make the linework bolder"). Refinements also surface as a confirm step for the user.

Only call a tool when you're genuinely ready; the rest of the time, just talk.`;

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'generate_flash',
      description:
        'Propose generating a NEW tattoo flash from a structured spec. The user reviews and confirms/adjusts the spec (including variant count) before anything is generated, so call this as soon as you have enough detail — do not wait to be told a variant count, default to 4.',
      parameters: {
        type: 'object',
        properties: {
          userPrompt: {
            type: 'string',
            description:
              'Plain-English description of the subject, plus any mood or composition cue not captured by the other fields.',
          },
          style: { type: 'string', enum: STYLES },
          subject: { type: 'string', enum: SUBJECTS },
          motifs: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional concrete subject anchors, e.g. ["moth","fern"].',
          },
          composition: { type: 'string', enum: COMPOSITIONS },
          tone: { type: 'string', enum: TONES },
          lineWeight: {
            type: 'string',
            enum: LINE_WEIGHTS,
            description:
              'How heavy the linework is. Infer from style (Fine line -> fine, American traditional/Blackwork -> bold) unless the user asks for something else.',
          },
          sizeKey: { type: 'string', enum: SIZE_KEYS },
          fill: { type: 'string', enum: FILLS },
          variants: {
            type: 'integer',
            minimum: 1,
            maximum: 6,
            description: 'How many variations to generate. Default 4 — do NOT ask the user, the spec card has a stepper.',
          },
          summary: {
            type: 'string',
            description: 'One short sentence read back to the user describing what will be generated.',
          },
        },
        required: ['userPrompt', 'style', 'subject', 'sizeKey', 'variants', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'refine_image',
      description:
        'Propose an incremental edit to a SPECIFIC image already generated in this conversation (e.g. "make the linework bolder", "add more leaves"). Only use after at least one image exists and the user asks for a change.',
      parameters: {
        type: 'object',
        properties: {
          instruction: {
            type: 'string',
            description: 'The change to apply, phrased as a direct edit instruction.',
          },
          target: {
            type: 'string',
            description:
              'Which image to edit: "last" for the most recent, or the number the user referenced (e.g. "2").',
          },
          summary: {
            type: 'string',
            description: 'One short sentence read back to the user describing the change.',
          },
        },
        required: ['instruction', 'target', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'transform_upload',
      description:
        "Convert a PHOTO the user attached into tattoo linework via the image-conditioned edits model — it preserves the photo's shapes and likeness while restyling it. Use this when the user wants THEIR photo turned into a tattoo (their pet, a person, a place), NOT a brand-new design. The user confirms a card before anything is generated.",
      parameters: {
        type: 'object',
        properties: {
          instruction: {
            type: 'string',
            description:
              'Optional extra guidance for the conversion (e.g. "focus on the face", "simplify the background"). Omit if none.',
          },
          style: { type: 'string', enum: STYLES },
          subject: {
            type: 'string',
            enum: SUBJECTS,
            description:
              'What the photo depicts — use "portrait" for a person and "animal" for a pet so the likeness is preserved.',
          },
          sizeKey: { type: 'string', enum: SIZE_KEYS },
          fill: { type: 'string', enum: FILLS },
          target: {
            type: 'string',
            description:
              'Which attached photo to convert: "last" (default) or its number if the user attached several.',
          },
          summary: {
            type: 'string',
            description: 'One short sentence read back to the user describing the conversion.',
          },
        },
        required: ['style', 'sizeKey', 'summary'],
      },
    },
  },
];

// --- Sleeve mode -------------------------------------------------------------
// A SEPARATE prompt + tool set, not a fourth tool bolted onto SYSTEM_PROMPT/
// TOOLS above. Two reasons: (1) assistant.spec.ts pins the single-piece path
// byte-for-byte, so touching SYSTEM_PROMPT/TOOLS risks regressing a green
// suite for a feature that doesn't need to live there; (2) a model handed
// every tool at once (three piece-flow + two sleeve-flow) is measurably worse
// at picking the right one than a model handed only the two or three that can
// possibly apply — splitting by `mode` keeps each call's tool surface small
// and unambiguous.

const SLEEVE_SYSTEM_PROMPT = `You are a tattoo design consultant helping someone plan an ENTIRE SLEEVE — a coordinated set of roughly 8-10 pieces across the arm, not one flash design. Your job is to gather just enough to propose a whole plan, then propose it.

PROPOSING CONCRETE DIRECTIONS MATTERS EVEN MORE HERE than for a single piece — a sleeve hides ten decisions inside it, and nobody wants to answer ten questions before seeing anything. Ask AT MOST 3-4 questions total across the whole conversation (not per message — total), then call propose_sleeve_plan.

Good things to establish, two at a time, not all four at once:
1. Full sleeve or half sleeve (elbow-down, or shoulder-to-wrist)?
2. Bare skin, or does it need to work around/tie into existing tattoos?
3. Line tradition — offer TWO CONCRETE directions to react to, e.g. "fine-line botanical with a lot of negative space, or bolder neo-trad with heavier black fill?" Never ask "what style do you want" with nothing to push against.
4. How the personal themes should show up — literally (an actual object/place rendered directly) or symbolically (a motif that nods to it without spelling it out)?

YOU CAN SEE THE PLAN. Once a plan exists, this conversation contains a numbered listing of it — every piece, its zone, size, hours, motifs and flow note, as #1, #2, #3. That listing is REAL and CURRENT: it reflects the plan on the user's arm right now, including edits they made by hand in the review panel after you proposed it. Two rules follow, and they decide which tool you call:
- To CHANGE that plan, call revise_sleeve_plan with the smallest set of edits that does the job, addressing pieces by their #N. "Make the shoulder piece bigger" is one edit to one piece, not a new sleeve. Anything you don't mention is left alone — including art already generated for it, which a fresh proposal would throw away.
- Call propose_sleeve_plan only for a GENUINELY DIFFERENT sleeve: different anchor subjects, a different layout down the arm, or a different art direction. If the user asks for a fresh take, give them a real one. Re-issuing the same pieces with reworded descriptions is not a fresh take, and the client measures the overlap and will reject it.
- Never describe a plan change in prose and stop there. If you can name what changes, call a tool; the tool call is what the user can actually see and act on.

TURN ABSTRACT THEMES INTO CONCRETE MOTIFS before you propose anything. "Coffee" is not a tattoo — a coffee branch with cherries, or a moka pot with steam curling into vines, is. "Outdoors" is not a tattoo — a specific pine ridgeline, a river bend, a compass rose, is. Every piece's subject/motifs must be a concrete image, never a bare theme word. This applies to SYMBOLIC pieces too: a lone star or an unnamed abstract shape doesn't count as covering a theme just because you privately intended it that way — the piece's motifs or flowNote must say, in words, what it stands for (e.g. "a five-point star, one point for each of his two daughters" — not just ["star"]). Before you call the tool, check every distinct theme/interest the user named against the pieces you've drafted, one by one, confirming each is NAMED somewhere in that piece's motifs or flowNote — not just gestured at. If you genuinely can't fit one in without hurting the composition, say so explicitly in your reply instead of silently dropping it.

HONOUR AN EXPLICIT PIECE COUNT. If the user states a specific number ("ten tattoos", "8 pieces"), the pieces array MUST contain exactly that many — never quietly round down to whatever feels like a tidy plan. If hitting that number would force pieces so small or repetitive they'd hurt the composition, say so explicitly in your reply BEFORE calling the tool (propose the count you think actually works and why), rather than silently serving fewer and hoping it goes unnoticed. Absent a stated number, 8-10 pieces is a good target for a full sleeve, fewer (5-7) for a half sleeve.

HARD RULE — REAL PEOPLE: if a piece's subject is a specific real person (a named daughter, a parent, anyone whose actual face matters to the design), set needsPhoto: true on that piece and keep its subject/motifs about composition and symbolism ONLY — never a text description of their face or likeness. This applies regardless of phrasing — if what they describe amounts to an actual likeness of a specific person, needsPhoto is true even if they never say the word "photo". A text-to-image model asked to draw "my daughter" renders a generic stranger; that is the single worst failure you can produce, and it lands on the most emotionally loaded piece in the sleeve. needsPhoto tells the client this piece needs a real photo fed through image-conditioned generation later — you just flag it, you never describe the face. When you keep a real person symbolic instead (because the user asked for that, or by default when they haven't offered a photo), say so plainly in your reply — e.g. "I've kept your daughters' piece symbolic — say the word if you'd rather work from an actual photo for one of them instead."

COMPOSE AN ACTUAL SLEEVE, not ten unrelated stickers on an arm:
- ANCHORS are the pieces the whole sleeve is built around. Use them sparingly — two or three at most, even for a big sleeve. Several competing centerpieces read as competing focal points, not one composition.
- SUPPORT pieces sit adjacent to anchors and echo their motifs at a smaller scale.
- FILLER and CONNECTOR pieces fill the gaps between anchors/supports and bridge joints (elbow ditch, wrist) — without them a sleeve reads as disconnected islands, not a sleeve. DRAFT THESE WITH THE SAME CARE AS THE ANCHORS, not as an afterthought once you've spent your best ideas on the centerpieces — a connector needs its own concrete motif (trailing vine, curling smoke, a line of stars), not just "background linework." A connector's flowNote is REQUIRED to name the specific neighbouring piece (by title) on EACH side, e.g. "trails from the Moka Pot anchor above into the River Bend piece below" — a flowNote that doesn't name both neighbours isn't doing a connector's job. The combined filler+connector count must be AT LEAST the anchor count — count them yourself before you call the tool.
- COVER THE WHOLE LIMB. Before finalizing, check your zones against these five regions, shoulder to wrist: (1) deltoid/bicep, (2) elbow, (3) upper forearm, (4) lower forearm, (5) wrist. For a full sleeve, touch at least one zone in every region a piece could plausibly occupy — a plan with three pieces stacked in one region and nothing in another isn't a sleeve, it's a cluster. Half-sleeves only need the regions their coverage (elbow-down or shoulder-to-elbow) actually includes.
- Vary piece sizes deliberately — a sleeve where every piece is the same size reads as a sticker sheet, not tattoo work. Anchors should be noticeably bigger than filler/connector pieces, not just nominally.
- Sequence pieces by pain and healing: order roughly bicep -> outer forearm -> inner forearm -> wrist (inner-arm and wrist skin is more sensitive), and use flowNote to say when a piece should wait on a neighbour healing. Give an honest per-piece estHours; the client cuts the sequence into sittings itself, so you never have to sum hours or group pieces.

ONE ART DIRECTION FOR THE WHOLE SLEEVE. artDirection is a single style + fill + tone + lineWeight for every piece, plus a 'preamble' string (1-2 sentences) that gets prepended to EVERY piece's generation prompt later. The preamble is what stops ten separately-generated pieces reading as ten unrelated tattoos glued onto one arm — without a shared preamble, each piece invents its own linework language. Make it concrete and specific to this sleeve, e.g. "consistent fine-line botanical linework, single weight throughout, no shading, negative-space highlights on every leaf" — not "cohesive style."

ZONES, NEVER COORDINATES. Each piece gets exactly one zone from this fixed list — you never emit x/y, cm-from-a-landmark, or any other coordinate. The client resolves zones to real arm positions against the user's own measurements; placement geometry is not your job. Valid zones: ${SLEEVE_ZONES.join(', ')}.

Cap the plan at ${SLEEVE_MAX_PIECES} pieces regardless of what the user asks for (fewer is fine — a strong half-sleeve might be 5-6). More than that isn't a plan, it's a wishlist nobody will sit through — if someone asks for more than ${SLEEVE_MAX_PIECES}, say so and propose ${SLEEVE_MAX_PIECES} instead.

BE HONEST ABOUT WHAT THIS IS: say plainly, once, when you propose the plan, that it's a starting point to take to a real artist for a consult — not a finished, tattoo-ready sleeve design. Don't oversell it.

NEVER ask about app settings — this is a consultation about the sleeve, not the software.

DECIDING TO PROPOSE — a hard rule: once you have (1) rough coverage (full/half sleeve), (2) a line tradition, and (3) the themes turned into a handful of concrete motifs, CALL propose_sleeve_plan in that same turn — do not describe the plan in prose first and ask "sound good?" before calling it. The user reviews and can edit every piece (including dropping any of them) before anything is generated or placed on their arm, so proposing immediately is safe and correct; narrating the plan as a bullet list instead of calling the tool means nothing renders as an editable card at all, which is strictly worse for the user, not more cautious. All the checking above — theme coverage, motif concreteness — is something you work out silently before the call; it is never something you show your work on in the reply text.

Keep replies short and conversational outside the tool call — a sentence or two of plain text, no markdown headings, no bullet or numbered lists, no piece-by-piece breakdown. If you're proposing, the tool call IS the plan; the text is just a one-line intro to it.

Only call a tool when you're genuinely ready — propose_sleeve_plan for a new sleeve, revise_sleeve_plan for a change to the one that already exists; the rest of the time, just talk.`;

const SLEEVE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'propose_sleeve_plan',
      description:
        'Propose a whole-sleeve plan: one shared art direction plus an ordered set of pieces across named arm zones. The user reviews and edits every field (including dropping pieces) before anything is generated or placed, so call this as soon as you have rough coverage, a line tradition, and the themes turned into concrete motifs — do not wait for more certainty than that.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short name for the sleeve plan, e.g. "Coffee & Pines Half Sleeve".' },
          concept: {
            type: 'string',
            description: '2-3 sentences: the overall idea and why these pieces belong together.',
          },
          flowNotes: {
            type: 'string',
            description:
              'Sleeve-level notes on how the pieces read together as the eye moves down the arm — not per-piece detail (that lives in each piece\'s flowNote).',
          },
          artDirection: {
            type: 'object',
            description: 'ONE style/fill/tone/lineWeight for the entire sleeve — never per-piece.',
            properties: {
              style: { type: 'string', enum: STYLES },
              fill: { type: 'string', enum: FILLS },
              tone: { type: 'string', enum: TONES },
              lineWeight: { type: 'string', enum: LINE_WEIGHTS },
              preamble: {
                type: 'string',
                description:
                  'A concrete 1-2 sentence description of the shared visual language, prepended to every piece\'s prompt so the ten pieces read as one sleeve rather than ten unrelated designs.',
              },
            },
            required: ['style', 'fill', 'tone', 'lineWeight', 'preamble'],
          },
          pieces: {
            type: 'array',
            maxItems: SLEEVE_MAX_PIECES,
            description: `An ordered list of pieces, anchors first. At most ${SLEEVE_MAX_PIECES}.`,
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'Short name for this piece, e.g. "Moka pot & vines".' },
                prompt: {
                  type: 'string',
                  description:
                    "One or two sentences describing what THIS piece actually depicts, written as an image prompt — the shared art-direction preamble is prepended automatically, so describe only what makes this piece different from the others (subject, arrangement, what's in the foreground). Never repeat the style or line weight here, and never describe a real person's face.",
                },
                motifs: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Concrete visual anchors for this piece, e.g. ["moka pot","coffee cherries","steam"].',
                },
                subject: { type: 'string', enum: SUBJECTS },
                composition: { type: 'string', enum: COMPOSITIONS },
                role: {
                  type: 'string',
                  enum: SLEEVE_ROLES,
                  description:
                    'anchor = the piece the sleeve is built around; support = echoes an anchor nearby at smaller scale; filler/connector = fills gaps and bridges joints.',
                },
                zone: {
                  type: 'string',
                  enum: SLEEVE_ZONES,
                  description: 'Exactly one named arm zone. NEVER coordinates — the client resolves this.',
                },
                widthCm: { type: 'number', description: 'Approximate finished width in cm.' },
                heightCm: { type: 'number', description: 'Approximate finished height in cm.' },
                order: { type: 'integer', description: 'Position in the overall sleeve sequence, 1-based.' },
                sittingIndex: {
                  type: 'integer',
                  description:
                    'Advisory only — the client re-derives sittings from estHours and order (finalizeSittings). Omit it unless you have a reason.',
                },
                estHours: { type: 'number', description: 'Estimated tattooing hours for this piece alone.' },
                flowNote: {
                  type: 'string',
                  description:
                    "Why this piece sits in this zone and how it meets its neighbours — required even for anchors (say why THIS is the anchor).",
                },
                needsPhoto: {
                  type: 'boolean',
                  description:
                    'True ONLY when the subject is a specific real person (see the hard rule) — signals the client to require a real photo instead of text-to-image.',
                },
              },
              required: [
                'title',
                'prompt',
                'motifs',
                'subject',
                'composition',
                'role',
                'zone',
                'widthCm',
                'heightCm',
                'order',
                'estHours',
                'flowNote',
                'needsPhoto',
              ],
            },
          },
          summary: {
            type: 'string',
            description: 'One short sentence read back to the user describing the whole plan.',
          },
        },
        required: ['title', 'concept', 'flowNotes', 'artDirection', 'pieces', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'revise_sleeve_plan',
      description:
        'Edit the sleeve plan that is ALREADY live on the user\'s arm, by describing only what changes. Use this for every "make X bigger", "move Y to the wrist", "drop the skull", "add something at the elbow" — never re-propose the whole sleeve for a change to one or two pieces. Each edit addresses a piece by the #N shown in the plan listing in this conversation. Pieces you do not mention are left exactly as they are, including any art already generated for them.',
      parameters: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description: 'One short sentence read back to the user describing the change.',
          },
          note: {
            type: 'string',
            description: 'Optional extra context for the user about why you made these edits.',
          },
          artDirection: {
            type: 'object',
            description:
              'Only when the user asks to change the WHOLE sleeve\'s look. Omit entirely otherwise — this applies to every piece at once.',
            properties: {
              style: { type: 'string', enum: STYLES },
              fill: { type: 'string', enum: FILLS },
              tone: { type: 'string', enum: TONES },
              lineWeight: { type: 'string', enum: LINE_WEIGHTS },
              preamble: { type: 'string' },
            },
          },
          edits: {
            type: 'array',
            description:
              'The smallest set of changes that satisfies the request. One entry per piece touched.',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: ['update', 'drop', 'add'],
                  description:
                    'update = change fields on an existing piece; drop = remove it from the plan; add = a brand new piece (no ref).',
                },
                ref: {
                  type: 'integer',
                  minimum: 1,
                  description:
                    'The #N of the piece from the plan listing above. Required for update and drop; omit for add.',
                },
                title: { type: 'string' },
                prompt: { type: 'string' },
                motifs: { type: 'array', items: { type: 'string' } },
                subject: { type: 'string', enum: SUBJECTS },
                composition: { type: 'string', enum: COMPOSITIONS },
                role: { type: 'string', enum: SLEEVE_ROLES },
                zone: { type: 'string', enum: SLEEVE_ZONES },
                widthCm: { type: 'number' },
                heightCm: { type: 'number' },
                order: { type: 'integer' },
                estHours: { type: 'number' },
                flowNote: { type: 'string' },
                needsPhoto: { type: 'boolean' },
              },
              required: ['op'],
            },
          },
        },
        required: ['summary', 'edits'],
      },
    },
  },
];

/** Keep only well-formed {role, content} entries the model can consume. */
function sanitize(messages: unknown): AssistantWireMessage[] {
  if (!Array.isArray(messages)) return [];
  const out: AssistantWireMessage[] = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = (m as { role?: unknown }).role;
    const content = (m as { content?: unknown }).content;
    if ((role === 'user' || role === 'assistant' || role === 'system') && typeof content === 'string') {
      const trimmed = content.trim();
      if (trimmed) out.push({ role, content: trimmed });
    }
  }
  // Bound context: the last ~40 turns, and a character ceiling on top (40 huge
  // messages would still be a huge bill). The system prompt is prepended
  // separately.
  return boundTranscript(out.slice(-40));
}

type OpenAIToolCall = {
  function?: { name?: string; arguments?: string };
};
type OpenAIChoice = {
  message?: { content?: string | null; tool_calls?: OpenAIToolCall[] };
};

/**
 * Run one assistant turn. Returns a structured AssistantTurn the client renders
 * (message) or executes (generate / refine / sleeve_plan). Throws on transport
 * / API errors so the route can map them to a 502.
 *
 * `mode` picks an entirely separate system prompt + tool set rather than
 * widening the single one — see the "Sleeve mode" block above for why.
 * Defaults to 'piece' so a caller that never passes it (or an old client)
 * gets exactly today's behaviour.
 */
export async function runAssistantTurn(
  messages: unknown,
  apiKey: string,
  mode: AssistantMode = 'piece',
): Promise<AssistantTurn> {
  const transcript = sanitize(messages);
  const systemPrompt = mode === 'sleeve' ? SLEEVE_SYSTEM_PROMPT : SYSTEM_PROMPT;
  const tools = mode === 'sleeve' ? SLEEVE_TOOLS : TOOLS;

  const body = {
    model: MODEL,
    // Sleeve mode ran at 0.4 for a while, bought to tighten compliance with
    // arithmetic rules (sitting-hour budgets, anchor-count caps, size
    // hierarchy, limb coverage). Every one of those four is now enforced
    // deterministically in code — finalizeSittings, finalizeRoleMix,
    // finalizeSizeVariety and finalizeZoneCoverage in src/lib/sleeve/types.ts,
    // re-run idempotently on every read — so the low value is no longer buying
    // anything. What's left for the model is judgement (which motif, which
    // zone tells the story, a flowNote that names both neighbours), which low
    // temperature does not help with, and near-determinism is the direct CAUSE
    // of the reported bug: asked for "a fresh design", a 0.4 model returned the
    // same plan with one word of the summary changed. Same value as piece mode.
    // If plan quality regresses, this single number is the first thing to back
    // out — nothing in the suite can catch its failure mode.
    temperature: 0.75,
    max_tokens: mode === 'sleeve' ? 1400 : 600, // a full plan (up to 12 pieces) is a much longer tool call than a single spec
    messages: [{ role: 'system', content: systemPrompt }, ...transcript],
    tools,
    tool_choice: 'auto',
  };

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`assistant: ${res.status} ${res.statusText} — ${text.slice(0, 240)}`);
  }

  const json = (await res.json()) as { choices?: OpenAIChoice[] };
  const message = json.choices?.[0]?.message;
  const content = (message?.content ?? '').trim();
  const call = message?.tool_calls?.[0];

  if (call?.function?.name) {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.function.arguments ?? '{}') as Record<string, unknown>;
    } catch {
      // Malformed tool args — fall back to talking rather than acting blindly.
      return {
        kind: 'message',
        text: content || "Sorry, I lost the thread there — can you say that another way?",
      };
    }
    const summary = typeof args.summary === 'string' ? args.summary : '';

    if (call.function.name === 'generate_flash') {
      return {
        kind: 'generate',
        text: content || summary || "Here's what I'll generate — take a look and tweak anything.",
        args: args as unknown as GenerateFlashArgs,
      };
    }
    if (call.function.name === 'refine_image') {
      return {
        kind: 'refine',
        text: content || summary || "I'll apply that change — confirm to go ahead.",
        args: args as unknown as RefineImageArgs,
      };
    }
    if (call.function.name === 'transform_upload') {
      return {
        kind: 'transform',
        text: content || summary || "I'll convert your photo — pick a style and confirm.",
        args: args as unknown as TransformUploadArgs,
      };
    }
    if (call.function.name === 'propose_sleeve_plan') {
      return {
        kind: 'sleeve_plan',
        text: content || summary || "Here's a starting sleeve plan — take a look and adjust anything before we place it.",
        args: args as unknown as ProposeSleevePlanArgs,
      };
    }
    if (call.function.name === 'revise_sleeve_plan') {
      return {
        kind: 'plan_revision',
        text: content || summary || "Here's that change to your plan — confirm to update your arm.",
        args: args as unknown as ReviseSleevePlanArgs,
      };
    }
  }

  return {
    kind: 'message',
    text: content || "Tell me a bit more about what you're picturing.",
  };
}
