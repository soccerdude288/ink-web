import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { namespacedLocalStorage } from '../lib/storage/namespacedStorage';
import type { FlashSpec } from '../lib/ai/flashOptions';
import type { SleevePlan } from '../lib/sleeve/types';

/**
 * Conversational "design assistant" threads — the unified chat surface for both
 * figuring out WHAT to generate (intake) and refining what's been generated.
 *
 * Unlike refineStore (one image-only thread per seed tile), a thread here holds
 * a full message history: the assistant's questions/proposals, the user's
 * replies + attached references, the editable generation spec, and the grids of
 * generated/refined images. The text model drives it (server/assistant.ts); the
 * client executes the actual image work via the existing /api/generate pipeline.
 *
 * Persisted per-account AND mirrored into the synced server doc (see stateSync)
 * so a conversation started on a phone shows up on a laptop. Image BYTES live on
 * the server under flashStore (the /api/blob store the library uses); here we
 * keep only metadata + blob ids. A thread may be seedless (pure intake) or
 * seeded from an existing library tile (resume/refine that piece).
 */

/** 'superseded' is sleeve-only: a plan card that WAS blocked out on the arm
 *  and has since been replaced by a newer plan (setPlan overwrites — there is
 *  exactly one live plan per draft). Without it the old card kept rendering
 *  "✓ blocked out on your arm" forever, which stopped being true the moment
 *  the next plan committed. Threads persisted before this value existed
 *  hydrate as 'generated' and will keep claiming the arm; harmless, since they
 *  only mis-render history, but worth knowing. */
export type ProposalStatus = 'pending' | 'generated' | 'cancelled' | 'superseded';

/** One generated/refined image referenced inside a thread. */
export type AssistantVariant = {
  /** Library tile id when saved to the library; otherwise the blob id. */
  tileId: string;
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  swatch: string;
};

type MessageBase = { id: string; threadId: string; createdAt: number };

export type AssistantMessage = MessageBase &
  (
    | { role: 'user'; kind: 'text'; text: string }
    | { role: 'user'; kind: 'image'; imageBlobId: string; description: string }
    | { role: 'assistant'; kind: 'text'; text: string }
    | {
        role: 'assistant';
        kind: 'proposal';
        text: string;
        spec: FlashSpec;
        /** Fields of `spec` the user hand-edited on the card (the SpecEditor
         *  sheet writes through onEditSpec, which diffs and records here).
         *  These are USER-CHOSEN values: the wire transcript flags them to the
         *  model as not-yours-to-change, and — because a prompt is a request,
         *  not a constraint — a newer model proposal gets them overlaid back
         *  on top (assistantClient's mergeSpecWithUserEdits). Absent on
         *  threads persisted before this field existed: nothing to protect. */
        editedFields?: (keyof FlashSpec)[];
        /** Human-readable receipts ("variants 2") for hand edits the merge
         *  preserved against a model proposal that tried to change them.
         *  Rendered as the card's "kept your edits" note, so the silent
         *  override the user DIDN'T get is replaced by one they can read. */
        keptEdits?: string[];
        status: ProposalStatus;
      }
    | {
        role: 'assistant';
        kind: 'refine';
        text: string;
        instruction: string;
        targetBlobId: string;
        targetLabel: string;
        style?: string;
        widthCm: number;
        heightCm: number;
        status: ProposalStatus;
      }
    | {
        role: 'assistant';
        kind: 'transform';
        text: string;
        /** Optional extra guidance the model passed for the conversion. */
        instruction: string;
        /** The attached photo being converted, and its 1-based label. */
        sourceBlobId: string;
        sourceLabel: string;
        /** Editable target style/size for the photo→linework conversion. */
        style: string;
        sizeKey: string;
        /** What the photo depicts (drives likeness preservation). */
        subject?: string;
        status: ProposalStatus;
      }
    | {
        role: 'assistant';
        kind: 'variants';
        variants: AssistantVariant[];
        specSummary: string;
        style?: string;
        isRefine?: boolean;
      }
    | {
        role: 'assistant';
        kind: 'plan';
        text: string;
        /** Display-only narrative from propose_sleeve_plan's raw args — NOT
         *  part of SleevePlan (that type only keeps `theme`, the ORIGINAL
         *  user brief, for a future re-plan call — see its doc). Kept here so
         *  the card can show what the model actually proposed without
         *  reaching into sleeve/types.ts to add fields this file doesn't own. */
        planTitle: string;
        concept: string;
        flowNotes: string;
        /** Already run through coerceSleevePlan — untrusted model output
         *  never reaches the card or the store unsnapped. */
        plan: SleevePlan;
        /** Set when this message is a REVISION of an earlier plan message
         *  (revise_sleeve_plan → lib/sleeve/revise.ts) rather than a fresh
         *  proposal: the id of the plan message it edits. Drives the card's
         *  "what changed" strip — a revision that looks identical to a fresh
         *  proposal invites the user to re-read ten unchanged rows looking for
         *  the one that moved. */
        revisionOf?: string;
        /** applyPlanEdits' `applied` list, verbatim — one line per edit. */
        editSummary?: string[];
        /** True when the novelty gate (lib/sleeve/novelty.ts) rejected this
         *  plan as a near-copy of the live one AND the single retry came back
         *  near-identical too. The card says so rather than pretending. */
        nearDuplicate?: boolean;
        status: ProposalStatus;
      }
  );

export type AssistantThread = {
  id: string;
  title: string;
  /** Library tile this thread refines, if seeded from one. null = pure intake. */
  seedTileId: string | null;
  /** Absent = the original single-piece conversation (server/assistant.ts's
   *  'piece' mode). 'sleeve' threads run the whole-arm planning system prompt
   *  instead — see AssistantConversation's doTurn. Optional so every thread
   *  persisted before this field existed hydrates as 'piece', unchanged. */
  mode?: 'sleeve';
  createdAt: number;
  updatedAt: number;
};

/** Optional tile a thread can be seeded from (refine-an-existing-piece entry). */
export type AssistantSeed = {
  tileId: string;
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  swatch: string;
  prompt?: string;
  style?: string;
};

const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 10)}`;

function clip(s: string, n: number): string {
  const t = s.trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

const INTAKE_GREETING =
  "Hi! What kind of tattoo are you thinking about? Describe it however you like — a subject, a vibe, a placement — or if you're not sure yet, tell me roughly what draws you and we'll figure it out together. You can also attach a reference image.";

const SLEEVE_GREETING =
  "Let's plan a whole sleeve. Full sleeve or half (elbow down)? And is this bare skin, or does it need to work around ink you already have?";

function seededGreeting(seed: AssistantSeed): string {
  const what = seed.prompt ? `"${clip(seed.prompt, 40)}"` : 'this piece';
  return `Here's ${what}. What would you like to change or explore? I can tweak the linework, the composition, add or drop elements — just tell me.`;
}

type AssistantState = {
  threads: AssistantThread[];
  messages: AssistantMessage[];
  /**
   * Start a thread. Seedless threads are always new (a fresh intake); seeded
   * threads resume the existing one for that tile. `mode: 'sleeve'` starts a
   * whole-arm planning thread instead (never seeded — see AssistantThread.mode);
   * resuming ONE ongoing sleeve thread (like intake's activeIntakeThreadId) is
   * assistantUiStore's job, not this store's. Returns the thread id.
   */
  createThread: (seed?: AssistantSeed, mode?: 'sleeve') => string;
  addMessage: (msg: AssistantMessage) => void;
  /** Patch a message in place (e.g. flip a proposal's status, edit its spec).
   *  Loosely typed because Partial<discriminated-union> only exposes the keys
   *  common to every variant; callers pass variant-specific fields. */
  updateMessage: (id: string, patch: Record<string, unknown>) => void;
  removeThread: (threadId: string) => void;
  clear: () => void;
};

export const useAssistantStore = create<AssistantState>()(
  persist(
    (set, get) => ({
      threads: [],
      messages: [],
      createThread: (seed, mode) => {
        if (seed) {
          const existing = get().threads.find((t) => t.seedTileId === seed.tileId);
          if (existing) return existing.id;
        }
        const threadId = uid('ast');
        const now = Date.now();
        const thread: AssistantThread = {
          id: threadId,
          title: mode === 'sleeve' ? 'sleeve plan' : seed?.prompt ? clip(seed.prompt, 48) : 'new design',
          seedTileId: seed?.tileId ?? null,
          mode,
          createdAt: now,
          updatedAt: now,
        };
        const greeting: AssistantMessage = {
          id: uid('msg'),
          threadId,
          role: 'assistant',
          kind: 'text',
          text: mode === 'sleeve' ? SLEEVE_GREETING : seed ? seededGreeting(seed) : INTAKE_GREETING,
          createdAt: now,
        };
        const messages: AssistantMessage[] = [greeting];
        // For a seeded thread, drop the seed image in as the first result so the
        // user can immediately refine it.
        if (seed) {
          messages.push({
            id: uid('msg'),
            threadId,
            role: 'assistant',
            kind: 'variants',
            variants: [
              {
                tileId: seed.tileId,
                imageBlobId: seed.imageBlobId,
                widthCm: seed.widthCm,
                heightCm: seed.heightCm,
                swatch: seed.swatch,
              },
            ],
            specSummary: seed.prompt ?? 'your piece',
            style: seed.style,
            createdAt: now + 1,
          });
        }
        set((s) => ({
          threads: [thread, ...s.threads],
          messages: [...s.messages, ...messages],
        }));
        return threadId;
      },
      addMessage: (msg) =>
        set((s) => ({
          messages: [...s.messages, msg],
          threads: s.threads.map((t) =>
            t.id === msg.threadId ? { ...t, updatedAt: Date.now() } : t,
          ),
        })),
      updateMessage: (id, patch) =>
        set((s) => ({
          messages: s.messages.map((m) =>
            m.id === id ? ({ ...m, ...patch } as AssistantMessage) : m,
          ),
        })),
      removeThread: (threadId) =>
        set((s) => ({
          threads: s.threads.filter((t) => t.id !== threadId),
          messages: s.messages.filter((m) => m.threadId !== threadId),
        })),
      clear: () => set({ threads: [], messages: [] }),
    }),
    {
      name: 'ink.assistant',
      storage: namespacedLocalStorage(),
      skipHydration: true,
    },
  ),
);

/** Messages of one thread in chronological order. Pure helper. */
export function threadMessages(
  messages: AssistantMessage[],
  threadId: string,
): AssistantMessage[] {
  return messages
    .filter((m) => m.threadId === threadId)
    .sort((a, b) => a.createdAt - b.createdAt);
}
