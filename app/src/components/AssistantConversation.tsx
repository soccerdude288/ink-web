import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Send,
  Loader2,
  ImagePlus,
  Wand2,
  ArrowUpRight,
  BookmarkPlus,
  Check,
  AlertCircle,
  Maximize2,
  Pencil,
  RotateCcw,
} from 'lucide-react';
import {
  useAssistantStore,
  threadMessages,
  type AssistantMessage,
  type AssistantVariant,
  type ProposalStatus,
} from '../stores/assistantStore';
import { useDesignStore } from '../stores/designStore';
import { useArmStore } from '../stores/armStore';
import { useDraftsStore } from '../stores/draftsStore';
import { useSleevePlanStore } from '../stores/sleevePlanStore';
import { nextFreeSpot } from '../lib/autoPlace';
import { useLibraryStore } from '../stores/libraryStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useImageFromBlobId } from '../hooks/useImageFromBlobId';
import { BrokenImage } from './BrokenImage';
import { BottomSheet } from './BottomSheet';
import { humanize } from '../lib/errorMap';
import { useIsMobile, useIsCoarsePointer } from '../hooks/useViewport';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { ImageLightbox, PAPER_BG } from './ImageLightbox';
import { PlanCard } from './SleevePlanCard';
import {
  sendAssistantTurn,
  generateFromSpec,
  refineImage,
  resolveRefineTarget,
  resolveUploadTarget,
  transformUpload,
  describeReferenceImage,
  diffSpecFields,
  mergeSpecWithUserEdits,
  type AssistantTurn,
} from '../lib/ai/assistantClient';
import {
  STYLES,
  SUBJECTS,
  SIZE_PRESETS,
  COMPOSITIONS,
  TONES,
  FILLS,
  coerceSpec,
  sizePresetByKey,
  type FlashSpec,
} from '../lib/ai/flashOptions';
import type { FlashFill, FlashSubject } from '../lib/ai/types';
import { coerceSleevePlan, type ArtDirection, type SleevePlan } from '../lib/sleeve/types';
import { applyPlanEdits, type PlanEdit } from '../lib/sleeve/revise';
import {
  describeOverlap,
  planNovelty,
  NOVELTY_REJECT_THRESHOLD,
} from '../lib/sleeve/novelty';
// onCommitPlan is the only call site for both. clearBlockout had been exported
// and e2e-tested since the blockout module landed but never called from
// production — which is exactly why a second plan used to be packed around the
// first one's orphaned blocks.
import { applyBlockout, clearBlockout } from '../lib/sleeve/blockout';
import { normalizeImage, REFERENCE_MAX_EDGE } from '../lib/normalizeImage';
import { putFlashBlob } from '../lib/storage/flashStore';
import { layerNameForTile } from '../lib/layerName';
import { navigate } from '../lib/router';
import { toast } from '../stores/toastStore';
import { useAssistantUiStore } from '../stores/assistantUiStore';
import { frameStudioAt, meanAngleDeg } from '../lib/studioFraming';
import { useStudioViewStore } from '../stores/studioViewStore';

const lid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 10)}`;

/** Coarse human age for the resume divider — "just now" precision is noise. */
function relativeAge(t: number): string {
  const mins = Math.round((Date.now() - t) / 60_000);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours === 1 ? 'an hour ago' : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/**
 * The conversational design assistant — message list + composer + the
 * confirmation cards (spec / refine / transform) and generated-variant grids.
 * The text model (server) drives the chat: it asks questions, proposes an
 * editable generation spec, and (after images exist) proposes refinements.
 * Nothing generates without the user confirming a card, and every generation
 * reuses the existing image pipeline.
 *
 * This component is host-agnostic: AssistantModal wraps it in a full-screen
 * overlay (tile-seeded threads from the pieces grid), and the Flash chat lane
 * embeds it inline (`embedded`). The host owns the outer chrome — header,
 * close affordance, and the h-[100dvh] + safe-area-inset viewport handling
 * (see AssistantModal) — so the conversation itself just fills a flex column.
 *
 * A thread with `mode: 'sleeve'` (assistantStore.AssistantThread) runs the
 * SAME loop against a different server system prompt (see doTurn) and gets two
 * extra turn kinds — `sleeve_plan` (a whole new plan) and `plan_revision` (a
 * diff against the plan already on the arm) — both rendered as PlanCard
 * instead of a spec/refine/transform card. Confirming a plan is even
 * lower-stakes than the others: it never calls an image model at all, just
 * saves the plan (sleevePlanStore) and blocks it out as placeholder colour on
 * the arm (lib/sleeve/blockout.ts).
 *
 * The sleeve loop also carries STATE the piece loop doesn't: the live plan is
 * replayed into every transcript from the store (see doTurn/livePlan), and a
 * "fresh" proposal that merely re-skins the live one is rejected in code and
 * retried once (lib/sleeve/novelty.ts). Both exist because the model could not
 * previously see its own plan — see buildWireTranscript's plan branch.
 *
 * data-testid="assistant-modal" lives HERE (not on the overlay) so e2e specs
 * address the conversation identically in both hosts.
 */
export function AssistantConversation({
  threadId,
  embedded,
  onPlaced,
  onPlanCommitted,
  onStartFresh,
}: {
  threadId: string;
  /** True when hosted inline (chat lane) rather than in the modal overlay.
   *  Exposed as data-embedded for host-specific styling/tests. */
  embedded?: boolean;
  /** Studio-host awareness: when provided, a
   *  variant's place CTA reports its landing angle (null on the back
   *  surface) instead of toasting a "view in studio" navigation — the host
   *  is already looking at the live arm and handles frame/close itself.
   *  Absent = today's behavior, byte-identical. */
  onPlaced?: (angleDeg: number | null) => void;
  /** Studio-host awareness (stage 4): when provided, committing/applying a
   *  sleeve plan reports the blockout's mean angle (null when nothing
   *  placed) and whether it was a fresh plan or a revision INSTEAD of the
   *  default close-the-modal-and-navigate('studio') epilogue — the host is
   *  already Studio, so it frames the live camera and choreographs its own
   *  sheet. Absent = today's behavior, byte-identical. */
  onPlanCommitted?: (meanAngle: number | null, kind: 'fresh' | 'revision') => void;
  /** When provided, the resume divider (shown on reopening a thread that
   *  already has real content) offers a working "start fresh" button — hosts
   *  wire it to the same confirm-and-repoint flow the header "new" chip uses
   *  (SleeveChatControls.confirmAndStartNewThread). Absent = the divider is
   *  informational only. */
  onStartFresh?: () => void;
}) {
  const thread = useAssistantStore((s) => s.threads.find((t) => t.id === threadId));
  const allMessages = useAssistantStore((s) => s.messages);
  const addMessage = useAssistantStore((s) => s.addMessage);
  const updateMessage = useAssistantStore((s) => s.updateMessage);

  const messages = useMemo(
    () => threadMessages(allMessages, threadId),
    [allMessages, threadId],
  );

  const [input, setInput] = useState('');
  // Busy is STORE state keyed by thread (assistantUiStore.busyByThread), not a
  // useState: the conversation stays mounted through lane flips and sheet
  // closes now, but a route bounce still unmounts it — a local flag would
  // reset to false with a paid turn still in flight and re-arm every confirm
  // button. The store flag survives anything short of a reload.
  const busy = useAssistantUiStore((s) => !!s.busyByThread[threadId]);
  const setBusy = (v: boolean) =>
    useAssistantUiStore.getState().setThreadBusy(threadId, v);
  const [error, setError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const isMobile = useIsMobile();
  const coarsePointer = useIsCoarsePointer();
  // iOS keyboard tracking: the keyboard overlays the layout viewport without
  // resizing it, so the bottom-anchored composer bar would sit underneath it.
  // Translate the bar up by the covered height (0 with the keyboard closed).
  const keyboardInset = useKeyboardInset();

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, busy]);

  // Resume seam (the question users ask: "am I still in this context or should I
  // start over?"). Snapshotted ONCE per (mount, thread): if the thread
  // already holds real content and its last activity is old enough that the
  // user plausibly walked away (>10 min), mark the boundary message — the
  // list renders a labeled divider after it, answering "yes, you're still
  // here, and here is where you left off". Fresh threads and quick
  // sheet-close/reopen bounces stay divider-free.
  const [resumeMark, setResumeMark] = useState<{
    threadId: string;
    afterId: string;
    at: number;
  } | null>(null);
  useEffect(() => {
    const prior = threadMessages(useAssistantStore.getState().messages, threadId);
    if (prior.length < 2) {
      setResumeMark(null);
      return;
    }
    const last = prior[prior.length - 1];
    setResumeMark(
      Date.now() - last.createdAt > 10 * 60 * 1000
        ? { threadId, afterId: last.id, at: last.createdAt }
        : null,
    );
    // Re-evaluated only when the visible thread changes, not per message.
  }, [threadId]);

  useEffect(() => {
    // Don't autofocus on mobile: it pops the keyboard the instant the assistant
    // opens and (because iOS zooms into any focused control with a <16px font)
    // leaves the view zoomed-in with the header scrolled off-screen. Desktop
    // keeps the convenience.
    if (!isMobile) composerRef.current?.focus();
  }, [threadId, isMobile]);

  // Auto-grow the composer with its content. height:auto first so it can
  // shrink back (e.g. after send clears the input); the max-h-32 class caps
  // growth at ~5 lines, past which the textarea scrolls internally.
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [input]);

  if (!thread) return null;

  const isSleeve = thread.mode === 'sleeve';

  /** The plan actually on the user's arm right now, straight from the store —
   *  never the frozen snapshot on a chat message, which the review panel's
   *  drops/resizes/re-zones don't touch. This is what makes the replayed
   *  transcript true and what "make the shoulder piece bigger" edits. */
  const livePlan = (): SleevePlan | undefined => {
    if (!isSleeve) return undefined;
    const draftId = useDraftsStore.getState().activeDraftId;
    return draftId ? useSleevePlanStore.getState().plans[draftId] : undefined;
  };

  // One model turn against the current (fresh) thread transcript, applying the
  // structured result. Reads the store directly so a just-added message counts.
  //
  // `ctx.systemNote` rides along on the wire only (never persisted into the
  // thread) and `ctx.retried` marks a turn that IS the novelty gate's one
  // bounded retry, so a second rejection can't recurse.
  const doTurn = async (ctx: { systemNote?: string; retried?: boolean } = {}) => {
    const current = threadMessages(useAssistantStore.getState().messages, threadId);
    const turn = await sendAssistantTurn(current, isSleeve ? 'sleeve' : 'piece', {
      livePlan: livePlan(),
      systemNote: ctx.systemNote,
    });
    await applyTurn(turn, ctx.retried === true);
  };

  /** Everything the user has typed in this thread, as the plan's `theme`. The
   *  field is documented as "the user's original theme description… kept
   *  verbatim so a re-plan call can be given the same brief" but was never
   *  populated — coerceSleevePlan reads raw.theme and propose_sleeve_plan has
   *  no such property, so it was permanently ''. The digest carries it, so the
   *  brief survives into every later turn. */
  const themeFromThread = (): string => {
    const said = threadMessages(useAssistantStore.getState().messages, threadId)
      .filter((m): m is Extract<AssistantMessage, { kind: 'text'; role: 'user' }> =>
        m.kind === 'text' && m.role === 'user',
      )
      .map((m) => m.text.trim())
      .filter(Boolean)
      .join(' · ');
    return said.length > 400 ? `${said.slice(0, 399)}…` : said;
  };

  const applyTurn = async (turn: AssistantTurn, retried = false) => {
    const base = { threadId, createdAt: Date.now() };
    if (turn.kind === 'message') {
      addMessage({ ...base, id: lid('msg'), role: 'assistant', kind: 'text', text: turn.text });
      return;
    }
    if (turn.kind === 'generate') {
      const msgsNow = threadMessages(useAssistantStore.getState().messages, threadId);

      // USER EDITS OUTRANK THE MODEL. The previous card's hand-edited fields
      // (recorded by onEditSpec) are overlaid back onto this fresh proposal —
      // the wire transcript already tells the model to keep them verbatim, but
      // a prompt is a request, and the model demonstrably reset a hand-set
      // variant count anyway. A field is released back to the model only when
      // the user's latest message actually talks about it (vocabulary match —
      // see mergeSpecWithUserEdits). Kept values surface on the card as a
      // "kept your edits" note, and stay authoritative on the new card so the
      // protection survives proposal→proposal chains.
      let priorCard: Extract<AssistantMessage, { kind: 'proposal' }> | null = null;
      for (const m of msgsNow) {
        if (m.kind === 'proposal') priorCard = m; // newest card, any status
      }
      const latestUserText =
        [...msgsNow]
          .reverse()
          .find(
            (m): m is Extract<AssistantMessage, { kind: 'text'; role: 'user' }> =>
              m.kind === 'text' && m.role === 'user',
          )?.text ?? '';
      let spec = coerceSpec(turn.args as Partial<FlashSpec>);
      let editedFields: (keyof FlashSpec)[] | undefined;
      let keptEdits: string[] | undefined;
      if (priorCard?.editedFields?.length) {
        const merged = mergeSpecWithUserEdits({
          proposed: spec,
          prior: priorCard.spec,
          editedFields: priorCard.editedFields,
          latestUserText,
        });
        spec = merged.spec;
        editedFields = merged.editedFields.length ? merged.editedFields : undefined;
        keptEdits = merged.kept.length ? merged.kept : undefined;
      }

      // ONE live spec card per thread (mirrors onCommitPlan's supersede loop
      // for plan cards): a new proposal retires every earlier pending card, so
      // there's never a stack of competing "generate N" buttons. The retired
      // card keeps its spec (including hand edits) and compacts to a receipt
      // the user can re-arm — see SpecCard / onRearmSpec.
      for (const m of msgsNow) {
        if (m.kind === 'proposal' && m.status === 'pending') {
          updateMessage(m.id, { status: 'superseded' });
        }
      }
      addMessage({
        ...base,
        id: lid('msg'),
        role: 'assistant',
        kind: 'proposal',
        text: turn.text,
        spec,
        editedFields,
        keptEdits,
        status: 'pending',
      });
      return;
    }
    if (turn.kind === 'transform') {
      const msgs = threadMessages(useAssistantStore.getState().messages, threadId);
      const upload = resolveUploadTarget(msgs, turn.args.target);
      if (!upload) {
        addMessage({
          ...base,
          id: lid('msg'),
          role: 'assistant',
          kind: 'text',
          text: "I don't see a photo attached yet — tap the image button below to add one and I'll convert it into a tattoo.",
        });
        return;
      }
      // Reuse the spec coercer just to snap the style/size/subject enums.
      const spec = coerceSpec({
        style: turn.args.style,
        sizeKey: turn.args.sizeKey,
        subject: turn.args.subject as FlashSubject | undefined,
        fill: turn.args.fill as FlashFill | undefined,
      });
      addMessage({
        ...base,
        id: lid('msg'),
        role: 'assistant',
        kind: 'transform',
        text: turn.text,
        instruction: turn.args.instruction ?? '',
        sourceBlobId: upload.imageBlobId,
        sourceLabel: upload.label,
        style: spec.style,
        sizeKey: spec.sizeKey,
        subject: spec.subject,
        status: 'pending',
      });
      return;
    }
    if (turn.kind === 'sleeve_plan') {
      // A plan attaches to the ACTIVE draft (sleevePlanStore keys plans by
      // draftId — same model a design's layers already use). deleteDraft
      // refuses to drop the last draft, so in practice this is always set
      // once an account has bootstrapped; the guard is only for the
      // theoretical gap before that.
      const draftId = useDraftsStore.getState().activeDraftId;
      if (!draftId) {
        addMessage({
          ...base,
          id: lid('msg'),
          role: 'assistant',
          kind: 'text',
          text: "I need an active draft to plan this against — head to studio, create one, then come back and I'll pick up right here.",
        });
        return;
      }
      const args = turn.args as Record<string, unknown>;
      const proposed = coerceSleevePlan({ ...args, theme: themeFromThread() }, draftId);

      // FRESHNESS IS ARITHMETIC, SO IT HAPPENS HERE. The reported bug was "do
      // it again with a fresh design" returning the same plan with one word of
      // the summary changed. Replaying the plan into the transcript removes the
      // model's excuse for that; this removes its option. Measure the overlap,
      // hand back the numbers, retry ONCE. See lib/sleeve/novelty.ts for why
      // this isn't a fifth sentence in the prompt.
      const live = useSleevePlanStore.getState().plans[draftId];
      let nearDuplicate = false;
      if (live) {
        const overlap = planNovelty(live, proposed);
        if (overlap.similarity >= NOVELTY_REJECT_THRESHOLD) {
          if (!retried) {
            await doTurn({ systemNote: describeOverlap(overlap), retried: true });
            return;
          }
          // Second one's no fresher. Show it with an honest banner rather than
          // rolling a third time — at that point the model has one idea for
          // this brief and the user is better served steering than waiting.
          nearDuplicate = true;
        }
      }

      addMessage({
        ...base,
        id: lid('msg'),
        role: 'assistant',
        kind: 'plan',
        text: turn.text,
        planTitle: typeof args.title === 'string' ? args.title : '',
        concept: typeof args.concept === 'string' ? args.concept : '',
        flowNotes: typeof args.flowNotes === 'string' ? args.flowNotes : '',
        plan: proposed,
        nearDuplicate: nearDuplicate || undefined,
        status: 'pending',
      });
      return;
    }
    if (turn.kind === 'plan_revision') {
      // Same guard shape as the refine-with-no-target case below: a tool that
      // needs a target it hasn't got degrades to a plain message rather than
      // failing. This is what lets both sleeve tools be offered unconditionally
      // — the server never has to be told whether a plan exists, so /api/chat's
      // wire body needs no new field.
      const draftId = useDraftsStore.getState().activeDraftId;
      const current = draftId ? useSleevePlanStore.getState().plans[draftId] : undefined;
      if (!current) {
        addMessage({
          ...base,
          id: lid('msg'),
          role: 'assistant',
          kind: 'text',
          text: "there's no sleeve plan on your arm to edit yet — want me to put one together first?",
        });
        return;
      }
      const args = turn.args as Record<string, unknown>;
      const edits = Array.isArray(args.edits) ? (args.edits as PlanEdit[]) : [];
      const { plan, applied, rejected } = applyPlanEdits(
        current,
        edits,
        args.artDirection as Partial<ArtDirection> | undefined,
      );
      // Rejected refs are surfaced, not swallowed — "couldn't find piece 11" is
      // a better answer than four of five edits landing quietly.
      const summary = [
        ...applied,
        ...rejected.map((ref) => `couldn't find piece #${ref} — left alone`),
      ];
      const priorPlanMsg = [...threadMessages(useAssistantStore.getState().messages, threadId)]
        .reverse()
        .find((m): m is Extract<AssistantMessage, { kind: 'plan' }> => m.kind === 'plan');
      addMessage({
        ...base,
        id: lid('msg'),
        role: 'assistant',
        kind: 'plan',
        text: turn.text,
        planTitle: priorPlanMsg?.planTitle ?? '',
        concept: typeof args.note === 'string' ? args.note : '',
        flowNotes: '',
        plan,
        // Falls back to the PLAN's id, never '': a plan can reach the arm
        // without a card in this thread (seeded, synced from another device),
        // and an empty revisionOf would make the card render as a fresh
        // proposal with the "what changed" strip silently missing.
        revisionOf: priorPlanMsg?.id ?? current.id,
        editSummary: summary,
        status: 'pending',
      });
      return;
    }
    // refine
    const current = threadMessages(useAssistantStore.getState().messages, threadId);
    const target = resolveRefineTarget(current, turn.args.target ?? 'last');
    if (!target) {
      addMessage({
        ...base,
        id: lid('msg'),
        role: 'assistant',
        kind: 'text',
        text: "There's nothing to refine yet — want me to generate something first?",
      });
      return;
    }
    addMessage({
      ...base,
      id: lid('msg'),
      role: 'assistant',
      kind: 'refine',
      text: turn.text,
      instruction: turn.args.instruction ?? '',
      targetBlobId: target.imageBlobId,
      targetLabel: target.label,
      style: target.style,
      widthCm: target.widthCm,
      heightCm: target.heightCm,
      status: 'pending',
    });
  };

  const handleSend = () => {
    const text = input.trim();
    if (!text || busy) return;
    addMessage({
      id: lid('msg'),
      threadId,
      role: 'user',
      kind: 'text',
      text,
      createdAt: Date.now(),
    });
    setInput('');
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        await doTurn();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    })();
  };

  const handlePickImage = async (files: File[]) => {
    const file = files.find((f) => f.type.startsWith('image/'));
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    try {
      const norm = await normalizeImage(file, { maxEdge: REFERENCE_MAX_EDGE });
      const blobId = lid('ref');
      await putFlashBlob(blobId, norm.blob);
      const description = await describeReferenceImage(norm.blob);
      addMessage({
        id: lid('msg'),
        threadId,
        role: 'user',
        kind: 'image',
        imageBlobId: blobId,
        description,
        createdAt: Date.now(),
      });
      await doTurn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  /** Card edits land ON THE MESSAGE, immediately — never component-local. The
   *  card renders from msg.spec and buildWireTranscript serializes msg.spec,
   *  so what the user sees and what the model reads are the same object.
   *
   *  It ALSO records WHICH fields the hand touched (editedFields, a growing
   *  set): that record is what makes the edit actually stick — the wire note
   *  flags those fields as user-chosen, and applyTurn's merge overlays them
   *  onto the model's next proposal rather than letting it revert them. */
  const onEditSpec = (id: string, spec: FlashSpec) => {
    const prev = useAssistantStore.getState().messages.find((m) => m.id === id);
    if (prev?.kind === 'proposal') {
      const edited = new Set([...(prev.editedFields ?? []), ...diffSpecFields(prev.spec, spec)]);
      updateMessage(id, { spec, editedFields: [...edited] });
    } else {
      updateMessage(id, { spec });
    }
  };

  /** Bring a settled/superseded spec back as the live card. Exactly one card
   *  may be pending per thread, so re-arming supersedes the current one. */
  const onRearmSpec = (msg: Extract<AssistantMessage, { kind: 'proposal' }>) => {
    if (busy) return;
    for (const m of threadMessages(useAssistantStore.getState().messages, threadId)) {
      if (m.kind === 'proposal' && m.id !== msg.id && m.status === 'pending') {
        updateMessage(m.id, { status: 'superseded' });
      }
    }
    updateMessage(msg.id, { status: 'pending' });
  };

  const onConfirmGenerate = async (msg: Extract<AssistantMessage, { kind: 'proposal' }>, spec: FlashSpec) => {
    if (busy) return;
    updateMessage(msg.id, { spec, status: 'generated' });
    setBusy(true);
    setError(null);
    try {
      const variants = await generateFromSpec(spec);
      addMessage({
        id: lid('msg'),
        threadId,
        role: 'assistant',
        kind: 'variants',
        variants,
        specSummary: spec.userPrompt || spec.style.toLowerCase(),
        style: spec.style,
        createdAt: Date.now(),
      });
    } catch (err) {
      // Only the PAID generation failing should re-arm the card for retry.
      setError(err instanceof Error ? err.message : String(err));
      updateMessage(msg.id, { status: 'pending' });
      setBusy(false);
      return;
    }
    // Narration is cosmetic — a failed chat reply must NOT revert the card to
    // 'pending' (that re-armed the generate button below images that already
    // generated, inviting a duplicate, double-spent run).
    try {
      await doTurn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onConfirmRefine = async (msg: Extract<AssistantMessage, { kind: 'refine' }>) => {
    if (busy) return;
    updateMessage(msg.id, { status: 'generated' });
    setBusy(true);
    setError(null);
    try {
      const variant = await refineImage({
        target: {
          imageBlobId: msg.targetBlobId,
          widthCm: msg.widthCm,
          heightCm: msg.heightCm,
          style: msg.style,
          label: msg.targetLabel,
        },
        instruction: msg.instruction,
      });
      addMessage({
        id: lid('msg'),
        threadId,
        role: 'assistant',
        kind: 'variants',
        variants: [variant],
        specSummary: msg.instruction,
        style: msg.style,
        isRefine: true,
        createdAt: Date.now(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      updateMessage(msg.id, { status: 'pending' });
      setBusy(false);
      return;
    }
    // Cosmetic narration — never revert the (already paid) refine on its failure.
    try {
      await doTurn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onConfirmTransform = async (
    msg: Extract<AssistantMessage, { kind: 'transform' }>,
    style: string,
    sizeKey: string,
  ) => {
    if (busy) return;
    updateMessage(msg.id, { style, sizeKey, status: 'generated' });
    setBusy(true);
    setError(null);
    try {
      const variant = await transformUpload({
        sourceBlobId: msg.sourceBlobId,
        instruction: msg.instruction,
        style,
        sizeKey,
        subject: msg.subject as FlashSubject | undefined,
      });
      addMessage({
        id: lid('msg'),
        threadId,
        role: 'assistant',
        kind: 'variants',
        variants: [variant],
        specSummary: msg.instruction || 'converted photo',
        style,
        createdAt: Date.now(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      updateMessage(msg.id, { status: 'pending' }); // the PAID transform failed → retry
      setBusy(false);
      return;
    }
    // Cosmetic narration — never revert the (already paid) transform on its failure.
    try {
      await doTurn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Committing a plan never calls the image model — it saves the plan and
  // lays down placeholder colour on the arm, both local and free. There's no
  // "cosmetic narration" step afterward (unlike generate/refine/transform):
  // nothing was spent, so there's nothing the model needs to react to before
  // the user can go look at their arm. On failure this re-arms the card, same
  // as a failed PAID action elsewhere — here that's just honesty about the
  // fact that nothing actually got saved/placed.
  const onCommitPlan = (msg: Extract<AssistantMessage, { kind: 'plan' }>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    // Studio host: clearBlockout/applyBlockout mutate selection (addLayer
    // auto-selects) with the StudioSheet mounted and subscribed — without
    // suppression the sheet would spring to the inspector tab mid-commit,
    // stealing the list-subview receipt (fresh) or ejecting the user from
    // the conversation (revision). Pieces host: no sheet, no-op flag.
    if (onPlanCommitted) useStudioViewStore.getState().setSuppressSelectionSpring(true);
    try {
      // TEAR DOWN ORPHANS FIRST. setPlan overwrites by draftId (there is
      // exactly one live plan per draft), but the OLD plan's layers were never
      // removed — clearBlockout existed, was exported and e2e-tested, and had
      // zero production call sites. So a second plan was packed AROUND the
      // first plan's blocks, which stayed on the arm forever and acted as
      // obstacles for the new pieces. That is very likely part of why "do it
      // again" produced a visibly worse arm than the first run.
      //
      // Orphan = a piece in the outgoing plan whose id is not in the incoming
      // one. One rule, both cases: a fresh proposal mints new ids so NOTHING
      // carries over and the whole blockout comes down, while a revision
      // (lib/sleeve/revise.ts preserves ids) only loses the blocks for pieces
      // it actually dropped — so an edit doesn't churn every layer on the arm,
      // and applyBlockout reconciles the survivors in place as it already does.
      const prev = useSleevePlanStore.getState().plans[msg.plan.draftId];
      const keptIds = new Set(msg.plan.pieces.map((p) => p.id));
      const orphans = prev ? prev.pieces.filter((p) => !keptIds.has(p.id)) : [];
      const torn = orphans.filter((p) => p.layerId).length;
      if (prev && orphans.length) clearBlockout({ ...prev, pieces: orphans });

      // Every other plan card in this thread is now describing a plan that
      // isn't on the arm any more. Say so, rather than leaving two cards both
      // claiming "✓ blocked out on your arm".
      for (const m of threadMessages(useAssistantStore.getState().messages, threadId)) {
        if (m.kind === 'plan' && m.id !== msg.id && m.status !== 'cancelled') {
          updateMessage(m.id, { status: 'superseded' });
        }
      }

      // setPlan BEFORE applyBlockout: applyBlockout persists each placed
      // piece's layerId via sleevePlanStore.updatePiece(plan.draftId, ...),
      // which no-ops if the store doesn't have a plan for that draft yet.
      useSleevePlanStore.getState().setPlan(msg.plan.draftId, msg.plan);
      const result = applyBlockout(msg.plan, useArmStore.getState().arm);
      updateMessage(msg.id, { status: 'generated' });
      const total = msg.plan.pieces.length;
      const short = result.unplaced.length;
      // The payoff navigates you: commit lands in Studio with
      // the camera facing where the blockout actually went — the default
      // front pose shows the bare inner arm while plans mostly build on the
      // outer side. The toast is confirmation only, not the path there.
      const blockLayerIds = new Set(Object.values(result.outcomes).map((o) => o.layerId));
      const angle = meanAngleDeg(
        useDesignStore
          .getState()
          .layers.filter((l) => blockLayerIds.has(l.id))
          .map((l) => l.angleDeg),
      );
      if (onPlanCommitted) {
        // Studio host (stage 4): the live arm is right behind this sheet.
        // The host frames the camera (live tween — no remount) and runs its
        // own fresh-vs-revision choreography; no navigation, no modal close.
        onPlanCommitted(angle, msg.revisionOf ? 'revision' : 'fresh');
      } else {
        if (angle != null) frameStudioAt(angle);
        // Close the app-root chat modal (no-op when embedded in the Pieces
        // drawer) so Studio isn't revealed underneath an open overlay.
        useAssistantUiStore.getState().close();
        navigate('studio');
      }
      // Tearing blocks down is destructive, so it gets said out loud — a user
      // who watched five blocks vanish deserves to be told that was us.
      const replaced = torn > 0 ? ` · replaced ${torn} block${torn === 1 ? '' : 's'}` : '';
      toast.success(
        short === 0
          ? `sleeve blocked out on your arm — nothing generated yet${replaced}`
          : `blocked out ${total - short} of ${total} pieces — ${short} didn't fit as drawn${replaced}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      updateMessage(msg.id, { status: 'pending' });
    } finally {
      if (onPlanCommitted) useStudioViewStore.getState().setSuppressSelectionSpring(false);
      setBusy(false);
    }
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="assistant-modal"
      data-embedded={embedded ? 'true' : undefined}
    >
      {/* Conversation */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {/* min-h-full + justify-end bottom-anchors a short conversation just
            above the composer instead of stranding the greeting at the top of
            a tall empty panel; it still scrolls normally once messages fill. */}
        <div className="flex min-h-full flex-col justify-end gap-4">
          {messages.map((m) => (
            <Fragment key={m.id}>
              <MessageBlock
                msg={m}
                threadTitle={thread.title}
                busy={busy}
                onGenerate={onConfirmGenerate}
                onCancelGenerate={(id) => updateMessage(id, { status: 'cancelled' })}
                onEditSpec={onEditSpec}
                onRearmSpec={onRearmSpec}
                onRefine={onConfirmRefine}
                onCancelRefine={(id) => updateMessage(id, { status: 'cancelled' })}
                onTransform={onConfirmTransform}
                onCancelTransform={(id) => updateMessage(id, { status: 'cancelled' })}
                onCommitPlan={onCommitPlan}
                onCancelPlan={(id) => updateMessage(id, { status: 'cancelled' })}
                onPlaced={onPlaced}
              />
              {resumeMark?.threadId === threadId && resumeMark.afterId === m.id && (
                <div
                  data-testid="resume-divider"
                  className="flex items-center gap-2 py-1 text-[11px] text-[var(--text-3)]"
                >
                  <div className="h-px flex-1 bg-[var(--border)]" />
                  <span className="shrink-0">
                    picking up where you left off · {relativeAge(resumeMark.at)}
                  </span>
                  {onStartFresh && (
                    <button
                      type="button"
                      onClick={onStartFresh}
                      className="shrink-0 font-medium text-[var(--accent)] underline-offset-2 hover:underline"
                    >
                      start fresh
                    </button>
                  )}
                  <div className="h-px flex-1 bg-[var(--border)]" />
                </div>
              )}
            </Fragment>
          ))}

          {busy && (
            <div className="inline-flex items-center gap-2 self-start rounded-2xl rounded-bl-sm bg-[var(--bg-2)] px-3 py-2 text-[12px] text-[var(--text-2)]">
              <Loader2 size={14} strokeWidth={1.6} className="animate-spin text-[var(--accent)]" />
              thinking…
            </div>
          )}

          {error && (
            <div className="inline-flex items-start gap-2 self-start rounded-md border border-[var(--warning)]/40 bg-[var(--bg-2)] px-3 py-1.5 text-[11px] text-[var(--warning)]">
              <AlertCircle size={12} strokeWidth={1.6} className="mt-0.5 shrink-0" />
              <span className="max-w-[60ch] break-words line-clamp-3">{humanize(error)}</span>
            </div>
          )}
        </div>
      </div>

      {/* Composer — bg matters: when the bar is translated above the iOS
          keyboard it overlaps the conversation, and must not show it through. */}
      <div
        className="shrink-0 border-t border-[var(--border)] bg-[var(--bg-1)] p-3"
        style={
          keyboardInset > 0 ? { transform: `translateY(-${keyboardInset}px)` } : undefined
        }
      >
        <div className="flex items-end gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              void handlePickImage(files);
            }}
          />
          <button
            onClick={() => fileRef.current?.click()}
            disabled={busy}
            aria-label="attach reference image"
            title="attach a reference image"
            className="btn h-10 shrink-0 justify-center px-2.5"
          >
            <ImagePlus size={15} strokeWidth={1.6} />
          </button>
          <textarea
            ref={composerRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // On touch devices Enter types a newline (sending is the button's
              // job); on fine pointers Enter sends, Shift+Enter for a newline.
              if (e.key === 'Enter' && !e.shiftKey && !coarsePointer) {
                e.preventDefault();
                handleSend();
              }
            }}
            onFocus={(e) => {
              // Belt-and-braces with the translateY above: if the composer is
              // inside any scrollable ancestor, make sure focusing it doesn't
              // leave it half-clipped once the keyboard settles.
              const el = e.currentTarget;
              window.setTimeout(() => el.scrollIntoView({ block: 'nearest' }), 250);
            }}
            rows={1}
            spellCheck={false}
            placeholder="describe what you want — or ask for ideas"
            data-testid="assistant-composer"
            className="input input-chat min-h-[40px] max-h-32 flex-1 resize-none"
          />
          <button
            onClick={handleSend}
            disabled={busy || input.trim() === ''}
            aria-label="send message"
            data-testid="assistant-send"
            className="btn btn-primary h-10 shrink-0 justify-center px-3"
          >
            {busy ? (
              <Loader2 size={15} strokeWidth={1.6} className="animate-spin" />
            ) : (
              <Send size={15} strokeWidth={1.6} />
            )}
          </button>
        </div>
        {/* "spec" is single-piece vocabulary — a sleeve thread never produces
            one, and the thing at stake there is the arm, not a generation. */}
        <p className="mt-1.5 px-1 text-[10px] leading-relaxed text-[var(--text-3)]">
          {isSleeve
            ? 'nothing lands on your arm until you confirm the plan'
            : 'attach a photo to turn it into a tattoo · nothing generates until you confirm'}
        </p>
      </div>
    </div>
  );
}

function MessageBlock({
  msg,
  threadTitle,
  busy,
  onGenerate,
  onCancelGenerate,
  onEditSpec,
  onRearmSpec,
  onRefine,
  onCancelRefine,
  onTransform,
  onCancelTransform,
  onCommitPlan,
  onCancelPlan,
  onPlaced,
}: {
  msg: AssistantMessage;
  threadTitle: string;
  busy: boolean;
  onGenerate: (msg: Extract<AssistantMessage, { kind: 'proposal' }>, spec: FlashSpec) => void;
  onCancelGenerate: (id: string) => void;
  onEditSpec: (id: string, spec: FlashSpec) => void;
  onRearmSpec: (msg: Extract<AssistantMessage, { kind: 'proposal' }>) => void;
  onRefine: (msg: Extract<AssistantMessage, { kind: 'refine' }>) => void;
  onCancelRefine: (id: string) => void;
  onTransform: (
    msg: Extract<AssistantMessage, { kind: 'transform' }>,
    style: string,
    sizeKey: string,
  ) => void;
  onCancelTransform: (id: string) => void;
  onCommitPlan: (msg: Extract<AssistantMessage, { kind: 'plan' }>) => void;
  onCancelPlan: (id: string) => void;
  onPlaced?: (angleDeg: number | null) => void;
}) {
  if (msg.kind === 'text') {
    return msg.role === 'user' ? (
      <UserBubble text={msg.text} />
    ) : (
      <AssistantBubble text={msg.text} />
    );
  }
  if (msg.kind === 'image') {
    return <UserImage imageBlobId={msg.imageBlobId} description={msg.description} />;
  }
  if (msg.kind === 'proposal') {
    return (
      <div className="flex flex-col gap-2">
        <AssistantBubble text={msg.text} />
        <SpecCard
          spec={msg.spec}
          keptEdits={msg.keptEdits}
          status={msg.status}
          busy={busy}
          onGenerate={(spec) => onGenerate(msg, spec)}
          onCancel={() => onCancelGenerate(msg.id)}
          onEdit={(spec) => onEditSpec(msg.id, spec)}
          onRearm={() => onRearmSpec(msg)}
        />
      </div>
    );
  }
  if (msg.kind === 'refine') {
    return (
      <div className="flex flex-col gap-2">
        <AssistantBubble text={msg.text} />
        <RefineCard
          instruction={msg.instruction}
          targetLabel={msg.targetLabel}
          status={msg.status}
          busy={busy}
          onConfirm={() => onRefine(msg)}
          onCancel={() => onCancelRefine(msg.id)}
        />
      </div>
    );
  }
  if (msg.kind === 'transform') {
    return (
      <div className="flex flex-col gap-2">
        <AssistantBubble text={msg.text} />
        <TransformCard
          sourceBlobId={msg.sourceBlobId}
          instruction={msg.instruction}
          style={msg.style}
          sizeKey={msg.sizeKey}
          status={msg.status}
          busy={busy}
          onConfirm={(style, sizeKey) => onTransform(msg, style, sizeKey)}
          onCancel={() => onCancelTransform(msg.id)}
        />
      </div>
    );
  }
  if (msg.kind === 'plan') {
    return (
      <div className="flex flex-col gap-2">
        <AssistantBubble text={msg.text} />
        <PlanCard
          planTitle={msg.planTitle}
          concept={msg.concept}
          flowNotes={msg.flowNotes}
          plan={msg.plan}
          status={msg.status}
          isRevision={!!msg.revisionOf}
          editSummary={msg.editSummary}
          nearDuplicate={msg.nearDuplicate}
          busy={busy}
          onCommit={() => onCommitPlan(msg)}
          onCancel={() => onCancelPlan(msg.id)}
        />
      </div>
    );
  }
  // variants
  return <VariantsGrid msg={msg} threadTitle={threadTitle} onPlaced={onPlaced} />;
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="max-w-[80%] self-end whitespace-pre-wrap rounded-2xl rounded-br-sm bg-[var(--accent)] px-3 py-1.5 text-[12px] leading-snug text-[var(--bg-0)]">
      {text}
    </div>
  );
}

function AssistantBubble({ text }: { text: string }) {
  return (
    <div className="max-w-[85%] self-start whitespace-pre-wrap rounded-2xl rounded-bl-sm bg-[var(--bg-2)] px-3 py-2 text-[12px] leading-relaxed text-[var(--text-1)]">
      {text}
    </div>
  );
}

function UserImage({ imageBlobId, description }: { imageBlobId: string; description: string }) {
  const { img, status, retry } = useImageFromBlobId(imageBlobId);
  return (
    <div className="flex max-w-[80%] flex-col items-end gap-1 self-end">
      <div
        className="flex h-32 w-32 items-center justify-center overflow-hidden rounded-md border border-[var(--border)]"
        style={{ background: PAPER_BG }}
      >
        {img ? (
          <img src={img.src} alt="reference" className="h-full w-full object-contain" draggable={false} />
        ) : status === 'error' ? (
          <BrokenImage onRetry={retry} />
        ) : (
          <Loader2 size={16} strokeWidth={1.5} className="animate-spin text-neutral-400" />
        )}
      </div>
      <span className="text-[10px] italic text-[var(--text-3)]" title={description}>
        reference attached
      </span>
    </div>
  );
}

const SUBJECT_LABEL = new Map(SUBJECTS.map((s) => [s.id, s.label]));

/** The spec's value chips — the receipt line shared by the live card and the
 *  settled/superseded compact form. Read straight off the message's spec, so
 *  a hand edit shows here the moment it's made. */
function SpecChips({ spec, muted }: { spec: FlashSpec; muted?: boolean }) {
  const preset = sizePresetByKey(spec.sizeKey);
  const chips = [
    spec.style,
    SUBJECT_LABEL.get(spec.subject) ?? spec.subject,
    preset.label,
    spec.composition,
    spec.tone,
    spec.fill,
    ...(spec.lineWeight ? [spec.lineWeight] : []),
    ...spec.motifs,
    `${spec.variants} variant${spec.variants > 1 ? 's' : ''}`,
  ];
  return (
    <div className={'flex flex-wrap gap-1 ' + (muted ? 'opacity-70' : '')}>
      {chips.map((c, i) => (
        <span key={i} className="chip text-[10px]">
          {c}
        </span>
      ))}
    </div>
  );
}

/**
 * The generation spec as a RECEIPT, not a form: description +
 * value chips + one full-width generate button, with every picker moved into a
 * single BottomSheet editor behind the "edit spec" affordance — progressive
 * disclosure, full vocabulary intact. Edits write through `onEdit` to the
 * message in assistantStore (never component-local state), so they survive
 * lane flips and are exactly what the model reads next turn.
 *
 * Settled cards (generated / skipped / superseded) compact to the same receipt
 * with no live controls, plus a "use this spec" re-arm — re-arming supersedes
 * whatever card is currently live (one live card per thread, enforced in
 * applyTurn/onRearmSpec).
 */
function SpecCard({
  spec,
  keptEdits,
  status,
  busy,
  onGenerate,
  onCancel,
  onEdit,
  onRearm,
}: {
  spec: FlashSpec;
  /** Receipts for hand edits the client kept when the model's fresh proposal
   *  tried to change them (applyTurn's merge) — makes the override legible. */
  keptEdits?: string[];
  status: ProposalStatus;
  busy: boolean;
  onGenerate: (spec: FlashSpec) => void;
  onCancel: () => void;
  onEdit: (spec: FlashSpec) => void;
  onRearm: () => void;
}) {
  const [editorOpen, setEditorOpen] = useState(false);

  if (status !== 'pending') {
    return (
      <div className="flex max-w-[420px] flex-col gap-1.5 self-start rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-2">
        <div className="text-[11px] text-[var(--text-2)]">
          <span className={status === 'cancelled' ? 'line-through opacity-60' : ''}>
            {spec.userPrompt || spec.style.toLowerCase()}
          </span>
          {status === 'generated' && (
            <span className="ml-1.5 text-[var(--accent)]">✓ generated</span>
          )}
          {status === 'cancelled' && <span className="ml-1.5">· skipped</span>}
          {status === 'superseded' && <span className="ml-1.5">· replaced by a newer spec</span>}
        </div>
        <SpecChips spec={spec} muted />
        <button
          onClick={onRearm}
          disabled={busy}
          data-testid="spec-rearm"
          className="chip chip-action self-start text-[10px]"
          title="bring this spec back as the live card"
        >
          <RotateCcw size={11} strokeWidth={1.6} />
          use this spec
        </button>
      </div>
    );
  }

  return (
    <div className="flex w-full max-w-[420px] flex-col gap-2 self-start rounded-md border border-[var(--accent)]/50 bg-[var(--bg-2)] p-3">
      <span className="eyebrow">generation spec</span>
      {spec.userPrompt && (
        <p className="text-[12px] leading-snug text-[var(--text-1)]">{spec.userPrompt}</p>
      )}
      <SpecChips spec={spec} />
      {keptEdits && keptEdits.length > 0 && (
        <p
          data-testid="spec-kept-edits"
          className="flex items-center gap-1 text-[10px] text-[var(--text-3)]"
        >
          <Check size={11} strokeWidth={1.6} className="shrink-0 text-[var(--accent)]" />
          kept your edits: {keptEdits.join(' · ')}
        </p>
      )}
      <button
        onClick={() => onGenerate(spec)}
        disabled={busy}
        data-testid="assistant-generate"
        className="btn btn-primary h-12 w-full justify-center gap-1.5 text-[13px]"
      >
        <Wand2 size={15} strokeWidth={1.6} />
        generate {spec.variants}
      </button>
      <div className="flex items-center gap-2">
        <button
          onClick={() => setEditorOpen(true)}
          disabled={busy}
          data-testid="spec-edit"
          className="btn h-11 flex-1 justify-center gap-1.5 text-[12px]"
        >
          <Pencil size={13} strokeWidth={1.6} />
          edit spec
        </button>
        <button
          onClick={onCancel}
          disabled={busy}
          className="btn h-11 justify-center px-4 text-[12px]"
        >
          dismiss
        </button>
      </div>
      <BottomSheet
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
        label="edit generation spec"
        title="edit spec"
        elevated
      >
        <SpecEditor spec={spec} onEdit={onEdit} onDone={() => setEditorOpen(false)} />
      </BottomSheet>
    </div>
  );
}

/** The one spec editor sheet — the full picker vocabulary the inline card used
 *  to stack permanently, behind a single "edit" tap. Every change writes
 *  through immediately (there is no draft copy to lose). */
function SpecEditor({
  spec,
  onEdit,
  onDone,
}: {
  spec: FlashSpec;
  onEdit: (spec: FlashSpec) => void;
  onDone: () => void;
}) {
  const set = <K extends keyof FlashSpec>(k: K, v: FlashSpec[K]) =>
    onEdit({ ...spec, [k]: v });
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-3">
        <label className="flex flex-col gap-1">
          <span className="text-[10px] text-[var(--text-3)]">description</span>
          <textarea
            value={spec.userPrompt}
            onChange={(e) => set('userPrompt', e.target.value)}
            rows={2}
            className="input resize-none text-[12px]"
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <Field label="style">
            <select
              value={spec.style}
              onChange={(e) => set('style', e.target.value)}
              className="input text-[12px]"
            >
              {STYLES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
          <Field label="subject">
            <select
              value={spec.subject}
              onChange={(e) => set('subject', e.target.value as FlashSpec['subject'])}
              className="input text-[12px]"
            >
              {SUBJECTS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="size">
            <select
              value={spec.sizeKey}
              onChange={(e) => set('sizeKey', e.target.value)}
              className="input text-[12px]"
            >
              {SIZE_PRESETS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="variants">
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => set('variants', Math.max(1, spec.variants - 1))}
                className="btn h-11 w-11 justify-center px-0"
                aria-label="fewer variants"
              >
                −
              </button>
              <span className="numeric w-5 text-center text-[13px] text-[var(--text-1)]">
                {spec.variants}
              </span>
              <button
                onClick={() => set('variants', Math.min(6, spec.variants + 1))}
                className="btn h-11 w-11 justify-center px-0"
                aria-label="more variants"
              >
                +
              </button>
            </div>
          </Field>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <Field label="composition">
            <select
              value={spec.composition}
              onChange={(e) => set('composition', e.target.value as FlashSpec['composition'])}
              className="input text-[12px]"
            >
              {COMPOSITIONS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field label="tone">
            <select
              value={spec.tone}
              onChange={(e) => set('tone', e.target.value as FlashSpec['tone'])}
              className="input text-[12px]"
            >
              {TONES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </Field>
          <Field label="fill">
            <select
              value={spec.fill}
              onChange={(e) => set('fill', e.target.value as FlashSpec['fill'])}
              className="input text-[12px]"
            >
              {FILLS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </div>
      <div className="shrink-0 border-t border-[var(--border)] p-3">
        <button
          onClick={onDone}
          data-testid="spec-editor-done"
          className="btn btn-primary h-11 w-full justify-center text-[12px]"
        >
          done
        </button>
      </div>
    </>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[10px] text-[var(--text-3)]">{label}</span>
      {children}
    </label>
  );
}

function RefineCard({
  instruction,
  targetLabel,
  status,
  busy,
  onConfirm,
  onCancel,
}: {
  instruction: string;
  targetLabel: string;
  status: ProposalStatus;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (status !== 'pending') {
    return (
      <div className="self-start rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-2 text-[11px] text-[var(--text-2)]">
        <span className={status === 'cancelled' ? 'line-through opacity-60' : ''}>
          edit #{targetLabel}: {instruction}
        </span>
        {status === 'generated' && <span className="ml-1.5 text-[var(--accent)]">✓</span>}
        {status === 'cancelled' && <span className="ml-1.5">· skipped</span>}
      </div>
    );
  }
  return (
    <div className="flex w-full max-w-[420px] flex-col gap-2 self-start rounded-md border border-[var(--accent)]/50 bg-[var(--bg-2)] p-3">
      <span className="eyebrow">refine image #{targetLabel}</span>
      <p className="text-[12px] text-[var(--text-1)]">{instruction}</p>
      <div className="flex items-center gap-2">
        <button
          onClick={onConfirm}
          disabled={busy}
          className="btn btn-primary h-9 flex-1 justify-center gap-1.5 text-[12px]"
        >
          <Wand2 size={14} strokeWidth={1.6} />
          apply change
        </button>
        <button onClick={onCancel} disabled={busy} className="btn h-9 justify-center px-3 text-[12px]">
          not yet
        </button>
      </div>
    </div>
  );
}

/** Confirm gate for converting an attached photo into tattoo linework. Shows the
 *  source photo plus editable style + size, then runs the image-conditioned
 *  edits path. Mirrors SpecCard's pending/settled treatment. */
function TransformCard({
  sourceBlobId,
  instruction,
  style: style0,
  sizeKey: sizeKey0,
  status,
  busy,
  onConfirm,
  onCancel,
}: {
  sourceBlobId: string;
  instruction: string;
  style: string;
  sizeKey: string;
  status: ProposalStatus;
  busy: boolean;
  onConfirm: (style: string, sizeKey: string) => void;
  onCancel: () => void;
}) {
  const { img, status: imgStatus, retry } = useImageFromBlobId(sourceBlobId);
  const [style, setStyle] = useState(style0);
  const [sizeKey, setSizeKey] = useState(sizeKey0);

  if (status !== 'pending') {
    const preset = sizePresetByKey(sizeKey0);
    return (
      <div className="self-start rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-2 text-[11px] text-[var(--text-2)]">
        <span className={status === 'cancelled' ? 'line-through opacity-60' : ''}>
          convert photo → {style0} · {preset.label}
        </span>
        {status === 'generated' && <span className="ml-1.5 text-[var(--accent)]">✓ converted</span>}
        {status === 'cancelled' && <span className="ml-1.5">· skipped</span>}
      </div>
    );
  }

  return (
    <div className="flex w-full max-w-[420px] flex-col gap-2 self-start rounded-md border border-[var(--accent)]/50 bg-[var(--bg-2)] p-3">
      <span className="eyebrow">convert photo → tattoo</span>
      <div className="flex gap-3">
        <div
          className="h-20 w-20 shrink-0 overflow-hidden rounded-md border border-[var(--border)]"
          style={{ background: PAPER_BG }}
        >
          {img ? (
            <img src={img.src} alt="photo to convert" className="h-full w-full object-cover" draggable={false} />
          ) : imgStatus === 'error' ? (
            <BrokenImage onRetry={retry} />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <Loader2 size={16} strokeWidth={1.5} className="animate-spin text-neutral-400" />
            </div>
          )}
        </div>
        <div className="grid flex-1 grid-cols-2 gap-2">
          <Field label="style">
            <select value={style} onChange={(e) => setStyle(e.target.value)} className="input text-[12px]">
              {STYLES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
          <Field label="size">
            <select value={sizeKey} onChange={(e) => setSizeKey(e.target.value)} className="input text-[12px]">
              {SIZE_PRESETS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </div>
      {instruction && <p className="text-[11px] text-[var(--text-2)]">{instruction}</p>}
      <div className="mt-1 flex items-center gap-2">
        <button
          onClick={() => onConfirm(style, sizeKey)}
          disabled={busy}
          data-testid="assistant-transform"
          className="btn btn-primary h-9 flex-1 justify-center gap-1.5 text-[12px]"
        >
          <Wand2 size={14} strokeWidth={1.6} />
          convert
        </button>
        <button onClick={onCancel} disabled={busy} className="btn h-9 justify-center px-3 text-[12px]">
          not yet
        </button>
      </div>
    </div>
  );
}

function VariantsGrid({
  msg,
  threadTitle,
  onPlaced,
}: {
  msg: Extract<AssistantMessage, { kind: 'variants' }>;
  threadTitle: string;
  onPlaced?: (angleDeg: number | null) => void;
}) {
  return (
    <div className="flex flex-col gap-2 self-start">
      <div className="flex flex-wrap gap-2">
        {msg.variants.map((v, i) => (
          <VariantTile
            key={v.imageBlobId}
            variant={v}
            label={`${i + 1}`}
            style={msg.style}
            prompt={msg.specSummary || threadTitle}
            onPlaced={onPlaced}
          />
        ))}
      </div>
    </div>
  );
}

function VariantTile({
  variant,
  label,
  style,
  prompt,
  onPlaced,
}: {
  variant: AssistantVariant;
  label: string;
  style?: string;
  prompt: string;
  onPlaced?: (angleDeg: number | null) => void;
}) {
  const { img, status, retry } = useImageFromBlobId(variant.imageBlobId);
  const addLayer = useDesignStore((s) => s.addLayer);
  const addTile = useLibraryStore((s) => s.addTile);
  const inLibrary = useLibraryStore((s) => s.tiles.some((t) => t.imageBlobId === variant.imageBlobId));
  const displayName = useSettingsStore((s) => s.displayName);
  const [zoomed, setZoomed] = useState(false);

  const place = () => {
    // Same naming + confirmation the pieces grid uses (`prompt` here is the
    // spec summary / thread title, so the layer reads like what was asked for).
    const design = useDesignStore.getState();
    const existing = design.layers.map((l) => l.name);
    // Land in the first free slot rather than on top of the last piece —
    // placing a batch of variants used to bury them all at one spot.
    const spot = nextFreeSpot({
      layers: design.layers,
      region: design.activeRegion,
      heightCm: variant.heightCm,
      arm: useArmStore.getState().arm,
    });
    if (onPlaced) {
      // Studio host (the in-Studio add flow): the live arm is right behind
      // this surface. Suppress the StudioSheet selection spring around the
      // auto-selecting addLayer, then let the host frame the camera and
      // close — no navigation, no toast.
      const sv = useStudioViewStore.getState();
      sv.setSuppressSelectionSpring(true);
      try {
        addLayer({
          name: layerNameForTile({ prompt, style }, existing),
          angleDeg: spot.angleDeg,
          y: spot.y,
          widthCm: variant.widthCm,
          heightCm: variant.heightCm,
          imageBlobId: variant.imageBlobId,
          swatch: variant.swatch,
        });
      } finally {
        sv.setSuppressSelectionSpring(false);
      }
      onPlaced(design.activeRegion === 'arm' ? spot.angleDeg : null);
      return;
    }
    addLayer({
      name: layerNameForTile({ prompt, style }, existing),
      angleDeg: spot.angleDeg,
      y: spot.y,
      widthCm: variant.widthCm,
      heightCm: variant.heightCm,
      imageBlobId: variant.imageBlobId,
      swatch: variant.swatch,
    });
    // Keep the chat open (placing mid-conversation shouldn't eject you), but
    // the toast's jump must close the app-root modal BEFORE navigating —
    // otherwise Studio changes underneath it and the tap visibly does nothing
    // (no-op when embedded in the Pieces drawer) — and frames the camera at
    // the spot the piece landed.
    toast.action('success', 'placed on your arm', 'view in studio', () => {
      useAssistantUiStore.getState().close();
      frameStudioAt(spot.angleDeg);
      navigate('studio');
    });
  };

  const save = () => {
    if (inLibrary) return;
    addTile({
      id: variant.tileId,
      imageBlobId: variant.imageBlobId,
      widthCm: variant.widthCm,
      heightCm: variant.heightCm,
      swatch: variant.swatch,
      prompt,
      style,
      favorited: false,
      authorName: displayName.trim() || undefined,
      createdAt: Date.now(),
    });
    toast.success('saved to library');
  };

  return (
    <div className="group flex flex-col gap-1.5 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-2">
      <div
        className="relative flex aspect-square w-36 items-center justify-center overflow-hidden rounded-md"
        style={{ background: PAPER_BG }}
      >
        {img ? (
          <img src={img.src} alt={`variant ${label}`} className="h-full w-full object-contain" draggable={false} />
        ) : status === 'error' ? (
          <BrokenImage onRetry={retry} />
        ) : (
          <Loader2 size={16} strokeWidth={1.5} className="animate-spin text-neutral-400" />
        )}
        <span className="absolute left-1.5 top-1.5 chip text-[10px]">{label}</span>
        {/* Tap the art to enlarge — the chat thumbnails are small, and a dark or
            detailed piece is hard to read at this size. Transparent full-cover
            button so the label still shows through; a corner hint cues it. */}
        {img && (
          <>
            <button
              className="absolute inset-0 cursor-zoom-in"
              onClick={() => setZoomed(true)}
              aria-label="view larger"
              title="view larger"
              data-testid="zoom-variant"
            />
            <span className="touch-show pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/50 p-1 text-[var(--text-1)] opacity-0 transition-opacity group-hover:opacity-100">
              <Maximize2 size={11} strokeWidth={1.6} />
            </span>
          </>
        )}
      </div>
      {zoomed && img && (
        <ImageLightbox src={img.src} caption={prompt} onClose={() => setZoomed(false)} />
      )}
      <div className="flex items-center gap-1.5">
        <button className="chip chip-action chip-accent text-[10px]" onClick={place} disabled={!img}>
          place
          <ArrowUpRight size={11} strokeWidth={1.5} />
        </button>
        <button
          className="chip chip-action text-[10px]"
          onClick={save}
          disabled={!img || inLibrary}
          title={inLibrary ? 'already in your library' : 'save to library'}
        >
          {inLibrary ? (
            <>
              <Check size={11} strokeWidth={1.6} />
              saved
            </>
          ) : (
            <>
              <BookmarkPlus size={11} strokeWidth={1.6} />
              save
            </>
          )}
        </button>
      </div>
    </div>
  );
}
