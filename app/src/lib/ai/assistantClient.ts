// Client orchestration for the conversational design assistant.
//
// The server (/api/chat) only runs the TEXT turn and tells us what to do; this
// module owns the rest of the loop:
//   1. flatten the rich thread into a plain transcript the model reads,
//   2. POST it and get back a message OR a structured action,
//   3. when the action is generate/refine (after the user confirms), run the
//      EXISTING image pipeline (build prompt -> /api/generate -> upload blob ->
//      library) and hand the model a short note so the chat can continue.
//
// Nothing here re-implements generation: generate reuses getProvider()+buildPrompt
// exactly like the Flash screen, and refine reuses generateRefinement verbatim.

import { getProvider } from '.';
import { buildPrompt, buildLineworkPrompt } from './prompt';
import {
  coerceSpec,
  sizePresetByKey,
  STYLES,
  SUBJECTS,
  SIZE_PRESETS,
  COMPOSITIONS,
  TONES,
  LINE_WEIGHTS,
  FILLS,
  type FlashSpec,
} from './flashOptions';
import type { FlashConstraints, FlashFill, FlashSubject } from './types';
import { generateRefinement, flattenOnWhite } from './refine';
import { putFlashBlob, loadImageBlob } from '../storage/flashStore';
import { useLibraryStore } from '../../stores/libraryStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type {
  AssistantMessage,
  AssistantVariant,
  ProposalStatus,
} from '../../stores/assistantStore';
import type { SleevePlan } from '../sleeve/types';
import { serializePlanForModel } from '../sleeve/planDigest';

const PALETTE = ['#e7563a', '#6e8fd9', '#4ea672', '#d4a24a', '#b06ad9', '#3aa8c8'];

// --- wire protocol (mirrors server/assistant.ts) ----------------------------

type WireMessage = { role: 'system' | 'user' | 'assistant'; content: string };

/** Which conversation this turn runs — threaded straight through to
 *  /api/chat's `mode` (server/assistant.ts's AssistantMode). Defaults to
 *  'piece' wherever it's omitted so an old call site (or a piece thread that
 *  never passes it) gets today's behaviour byte-for-byte. */
export type AssistantChatMode = 'piece' | 'sleeve';

export type AssistantTurn =
  | { kind: 'message'; text: string }
  | { kind: 'generate'; text: string; args: Record<string, unknown> }
  | { kind: 'refine'; text: string; args: { instruction?: string; target?: string; summary?: string } }
  | {
      kind: 'transform';
      text: string;
      args: {
        instruction?: string;
        style?: string;
        subject?: string;
        sizeKey?: string;
        fill?: string;
        target?: string;
        summary?: string;
      };
    }
  // Loosely typed like every other tool's args — the client re-coerces via
  // coerceSleevePlan (lib/sleeve/types.ts) before anything is stored or
  // rendered, same discipline generate_flash's coerceSpec already applies.
  | { kind: 'sleeve_plan'; text: string; args: Record<string, unknown> }
  // A DIFF against the plan already live on the user's arm — see
  // lib/sleeve/revise.ts. Same loose typing; applyPlanEdits re-coerces.
  | { kind: 'plan_revision'; text: string; args: Record<string, unknown> };

export type WireTranscriptOpts = {
  /**
   * The plan currently live on the user's arm, read from useSleevePlanStore
   * at call time — NOT the frozen `plan` snapshot on the chat message.
   *
   * These diverge constantly and the difference is the whole point: the review
   * panel (SleevePlanPanel) writes drops/resizes/re-zones straight to the
   * store, while the chat message keeps whatever the model originally
   * proposed. Replaying the message's copy would describe a plan the user has
   * already changed, and then "make the shoulder piece bigger" would be
   * applied to a shoulder piece they dropped ten seconds ago.
   *
   * Only used for the plan message the user actually COMMITTED, and only when
   * its draftId matches — a user who switched active drafts mid-thread must
   * not be shown a digest of a different arm's plan.
   */
  livePlan?: SleevePlan | null;
  /**
   * A one-off system line appended to the very end of the transcript, for the
   * turn only. Never persisted into the thread: this carries machine-generated
   * corrections (see novelty.ts's describeOverlap) that are addressed to the
   * model, not to the user, and showing them in the chat would read as the app
   * talking to itself.
   */
  systemNote?: string;
};

/** Framing for the replayed plan digest, by what the user did with it. The
 *  status is the whole difference between "here is a proposal you made" and
 *  "here is what is on their skin" — without it the model treats a declined
 *  plan as live and iterates on something the user rejected. */
function planNoteHeader(status: ProposalStatus): string {
  if (status === 'generated') {
    return 'This is the plan currently live on the user\'s arm — its CURRENT contents, including any edits they have made by hand since you proposed it. To change it, call revise_sleeve_plan with the smallest set of edits.';
  }
  if (status === 'cancelled') {
    return 'The user declined this sleeve plan. It is NOT on their arm. For reference, this is what they turned down:';
  }
  return 'Plan you proposed, awaiting the user\'s decision (not on their arm yet):';
}

/**
 * The generation spec as the MODEL reads it — the piece-mode sibling of
 * serializePlanForModel. Serialized from the message's CURRENT spec, which is
 * where the card's edits land (updateMessage), so a field the user changed by
 * hand is what the model sees on its next turn. Without this the transcript
 * carried only the model's own prose and every hand edit was invisible —
 * the model's next proposal would casually "revert" it.
 */
export function serializeSpecForModel(spec: FlashSpec): string {
  const preset = sizePresetByKey(spec.sizeKey);
  return [
    `description: ${spec.userPrompt || '(none)'}`,
    `style: ${spec.style} · subject: ${spec.subject} · size: ${preset.label} (${preset.widthCm}x${preset.heightCm}cm)`,
    `composition: ${spec.composition} · tone: ${spec.tone} · fill: ${spec.fill}` +
      (spec.lineWeight ? ` · line weight: ${spec.lineWeight}` : ''),
    `variants: ${spec.variants}` +
      (spec.motifs.length ? ` · motifs: ${spec.motifs.join(', ')}` : ''),
  ].join('\n');
}

// --- user-edited spec authority ---------------------------------------------
//
// Hand edits on the spec card are stored on the message and replayed to the
// model flagged "authoritative" (see the pending-proposal branch below), but a
// prompt is a request, not a constraint: reproduced 2/2, the model's next
// propose_spec casually reset a hand-set variant count (4→2 edit came back 4).
// So the client enforces authority deterministically: when a new proposal
// arrives, every field the user edited by hand is overlaid back onto it —
// UNLESS the user's latest message actually talked about that field, in which
// case the model is doing what it was just told and its value wins.

/** Every FlashSpec field, for diffing an edit against the message's spec. */
const ALL_SPEC_FIELDS = [
  'userPrompt',
  'style',
  'subject',
  'motifs',
  'composition',
  'tone',
  'lineWeight',
  'sizeKey',
  'fill',
  'variants',
] as const satisfies readonly (keyof FlashSpec)[];

/** Fields the merge protects. `userPrompt` and `motifs` are deliberately
 *  absent: the description IS the conversation — the model rewrites it every
 *  time the subject evolves, and no vocabulary heuristic can tell "changed
 *  because the user asked" from "changed because the chat moved on" for
 *  freeform text. Their edits are still tracked and flagged on the wire; the
 *  model just isn't overridden on them. */
const MERGEABLE_SPEC_FIELDS = [
  'style',
  'subject',
  'sizeKey',
  'variants',
  'composition',
  'tone',
  'fill',
  'lineWeight',
] as const satisfies readonly (keyof FlashSpec)[];

/** Which fields differ between two specs — what onEditSpec records as
 *  hand-edited when the SpecEditor writes through. */
export function diffSpecFields(a: FlashSpec, b: FlashSpec): (keyof FlashSpec)[] {
  return ALL_SPEC_FIELDS.filter((f) =>
    f === 'motifs' ? a.motifs.join('\0') !== b.motifs.join('\0') : a[f] !== b[f],
  );
}

/** Terms whose presence in the user's latest message mean they asked to change
 *  that field, releasing it back to the model. Lowercase substring match,
 *  deliberately generous: a false "they asked" only means the model's value is
 *  taken — i.e. the old behaviour — while a false "they didn't" would pin a
 *  value the user explicitly tried to change through chat. */
function specFieldVocab(field: keyof FlashSpec): string[] {
  switch (field) {
    case 'style':
      return ['style', ...STYLES.map((s) => s.toLowerCase())];
    case 'subject':
      return ['subject', ...SUBJECTS.flatMap((s) => s.label.toLowerCase().split(' · '))];
    case 'sizeKey':
      return ['size', 'bigger', 'smaller', 'larger', 'tiny', 'huge', ...SIZE_PRESETS.map((p) => p.label)];
    case 'variants':
      return ['variant', 'variation', 'version', 'option', 'how many'];
    case 'composition':
      return ['composition', ...COMPOSITIONS];
    case 'tone':
      return ['tone', ...TONES];
    case 'fill':
      return ['fill', 'colour', 'greywash', 'grey wash', 'shading', ...FILLS];
    case 'lineWeight':
      return ['line weight', 'lineweight', 'thicker', 'thinner', 'heavier lines', ...LINE_WEIGHTS];
    default:
      return [];
  }
}

/** "variants 2" / "size long wrap" — the human-readable receipt one kept edit
 *  renders as in the card's "kept your edits" note. */
function keptEditLabel(field: keyof FlashSpec, spec: FlashSpec): string {
  switch (field) {
    case 'sizeKey':
      return `size ${sizePresetByKey(spec.sizeKey).label}`;
    case 'variants':
      return `variants ${spec.variants}`;
    case 'lineWeight':
      return `line weight ${spec.lineWeight ?? 'auto'}`;
    default:
      return `${field} ${String(spec[field] ?? '')}`;
  }
}

/**
 * Overlay the user's hand edits from the previous card onto the model's fresh
 * proposal. Returns the merged spec, the fields that remain user-authoritative
 * (they carry to the new card so authority survives proposal→proposal chains),
 * and a receipt line per value the model tried to change but didn't get to.
 */
export function mergeSpecWithUserEdits(args: {
  /** The model's fresh proposal, already coerced. */
  proposed: FlashSpec;
  /** The spec on the previous card — where the user's hand edits live. */
  prior: FlashSpec;
  /** The previous card's hand-edited field set. */
  editedFields: readonly (keyof FlashSpec)[];
  /** The user's latest message; mentioning a field's vocabulary releases it. */
  latestUserText: string;
}): { spec: FlashSpec; editedFields: (keyof FlashSpec)[]; kept: string[] } {
  const text = args.latestUserText.toLowerCase();
  const spec: FlashSpec = { ...args.proposed };
  const editedFields: (keyof FlashSpec)[] = [];
  const kept: string[] = [];
  for (const field of MERGEABLE_SPEC_FIELDS) {
    if (!args.editedFields.includes(field)) continue;
    if (specFieldVocab(field).some((t) => text.includes(t))) continue; // released — model wins
    editedFields.push(field);
    if (spec[field] !== args.prior[field]) {
      Object.assign(spec, { [field]: args.prior[field] });
      kept.push(keptEditLabel(field, args.prior));
    }
  }
  return { spec, editedFields, kept };
}

/**
 * Flatten the rich thread into the plain user/assistant/system transcript the
 * model consumes. Images collapse to their one-line description; generated
 * grids become a short system note so the model knows what's on screen without
 * us re-shipping pixels every turn.
 *
 * `opts` is an OPT-IN options bag on purpose: piece mode passes nothing, so
 * its wire body is byte-identical to what it was before sleeve mode learned to
 * replay plans, and e2e/assistant.spec.ts stays a guard rather than a casualty.
 */
export function buildWireTranscript(
  messages: AssistantMessage[],
  opts: WireTranscriptOpts = {},
): WireMessage[] {
  const out: WireMessage[] = [];
  let uploadN = 0;
  // Only the NEWEST plan message is serialized in full. Older ones collapse to
  // a one-line stub — a token guard, but also simply true: sleevePlanStore
  // keeps exactly one live plan per draft (setPlan overwrites), so a plan that
  // has been superseded is not a thing the model can act on any more.
  let newestPlanId: string | null = null;
  for (const m of messages) {
    if (m.kind === 'plan') newestPlanId = m.id;
  }
  for (const m of messages) {
    if (m.kind === 'text') {
      out.push({ role: m.role, content: m.text });
    } else if (m.kind === 'image') {
      // Number uploads so transform_upload's `target` ("last" or "2") can point
      // at a specific one. Spell out that it's a real photo we can convert — the
      // model otherwise treats every attachment as text-only inspiration.
      uploadN++;
      out.push({
        role: 'user',
        content: `[Attached photo ${uploadN}: ${m.description}. This is a real image — it can be converted into a tattoo with transform_upload, not just used as inspiration.]`,
      });
    } else if (m.kind === 'proposal') {
      out.push({ role: 'assistant', content: m.text });
      if (m.status === 'cancelled') {
        out.push({ role: 'system', content: '[The user declined to generate that spec.]' });
      } else if (m.status === 'superseded') {
        // A newer proposal replaced this card (one live spec card per thread —
        // see AssistantConversation's applyTurn). Stub it like an old plan.
        out.push({
          role: 'system',
          content: '[That spec was set aside for a newer one in this conversation.]',
        });
      } else if (m.status === 'pending') {
        // The live card, spelled out field by field FROM THE MESSAGE — the
        // spec the user may have edited by hand, not the model's original
        // tool call (which isn't replayed at all). This is what makes a hand
        // edit stick across turns instead of being silently reverted.
        //
        // Hand-edited fields are ALSO named explicitly: "authoritative" alone
        // wasn't enough — the model's next proposal still reset them. The
        // client merge (mergeSpecWithUserEdits) is what actually enforces
        // this; the callout just gives the model the chance to comply on its
        // own so the merge is a backstop, not a running disagreement.
        const edited = m.editedFields?.length
          ? `\nUser-edited fields on this card, set BY HAND on the card's editor: ${m.editedFields.join(', ')}. In any new generate_flash call, repeat these exact values verbatim — change one only if the user's message explicitly asks for that change.`
          : '';
        out.push({
          role: 'system',
          content: `[Generation spec currently proposed to the user, awaiting their decision — CURRENT values, including any edits they made by hand on the card. Treat these as authoritative over anything earlier in the conversation:\n${serializeSpecForModel(m.spec)}${edited}]`,
        });
      }
    } else if (m.kind === 'refine') {
      out.push({ role: 'assistant', content: m.text });
      if (m.status === 'cancelled') {
        out.push({ role: 'system', content: '[The user declined that refinement.]' });
      }
    } else if (m.kind === 'plan') {
      out.push({ role: 'assistant', content: m.text });
      if (m.id !== newestPlanId || m.status === 'superseded') {
        out.push({
          role: 'system',
          // Worded to be true whether or not the newer plan has been committed
          // yet: either way this one is no longer the plan under discussion.
          content: `[An earlier plan ("${m.planTitle || 'sleeve plan'}", ${m.plan.pieces.length} pieces), superseded in this conversation by the newer plan below.]`,
        });
      } else {
        // The committed plan's body comes from the STORE, not this frozen
        // snapshot — see WireTranscriptOpts.livePlan for why that distinction
        // is the difference between a digest that is true and one that is
        // merely fresher than prose. Guarded on draftId: a user who switched
        // drafts mid-thread would otherwise be handed another arm's plan.
        const live =
          m.status === 'generated' &&
          opts.livePlan &&
          opts.livePlan.draftId === m.plan.draftId
            ? opts.livePlan
            : m.plan;
        out.push({
          role: 'system',
          content: `[${planNoteHeader(m.status)}\n${serializePlanForModel(live)}]`,
        });
      }
    } else if (m.kind === 'variants') {
      const n = m.variants.length;
      const labels = n > 1 ? `1-${n}` : '1';
      const note = m.isRefine
        ? '[The refinement produced a new image, now shown.]'
        : `[${n} image(s) are shown for "${m.specSummary}", labelled ${labels}. The user may ask to refine one by number.]`;
      out.push({ role: 'system', content: note });
    }
  }
  if (opts.systemNote) out.push({ role: 'system', content: opts.systemNote });
  return out;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  return `data:${blob.type || 'image/png'};base64,${btoa(bin)}`;
}

/**
 * Describe a reference image the user attached, via /api/describe (gpt-4o-mini).
 * Returns a terse sentence the chat model reads as context; never throws — a
 * failure just yields a generic placeholder so the attach still works.
 */
export async function describeReferenceImage(blob: Blob): Promise<string> {
  try {
    const dataUrl = await blobToDataUrl(blob);
    const res = await fetch('/api/describe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: [dataUrl] }),
    });
    if (!res.ok) return 'a tattoo reference image';
    const j = (await res.json()) as { descriptions?: string[] };
    return (j.descriptions?.[0] ?? '').trim() || 'a tattoo reference image';
  } catch {
    return 'a tattoo reference image';
  }
}

/**
 * POST the transcript to the assistant brain and return its structured turn.
 * `mode` selects the system prompt + tool set server-side (see
 * server/assistant.ts) — defaults to 'piece' so every existing call site
 * (and the single-piece e2e suite, which asserts this path is byte-identical)
 * is unaffected by sleeve mode's existence.
 */
export async function sendAssistantTurn(
  messages: AssistantMessage[],
  mode: AssistantChatMode = 'piece',
  opts: WireTranscriptOpts = {},
): Promise<AssistantTurn> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: buildWireTranscript(messages, opts), mode }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg = `assistant ${res.status}`;
    try {
      const j = JSON.parse(text) as { error?: string };
      if (j.error) msg = j.error;
    } catch {
      if (text) msg = text.slice(0, 200);
    }
    throw new Error(msg);
  }
  return (await res.json()) as AssistantTurn;
}

// --- executing actions ------------------------------------------------------

/**
 * Generate from a confirmed spec. Mirrors the Flash screen's text->image path:
 * build the full prompt, call the provider, upload each blob, and add a library
 * tile so the piece lands in the library exactly like a direct generation.
 * Returns the variants for the thread to display.
 */
export async function generateFromSpec(spec: FlashSpec): Promise<AssistantVariant[]> {
  const s = coerceSpec(spec);
  const preset = sizePresetByKey(s.sizeKey);
  const constraints: FlashConstraints = {
    widthCm: preset.widthCm,
    heightCm: preset.heightCm,
    orientation: preset.orientation,
    fill: s.fill,
    background: 'transparent',
    composition: s.composition,
    tone: s.tone,
    lineWeight: s.lineWeight,
    subject: s.subject,
  };
  const fullPrompt = buildPrompt({
    text: s.userPrompt,
    style: s.style,
    motifs: s.motifs,
    constraints,
  });

  const provider = getProvider();
  const addTile = useLibraryStore.getState().addTile;
  const displayName = useSettingsStore.getState().displayName;
  const variants: AssistantVariant[] = [];

  // gpt-image-1 is capped server-side to OPENAI_MAX_VARIANTS (default 1) per
  // request to dodge per-minute 429s, so a single call with variants:N quietly
  // returns ONE image. The assistant commits to an explicit count (its spec card
  // and the model's reply both say "N variants"), so request them one at a time
  // and aggregate. Sequential keeps us under the rate limit; a mid-loop failure
  // is tolerated as long as at least one image came back.
  const want = Math.max(1, Math.min(6, Math.round(s.variants)));
  let lastErr: unknown = null;
  for (let n = 0; n < want; n++) {
    let out;
    try {
      out = await provider.generateFlash({
        // Vary each variant along a different axis — same reason as the form
        // loop: identical prompts with no seed return near-copies.
        prompt:
          want === 1
            ? fullPrompt
            : buildPrompt({
                text: s.userPrompt,
                style: s.style,
                motifs: s.motifs,
                constraints,
                variant: { index: n, total: want },
              }),
        style: s.style,
        motifs: s.motifs,
        constraints,
        references: [],
        variants: 1,
        mode: 'text',
      });
    } catch (err) {
      lastErr = err;
      continue;
    }
    for (const r of out) {
      const swatch = PALETTE[variants.length % PALETTE.length];
      await putFlashBlob(r.id, r.imageBlob);
      addTile({
        id: r.id,
        imageBlobId: r.id,
        widthCm: r.widthCm,
        heightCm: r.heightCm,
        swatch,
        prompt: s.userPrompt || s.style.toLowerCase(),
        fullPrompt,
        style: s.style,
        motifs: s.motifs,
        orientation: constraints.orientation,
        fill: constraints.fill,
        composition: s.composition,
        tone: s.tone,
        subject: s.subject,
        mode: 'text',
        provider: r.provider,
        authorName: displayName.trim() || undefined,
        favorited: false,
        createdAt: r.createdAt,
      });
      variants.push({
        tileId: r.id,
        imageBlobId: r.id,
        widthCm: r.widthCm,
        heightCm: r.heightCm,
        swatch,
      });
    }
  }
  if (variants.length === 0) {
    throw lastErr instanceof Error ? lastErr : new Error('no image returned');
  }
  return variants;
}

/**
 * Resolve the model's `target` ("last" or a 1-based number) to one of the
 * PHOTOS the user attached (kind:'image'). Used by transform_upload. Returns
 * null when no photo has been attached.
 */
export function resolveUploadTarget(
  messages: AssistantMessage[],
  target?: string,
): { imageBlobId: string; label: string } | null {
  const uploads = messages.filter(
    (m): m is Extract<AssistantMessage, { kind: 'image' }> => m.kind === 'image',
  );
  if (uploads.length === 0) return null;
  const n = Number(String(target ?? '').trim());
  let idx = uploads.length - 1; // default: most recent
  if (Number.isInteger(n) && n >= 1 && n <= uploads.length) idx = n - 1;
  return { imageBlobId: uploads[idx].imageBlobId, label: `${idx + 1}` };
}

/**
 * Convert an attached PHOTO into tattoo linework via the image-conditioned edits
 * endpoint — the same photo→linework path the Flash screen uses, but driven from
 * the conversation. The upload itself is the source (it's already normalized to
 * REFERENCE_MAX_EDGE on attach, so it stays well under the request body cap).
 * Auto-saved to the library like a generation, since a converted photo is a
 * keeper. Returns the single result variant.
 */
export async function transformUpload(args: {
  sourceBlobId: string;
  instruction: string;
  style: string;
  sizeKey: string;
  subject?: FlashSubject;
  fill?: FlashFill;
}): Promise<AssistantVariant> {
  const source = await loadImageBlob(args.sourceBlobId);
  if (!source) throw new Error('the attached photo could not be loaded — try re-attaching it.');
  // Re-encode through a canvas to a real image/png. Blobs reloaded from storage
  // come back typed application/octet-stream, which the OpenAI edits endpoint
  // rejects ("unsupported mimetype"); flattenOnWhite (shared with refine) fixes
  // the container type and composites any transparency onto white.
  const normalizedSource = await flattenOnWhite(source);
  const preset = sizePresetByKey(args.sizeKey);
  const constraints: FlashConstraints = {
    widthCm: preset.widthCm,
    heightCm: preset.heightCm,
    orientation: preset.orientation,
    fill: args.fill ?? 'outline',
    background: 'transparent',
    composition: 'centered',
    tone: 'neutral',
    subject: args.subject ?? 'auto',
  };
  const prompt = buildLineworkPrompt({ text: args.instruction, style: args.style, constraints });

  const out = await getProvider().generateFlash({
    prompt,
    style: args.style,
    motifs: [],
    constraints,
    references: [normalizedSource], // the photo IS the edit source (photo mode keeps references[0])
    variants: 1, // edits endpoint returns one image per call
    mode: 'photo',
    strength: 0.85,
  });
  if (out.length === 0) throw new Error('no image returned');

  const r = out[0];
  await putFlashBlob(r.id, r.imageBlob);
  const swatch = PALETTE[Math.floor(r.createdAt) % PALETTE.length];
  useLibraryStore.getState().addTile({
    id: r.id,
    imageBlobId: r.id,
    widthCm: r.widthCm,
    heightCm: r.heightCm,
    swatch,
    prompt: args.instruction || 'converted photo',
    fullPrompt: prompt,
    style: args.style,
    motifs: [],
    orientation: constraints.orientation,
    fill: constraints.fill,
    composition: constraints.composition,
    tone: constraints.tone,
    subject: constraints.subject,
    mode: 'photo',
    provider: r.provider,
    authorName: useSettingsStore.getState().displayName.trim() || undefined,
    favorited: false,
    createdAt: r.createdAt,
  });
  return {
    tileId: r.id,
    imageBlobId: r.id,
    widthCm: r.widthCm,
    heightCm: r.heightCm,
    swatch,
  };
}

export type RefineTarget = {
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  style?: string;
  label: string;
};

/**
 * Resolve the model's `target` ("last" or a 1-based number) to a concrete image
 * in the thread. Numbers index into the most recent grid; anything else falls
 * back to the most recent single image.
 */
export function resolveRefineTarget(
  messages: AssistantMessage[],
  target: string,
): RefineTarget | null {
  let lastGrid: Extract<AssistantMessage, { kind: 'variants' }> | null = null;
  for (const m of messages) {
    if (m.kind === 'variants') lastGrid = m;
  }
  if (!lastGrid || lastGrid.variants.length === 0) return null;

  const n = Number(String(target).trim());
  let v = lastGrid.variants[lastGrid.variants.length - 1];
  let label = `${lastGrid.variants.length}`;
  if (Number.isInteger(n) && n >= 1 && n <= lastGrid.variants.length) {
    v = lastGrid.variants[n - 1];
    label = `${n}`;
  }
  return {
    imageBlobId: v.imageBlobId,
    widthCm: v.widthCm,
    heightCm: v.heightCm,
    style: lastGrid.style,
    label,
  };
}

/**
 * Run one refinement against a target image. Reuses generateRefinement (the same
 * gpt-image-1 edits path the refine threads use), which uploads the blob itself.
 * Not auto-saved to the library — the user saves from the thread if they like it.
 */
export async function refineImage(args: {
  target: RefineTarget;
  instruction: string;
}): Promise<AssistantVariant> {
  const res = await generateRefinement({
    sourceBlobId: args.target.imageBlobId,
    instruction: args.instruction,
    style: args.target.style,
    widthCm: args.target.widthCm,
    heightCm: args.target.heightCm,
  });
  return {
    tileId: res.id,
    imageBlobId: res.imageBlobId,
    widthCm: res.widthCm,
    heightCm: res.heightCm,
    swatch: PALETTE[Math.floor(res.createdAt) % PALETTE.length],
  };
}
