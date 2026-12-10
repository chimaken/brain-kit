import { createConversationRecovery } from "./conversation-recovery.js";
import { createConversationPermissions } from "./conversation-permissions.js";
import { createStore } from "zustand/vanilla";
import { CONVERSATION_LIMITS } from "@schlessera/brain-ui-sdk/protocol";
import type {
  ClientMessage,
  ConsumerServerMessage,
  ServerMessage,
  ServerConversationOpened,
  ConversationPersonaRef,
  ConversationProfile,
  LiveDefault,
  LivePersonaStatus,
  ServerConversationClosed,
  ConversationWireEvent,
  ConversationWorkReceipt,
  ConversationOutputRecord,
  DialoguePage,
  DialogueRecord,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import type { ConversationFrame } from "../hooks/websocket-handlers/types.js";
import { openConversationMicrophone, createConversationPlayback } from "./conversation-pcm.js";
import { createScreenWakeLock } from "./screen-wake-lock.js";
import { base64ToBytes, bytesToBase64 } from "../lib/base64.js";

export interface ConversationClientOutput extends ConversationOutputRecord {
  /** This projected readable segment contains only failed-write text. */
  unsaved?: true;
  /** Exact failed-write deltas, separate from the bounded generated cache. */
  unsavedGenerated?: string;
  unsavedFragments?: number;
  orderUnknown?: boolean;
  providerId?: string;
  conversationId: string;
  sessionId: string | null;
}

export interface UnassignedRecognition {
  utteranceId?: string;
  /** Ephemeral task context, separate from retained manual-review candidates. */
  taskContext?: boolean;
  sessionId: string | null;
  conversationId: string;
  epoch: number;
  sequence: number;
  text: string;
  sessionInterval?: { startMs: number; endMs: number };
  timing?: { kind: "unavailable" };
  finalization?: "final" | "unknown";
}

/** Display evidence from transient capture or retained text; never an authenticated user message. */
export type ConversationRecognition = Extract<
  ConversationWireEvent,
  { kind: "input_fragment" | "unassigned_input_fragment" }
> & {
  sessionId: string | null;
  conversationId: string;
  epoch: number;
  providerId: string;
  activation: number;
  restored?: boolean;
  unsaved?: true;
  orderUnknown?: boolean;
  moved?: true;
  contextual: boolean;
};
export function recognitionIdentity(f: ConversationRecognition) {
  return JSON.stringify([
    "recognition",
    f.conversationId,
    f.epoch,
    f.kind,
    f.kind === "input_fragment" ? f.utteranceId : null,
    f.sequence,
  ]);
}
export function conversationService(providerId: string) {
  return providerId === "gemini-live"
    ? "Gemini Live"
    : providerId === "gpt-live"
      ? "GPT-Live"
      : providerId;
}

export interface ConversationClientState {
  available: boolean;
  active: boolean;
  token: number;
  connection: "Connecting" | "Connected" | "Reconnecting" | "Speech lost";
  micOn: boolean;
  /**
   * The capture intent behind `micOn`: `idle` before Start in this entry,
   * `listening` while consent stands (recovery restores capture on its own),
   * `muted` after a manual Mute until Unmute, and `stopped` when a failure
   * withdrew consent and only a new Start resumes capture.
   */
  capture: "idle" | "listening" | "muted" | "stopped";
  interaction:
    | "Listening"
    | "Sending soon"
    | "Review before sending"
    | "Working"
    | "Speaking"
    | "Checking whether the reply stopped"
    | "Answering question";
  disclosureOpen: boolean;
  profile: ServerConversationOpened | null;
  /**
   * What explicit Start discloses and opens: the service this entry started
   * with while it runs, else the one-time pick, else the effective service
   * (#3616). Null when a pick is required or the host has none.
   */
  conversationProfile: ConversationProfile | null;
  /** Every registered live service (#3616); empty on a host that predates the roster. */
  conversationProfiles: ConversationProfile[];
  /** How a new Start resolves its service (#3616); null on a host that predates it. */
  liveDefault: LiveDefault | null;
  /** The one-time pick for this entry's Start (#3616 L1/L2). Never saved. */
  serviceChoice: string | null;
  /**
   * The persona this entry's Start sends instead of the saved one (#3698): a
   * pick on the Start card while its save is on the way, "Use Standard this
   * time", or "Use the default voice this time". Cleared on Enter and Leave.
   */
  personaChoice: ConversationPersonaRef | null;
  /**
   * The selected live persona as the host resolves it (#3617): from
   * `server_hello` and every `live_persona` frame. Its `personaRef` is what
   * Start echoes; null on a host without personas, where Start uses Standard.
   */
  livePersona: LivePersonaStatus | null;
  durableAvailable: boolean;
  sessionId: string | null;
  agentProviderId: string | null;
  text: string;
  voiceDraft: { id: string; edit: number } | null;
  notice: string;
  announcement: string;
  playing: boolean;
  outputRecovery: "audible" | "speaking" | "checking" | "muted";
  work: Record<string, ConversationWorkReceipt>;
  outputs: ConversationClientOutput[];
  unassigned: UnassignedRecognition[];
  recognition: ConversationRecognition[];
  unassignedWork: number;
  dialogue: Record<string, DialoguePage>;
  dialogueNotice: string;
  dialogueRestoredThrough: Record<string, number>;
}

/** The notice for recognition that is uncertain or of unproven origin; the live field draws it as the draft's body (#3699). */
export const UNCLEAR_NOTICE = "I couldn't hear that clearly. Review before sending.";
/**
 * Notices about the held draft itself: the client cannot send it as heard.
 * The live field draws them in place of the draft's words (#3699).
 */
export const REVIEW_BOUNDED_NOTICE =
  "Only bounded recognition context remains. Review retained dialogue and send typed text instead.";
export const REVIEW_TRIMMED_NOTICE =
  "Only recent recognition remains in the review buffer. Review retained dialogue before sending typed text.";
/** Capture is waiting for voice to become ready: the live field says "mic off" for these (#3699). */
export const READINESS_NOTICES = {
  connection: "Waiting for the voice connection. Microphone off.",
  ready: "Waiting for voice readiness. Microphone off.",
  resync: "Synchronizing voice. Microphone off.",
} as const;
/** Said by the field's own Muted word and pressed Mute (L7). */
export const MUTED_NOTICE = "Microphone muted. Unmute to speak.";

// Local presentation metadata is neither wire state nor a public output field.
const restoredOutputs = new WeakSet<ConversationClientOutput>();
export const isRestoredConversationOutput = (output: ConversationClientOutput) =>
  restoredOutputs.has(output);
function outputInSession(output: ConversationClientOutput, sessionId: string) {
  const next = { ...output, sessionId };
  if (restoredOutputs.has(output)) restoredOutputs.add(next);
  return next;
}

/** Concrete root-owned orchestration; ordinary chat frames keep their existing path. */
export function createConversationClient(
  root: BrainUiServices,
  send: (message: ClientMessage) => boolean,
  answer: (sessionId: string | null, text: string) => boolean,
) {
  const state = createStore<ConversationClientState>(() => ({
    available: false,
    active: false,
    token: 0,
    connection: "Connecting",
    micOn: false,
    capture: "idle",
    interaction: "Listening",
    disclosureOpen: false,
    profile: null,
    conversationProfile: null,
    conversationProfiles: [],
    liveDefault: null,
    serviceChoice: null,
    personaChoice: null,
    livePersona: null,
    durableAvailable: false,
    sessionId: null,
    agentProviderId: null,
    text: "",
    voiceDraft: null,
    notice: "",
    announcement: "",
    playing: false,
    outputRecovery: "audible",
    work: {},
    outputs: [],
    unassigned: [],
    recognition: [],
    unassignedWork: 0,
    dialogue: {},
    dialogueNotice: "",
    dialogueRestoredThrough: {},
  }));
  let durableAvailable = false;
  let dialoguePrincipalKey: string | undefined;
  const dialogueReads = new Map<string, { key: string; ownerId?: string; older: boolean }>();
  function historyOwnerFor(key: string): string | undefined {
    return root.stores.chat.getState().historyOwners[key];
  }
  function loadDialogue(key: string, older: boolean = false) {
    if (!durableAvailable || [...dialogueReads.values()].some((r) => r.key === key)) return;
    const page = state.getState().dialogue[key];
    if (older && !page?.before) return;
    const requestId = crypto.randomUUID();
    const ownerId = historyOwnerFor(key);
    dialogueReads.set(requestId, { key, ownerId, older });
    const sent = send({
      type: "dialogue_read",
      requestId,
      ...(ownerId ? { ownerId } : { sessionId: key }),
      ...(older && page ? { cursor: page.cursor, generation: page.generation } : {}),
    });
    if (!sent) dialogueReads.delete(requestId);
  }
  let generation = 0;
  let disposed = false;
  let requested = false;
  let closedNotice = "";
  let openingId: string | undefined;
  // Capture callbacks and opening ownership have different lifetimes: hiding
  // retires a microphone callback, never a same-entry opening request.
  let entryLifetime = 0;
  let openingEntry = 0;
  let entryProfileId: string | null = null;
  let ready = false;
  let resync = 0;
  let consent = false;
  const wakeLock = createScreenWakeLock();
  let suspending = false;
  let paused = false;
  function syncWakeLock() {
    if (suspending) return;
    const s = state.getState();
    if (
      !disposed &&
      !paused &&
      s.active &&
      agreedEntry === entryLifetime &&
      !s.disclosureOpen &&
      (s.capture === "listening" || s.capture === "muted")
    ) {
      wakeLock.acquire();
    } else {
      wakeLock.release();
    }
  }
  // `keep` leaves a manual Mute authoritative across teardown and reconnects.
  function setConsent(on: boolean, off: "keep" | "muted" | "stopped" | "idle" = "keep") {
    consent = on;
    const before = state.getState().capture;
    const capture = on
      ? "listening"
      : off === "keep"
        ? before === "muted" || before === "idle"
          ? before
          : "stopped"
        : off;
    if (capture !== before) state.setState({ capture });
    syncWakeLock();
  }
  // Display only: the newest microphone block's meter reading.
  let inputLevel = 0;
  let agreedDisclosure: string | undefined;
  /**
   * The persona consent covered (#3617). A new conversation re-asks when it
   * changed; a running or resumed one keeps the persona frozen at its Start.
   */
  let agreedPersona: string | undefined;
  /** What Start sends as `personaRef`: this entry's one-time choice, else the saved persona. */
  const startPersona = (): ConversationPersonaRef | undefined => {
    const s = state.getState();
    return (
      s.personaChoice ??
      (s.livePersona
        ? { id: s.livePersona.personaRef.id, revision: s.livePersona.personaRef.revision }
        : undefined)
    );
  };
  const personaKey = () => {
    const ref = startPersona();
    return ref ? `${ref.id}\u0000${ref.revision}\u0000${ref.voice ?? ""}` : "";
  };
  let agreedEntry: number | undefined;
  // The legacy hello profile, for a host without a service roster (#3616).
  let advertisedProfile: ConversationProfile | null = null;
  // The service an explicit Start agreed to; it holds until Leave, so a saved
  // default changed meanwhile never retargets this entry or its reconnects.
  let startedService: string | null = null;
  function liveProfile(): ConversationProfile | null {
    const s = state.getState();
    if (!s.conversationProfiles.length || !s.liveDefault) return advertisedProfile;
    const id =
      (s.active ? startedService : null) ??
      (s.active ? s.serviceChoice : null) ??
      s.liveDefault.effective;
    return s.conversationProfiles.find((p) => p.providerId === id) ?? null;
  }
  function applyLiveProfile() {
    const profile = liveProfile();
    if (profile !== state.getState().conversationProfile)
      state.setState({ conversationProfile: profile });
    return profile;
  }
  let draftId: string | null = null;
  let draftOrigin: string | null = null;
  let savedVoice = "";
  // Volatile presentation evidence, never tasks or provider input. Keep a
  // bounded set of origins while projecting only the selected chat's count.
  const unassignedWorkOwners: {
    conversationId: string;
    sessionId: string | null;
    draftOrigin: string | null;
    count: number;
  }[] = [];
  type NoticeBinding = {
    conversationId: string;
    noticeOwner: string | null;
    draftOrigin: string | null;
    nativeSessionId?: string;
  };
  type WorkIdentity = Pick<
    ConversationWorkReceipt,
    | "conversationId"
    | "epoch"
    | "requestId"
    | "provenance"
    | "taskId"
    | "nativeHandle"
    | "turnId"
    | "sessionId"
    | "state"
  >;
  type ContextualBinding = NoticeBinding & { work: WorkIdentity };
  function noticeBinding(conversationId: string, sessionId: string | null): NoticeBinding {
    return {
      conversationId,
      noticeOwner: sessionId,
      draftOrigin,
      ...(sessionId !== null && !historyOwnerFor(sessionId) ? { nativeSessionId: sessionId } : {}),
    };
  }
  const canBindNotice = (binding: NoticeBinding, sessionId: string) =>
    !binding.nativeSessionId || binding.nativeSessionId === sessionId;
  function refreshUnassignedWork() {
    const selected = root.stores.chat.getState().activeSessionId;
    const drafts = root.stores.drafts.getState();
    const count = unassignedWorkOwners.reduce(
      (sum, owner) =>
        sum +
        (owner.sessionId === selected &&
        (selected !== null ||
          (owner.draftOrigin !== null && owner.draftOrigin === drafts.originOf(drafts.fresh)))
          ? owner.count
          : 0),
      0,
    );
    if (state.getState().unassignedWork !== count) state.setState({ unassignedWork: count });
  }
  function moveUnassignedWork(
    from: string | null,
    to: string,
    conversationId?: string,
    sourceDraftOrigin = draftOrigin,
    nativeOwner = true,
  ) {
    for (const owner of unassignedWorkOwners)
      if (
        owner.sessionId === from &&
        (!conversationId || owner.conversationId === conversationId) &&
        (from !== null || (owner.draftOrigin !== null && owner.draftOrigin === sourceDraftOrigin))
      )
        owner.sessionId = to;
    // Request correlation follows the same ownership transitions as its notice.
    // The source may become a retained alias before acceptance, but the first
    // native destination is final even when history is unavailable or merged.
    for (const binding of [...requests.values(), ...contextualWork.values()])
      if (
        binding.noticeOwner === from &&
        (!conversationId || binding.conversationId === conversationId) &&
        (from !== null ||
          (binding.draftOrigin !== null && binding.draftOrigin === sourceDraftOrigin)) &&
        canBindNotice(binding, to)
      ) {
        binding.noticeOwner = to;
        if (nativeOwner) binding.nativeSessionId = to;
      }
    refreshUnassignedWork();
  }
  let mic: ReturnType<typeof openConversationMicrophone> | undefined;
  let sequence = 0;
  let utterance: string | null = null;
  let ended = false;
  let lastSpeech = 0;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let finalization: ReturnType<typeof setTimeout> | undefined;
  /**
   * Ended utterances waiting out their two-second window, oldest first
   * (#5264). One timer serves them all, each at its own deadline, so an
   * endpoint never leaves an earlier timer behind and `clearTimers()`
   * reaches every one.
   */
  let finalizing: Array<{ at: number; settle: () => void }> = [];
  function armFinalization() {
    clearTimeout(finalization);
    finalization = undefined;
    const next = finalizing[0];
    if (!next) return;
    finalization = setTimeout(
      () => {
        finalization = undefined;
        const now = performance.now();
        const due = finalizing.filter((f) => f.at <= now);
        finalizing = finalizing.filter((f) => f.at > now);
        for (const f of due) f.settle();
        armFinalization();
      },
      Math.max(0, Math.ceil(next.at - performance.now())),
    );
  }
  let lastInput: Extract<ConversationWireEvent, { kind: "input_fragment" }> | undefined;
  // The host forwards unassigned sequence in strict arrival order. One scalar
  // fences evicted replay without an ever-growing contextual-epoch identity set.
  let unassignedThrough = -1;
  // Captured identities keep the existing finite capture/fragment limits.
  const seenRecognition = new Set<string>();
  const retiredInputs = new Set<string>();
  const capturedInputs = new Set<string>();
  const manualReview = new Set<string>();
  const incompleteReview = new Set<string>();
  const fragments = new Map<
    string,
    Map<number, Extract<ConversationWireEvent, { kind: "input_fragment" }>>
  >();
  const reviewIsIncomplete = () => [...fragments.keys()].some((id) => incompleteReview.has(id));
  const requests = new Map<
    string,
    NoticeBinding & {
      draftCorrelation?: string;
      composerDraftId: string | null;
      sessionId: string | null;
      epoch: number;
      text: string;
    }
  >();
  // Only known task identities outlive an entry; no transcript or work payload
  // is retained here. Late receipts cannot introduce a new inactive task.
  const contextualWork = new Map<string, ContextualBinding>();
  function retainContextualWork(
    message: Extract<ServerMessage, { type: "conversation_work" }>,
  ): ContextualBinding | false | undefined {
    const known = contextualWork.get(message.requestId);
    if (message.provenance !== "contextual") return known ? false : undefined;
    const p = scope();
    if (known) {
      const old = known.work;
      if (
        old.conversationId !== message.conversationId ||
        old.epoch !== message.epoch ||
        old.taskId !== message.taskId ||
        old.nativeHandle !== message.nativeHandle ||
        (old.turnId && message.turnId && old.turnId !== message.turnId) ||
        (message.sessionId &&
          (!canBindNotice(known, message.sessionId) ||
            (old.sessionId && old.sessionId !== message.sessionId)))
      )
        return false;
    } else if (
      !state.getState().active ||
      p?.conversationId !== message.conversationId ||
      p.epoch !== message.epoch
    )
      return undefined;
    const binding = known ?? noticeBinding(message.conversationId, state.getState().sessionId);
    if (message.sessionId && !canBindNotice(binding, message.sessionId)) return false;
    const work: WorkIdentity = {
      conversationId: message.conversationId,
      epoch: message.epoch,
      requestId: message.requestId,
      provenance: "contextual",
      taskId: message.taskId,
      nativeHandle: message.nativeHandle,
      state: message.state,
      turnId: message.turnId ?? known?.work.turnId,
      sessionId: message.sessionId ?? known?.work.sessionId,
    };
    const retained = { ...binding, work };
    contextualWork.set(message.requestId, retained);
    while (contextualWork.size > 128) contextualWork.delete(contextualWork.keys().next().value!);
    return retained;
  }
  const restoredRequests = new Set<string>();
  const scope = () => state.getState().profile;
  const current = (own: number) => !disposed && state.getState().active && own === generation;
  const announce = (announcement: string) => state.setState({ announcement });
  const localTones = new Set<string>();
  let playback = makePlayback();
  const recovery = createConversationRecovery();
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let controlOwners = 0;
  function resetRecovery() {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    recovery.reset();
    state.setState({ outputRecovery: "audible" });
  }
  function checkRecovery() {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    const phase = recovery.poll(performance.now());
    state.setState({ outputRecovery: phase });
    if (phase === "audible") {
      state.setState({
        notice: "Reply audio recovered; delayed interrupted audio may still play.",
      });
      playback.quiet(true);
    } else if (phase === "muted") {
      state.setState({
        notice: "Reply audio is muted. Recover reply audio to listen; the microphone is unchanged.",
      });
    } else if (phase === "checking") recoveryTimer = setTimeout(checkRecovery, 25);
  }
  function suppressOutput(speaking = false) {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    recovery.suppress(speaking, performance.now());
    state.setState({
      outputRecovery: recovery.phase,
      notice: "Reply audio paused locally; remote reply outcome is unknown.",
    });
    // Flush, never retire an epoch-wide output identity or cancel host work.
    playback.flush();
    playback.quiet(false);
    if (!speaking) recoveryTimer = setTimeout(checkRecovery, 25);
  }
  function retainContext(fragment: UnassignedRecognition) {
    const old = state.getState().unassigned;
    const review = old.filter((f) => !f.taskContext);
    const context = [...old.filter((f) => f.taskContext), fragment];
    let chars = context.reduce((n, f) => n + f.text.length, 0);
    while (
      context.length > CONVERSATION_LIMITS.maxFragmentsPerUtterance ||
      chars > CONVERSATION_LIMITS.maxUtteranceChars
    )
      chars -= context.shift()!.text.length;
    state.setState({ unassigned: [...review, ...context] });
  }
  let unsavedOverflow = false;
  let storageFailedScope: string | undefined;
  let storageFailureCode:
    | "DIALOGUE_STORAGE"
    | "DIALOGUE_PENDING_PRESSURE"
    | "DIALOGUE_INDETERMINATE"
    | undefined;
  const liveScopeKey = () => {
    const p = scope();
    return p ? JSON.stringify([p.conversationId, p.epoch]) : undefined;
  };
  function stopForStorageFailure(
    code?: "DIALOGUE_STORAGE" | "DIALOGUE_PENDING_PRESSURE" | "DIALOGUE_INDETERMINATE",
  ) {
    const key = liveScopeKey();
    if (!key) return;
    if (storageFailedScope === key) {
      if (code) storageFailureCode = code;
      return;
    }
    storageFailedScope = key;
    storageFailureCode = code ?? "DIALOGUE_STORAGE";
    setConsent(false, "stopped");
    permissions.lost();
    clearTimers();
    resetRecovery();
    stopMic();
    playback.cut();
  }
  function retainUnsaved(text: string): boolean {
    const current = state.getState();
    const words = [
      ...current.recognition.filter((f) => f.unsaved).map((f) => f.text),
      ...current.outputs.map((o) => o.unsavedGenerated ?? ""),
    ];
    const count =
      current.recognition.filter((f) => f.unsaved).length +
      current.outputs.reduce((n, o) => n + (o.unsavedFragments ?? 0), 0);
    if (
      count >= CONVERSATION_LIMITS.maxPendingDialogueObservations ||
      words.reduce((n, t) => n + new TextEncoder().encode(t).length, 0) +
        new TextEncoder().encode(text).length >
        CONVERSATION_LIMITS.maxPendingDialogueBytes
    ) {
      unsavedOverflow = true;
      state.setState({
        dialogueNotice:
          "Some unsaved conversation text exceeded this device's temporary buffer and is unavailable. Restore storage before restarting voice.",
      });
      return false;
    }
    return true;
  }
  function retainRecognition(
    event: Extract<ConversationWireEvent, { kind: "input_fragment" | "unassigned_input_fragment" }>,
    unsaved: boolean = false,
  ) {
    const s = state.getState(),
      p = scope()!;
    const fragment: ConversationRecognition = {
      ...event,
      sessionId: s.sessionId,
      conversationId: p.conversationId,
      epoch: p.epoch,
      providerId: p.providerId,
      activation: entryLifetime,
      ...(unsaved ? { unsaved: true as const } : {}),
      contextual: p.capabilities.contextualTasks === "supported",
    };
    const key = recognitionIdentity(fragment);
    if (event.kind === "unassigned_input_fragment") {
      if (event.sequence <= unassignedThrough) return false;
      unassignedThrough = event.sequence;
    } else {
      if (seenRecognition.has(key)) return false;
      seenRecognition.add(key);
    }
    if (unsaved && !retainUnsaved(event.text)) return false;
    const recognition = [...s.recognition, fragment];
    let normal = recognition.filter((f) => !f.unsaved);
    let chars = normal.reduce((n, f) => n + f.text.length, 0);
    const allowance = event.kind === "unassigned_input_fragment" && !fragment.contextual ? 1 : 0;
    while (
      normal.length > CONVERSATION_LIMITS.maxFragmentsPerUtterance + allowance ||
      chars >
        CONVERSATION_LIMITS.maxUtteranceChars + allowance * CONVERSATION_LIMITS.maxFragmentChars
    ) {
      const removed = normal.shift()!;
      chars -= removed.text.length;
      recognition.splice(recognition.indexOf(removed), 1);
    }
    state.setState({ recognition });
    return true;
  }
  const permissions = createConversationPermissions(
    root,
    send,
    () => ({
      active: state.getState().active,
      sessionId: state.getState().sessionId,
      micOn: state.getState().micOn,
      isolated: scope()?.capabilities.echoIsolatedInput === "supported",
      quiet: !state.getState().micOn || (ended && !hold),
    }),
    () => {
      playback.flush();
      const outputId = crypto.randomUUID();
      localTones.add(outputId);
      const bytes = new Uint8Array(12000);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < bytes.length / 2; i++)
        view.setInt16(
          i * 2,
          Math.sin((i * 2 * Math.PI * 660) / 24000) *
            1600 *
            Math.sin((i * Math.PI) / (bytes.length / 2)),
          true,
        );
      playback.enqueue(outputId, bytes, { encoding: "pcm16", channels: 1, sampleRate: 24000 });
      playback.quiet(true);
    },
    () => {
      pause();
      state.setState({ notice: "Too many pending approvals. Use Deny on screen." });
    },
  );
  function makePlayback() {
    let losing = false;
    const made = createConversationPlayback(
      (outputId, playbackState) => {
        if (localTones.has(outputId)) return;
        const profile = scope();
        if (profile) {
          updateOutput(profile.epoch, outputId, { playback: playbackState });
          send({
            type: "conversation_playback",
            conversationId: profile.conversationId,
            epoch: profile.epoch,
            outputId,
            playback: playbackState,
          });
        }
        if (playbackState !== "played") state.setState({ notice: "spoken portion unknown" });
      },
      () => refresh(),
      () => {
        // More reply audio than may be scheduled (#5264): speech is lost, as for
        // a chunk that cannot be played. After the call that found it, which may
        // be opening the floor, so its own announcements come first.
        // Once per burst: every chunk after the first that does not fit says so too.
        if (losing) return;
        losing = true;
        queueMicrotask(() => {
          losing = false;
          if (!disposed && playback === made) pause(true);
        });
      },
    );
    return made;
  }
  function updateOutput(
    epoch: number,
    outputId: string,
    patch: Partial<ConversationClientOutput>,
    restored = false,
  ) {
    const s = state.getState();
    const p = scope();
    if (!p) return;
    const old = s.outputs.find(
      (output) =>
        output.conversationId === p.conversationId &&
        output.epoch === epoch &&
        output.outputId === outputId,
    );
    const next: ConversationClientOutput = {
      providerId: p.providerId,
      conversationId: p.conversationId,
      epoch,
      outputId,
      sessionId: s.sessionId,
      generated: "",
      playback: "unknown",
      ...old,
      ...patch,
    };
    if ((restored && !old) || (old && restoredOutputs.has(old))) restoredOutputs.add(next);
    const outputs = old
      ? s.outputs.map((output) => (output === old ? next : output))
      : [...s.outputs, next];
    while (outputs.filter((o) => !o.unsavedGenerated).length > 128)
      outputs.splice(
        outputs.findIndex((o) => !o.unsavedGenerated),
        1,
      );
    state.setState({ outputs });
  }
  function disclosureKey(
    profile: ConversationProfile,
    effectiveId = scope()?.agentProviderId ?? entryProfileId,
  ) {
    // Compare the effective profile disclosed at entry, not a later picker pin
    // from automatic task/session adoption. Same-ID metadata changes and removal
    // still invalidate consent. Sort fields so roster serialization order does not.
    const entryProfile = root.stores.provider
      .getState()
      .available.find((p) => p.id === effectiveId);
    return JSON.stringify([
      profile.providerId,
      Object.entries(profile.capabilities).sort(([a], [b]) => a.localeCompare(b)),
      profile.disclosure,
      root.apiBase(),
      entryProfileId,
      effectiveId,
      entryProfile ? Object.entries(entryProfile).sort(([a], [b]) => a.localeCompare(b)) : null,
    ]);
  }
  function requireCurrentDisclosure() {
    const profile = state.getState().conversationProfile;
    if (
      !state.getState().active ||
      !profile ||
      agreedDisclosure === undefined ||
      agreedDisclosure === disclosureKey(profile)
    )
      return false;
    agreedEntry = undefined;
    entryLifetime++;
    setConsent(false);
    const changedEngine = scope()?.providerId !== profile.providerId;
    pause(false, true);
    if (changedEngine) state.setState({ profile: null });
    state.setState({
      disclosureOpen: true,
      notice: "The voice disclosure changed. Review it and select Start. Microphone off.",
    });
    syncWakeLock();
    return true;
  }

  function refresh() {
    const s = state.getState();
    const chat = root.stores.chat.getState();
    const buffer = s.sessionId === null ? chat.draft : chat.buffers[s.sessionId];
    const working =
      !!buffer?.isStreaming ||
      Object.values(s.work).some((work) => work.state === "queued" || work.state === "running");
    const question = buffer?.askUser;
    const answering =
      question &&
      !question.cancelled &&
      !question.answers &&
      !question.order &&
      !question.formAnswers &&
      question.questions.length === 1 &&
      !question.list &&
      !question.rank &&
      !question.form;
    const playing = playback.playingIds().some((id) => !localTones.has(id));
    state.setState({
      playing,
      interaction: playing
        ? "Speaking"
        : answering
          ? "Answering question"
          : s.text
            ? hold
              ? "Sending soon"
              : "Review before sending"
            : working || playback.pending()
              ? "Working"
              : "Listening",
    });
  }
  function clearTimers() {
    clearTimeout(silence);
    clearTimeout(hold);
    clearTimeout(finalization);
    silence = hold = finalization = undefined;
    finalizing = [];
  }
  function stopMic() {
    mic?.stop();
    mic = undefined;
    inputLevel = 0;
    state.setState({ micOn: false });
  }
  function saveDraft() {
    if (!draftId || reviewIsIncomplete()) return;
    // Interim recognition is never retained. Unknown finality is the explicit
    // manual-review candidate, as required by the GPT-Live profile.
    const text = [...fragments.values()]
      .flatMap((items) =>
        [...items.values()]
          .filter((f) => f.finalization !== "interim")
          .sort((a, b) => a.sequence - b.sequence)
          .map((f) => f.text),
      )
      .join(" ")
      .trim();
    const drafts = root.stores.drafts.getState();
    const id = drafts.resolveId(draftId);
    const old = drafts.drafts[id]?.text ?? "";
    const prefix =
      savedVoice && old.endsWith(savedVoice) ? old.slice(0, -savedVoice.length).trimEnd() : old;
    const next = [prefix, text].filter(Boolean).join("\n\n");
    if (next !== old) drafts.edit(id, state.getState().sessionId, { text: next });
    const retained = root.stores.drafts.getState().drafts[id];
    state.setState({ voiceDraft: text && retained ? { id, edit: retained.edit } : null });
    savedVoice = text;
  }
  function removeSavedDraft() {
    if (!draftId || !savedVoice) return;
    const drafts = root.stores.drafts.getState();
    const id = drafts.resolveId(draftId);
    const old = drafts.drafts[id]?.text ?? "";
    if (old.endsWith(savedVoice))
      drafts.edit(id, state.getState().sessionId, {
        text: old.slice(0, -savedVoice.length).trimEnd(),
      });
    savedVoice = "";
    state.setState({ voiceDraft: null });
  }
  function pause(lost = false, resumable = true, notify = true) {
    generation++;
    state.setState({ token: generation });
    permissions.lost();
    clearTimers();
    resetRecovery();
    stopMic();
    saveDraft();
    playback.cut();
    playback.quiet(false);
    const profile = scope();
    if (profile && notify)
      send({
        type: "conversation_stop",
        conversationId: profile.conversationId,
        ...(resumable ? { resumable: true } : {}),
      });
    if (!suspending) paused = true;
    ready = false;
    setConsent(false);
    requested = false;
    state.setState({
      connection: lost ? "Speech lost" : "Reconnecting",
      notice:
        closedNotice ||
        (lost
          ? "Speech lost. Microphone off; reply outcome unknown until reconnect."
          : "Microphone off. Resume when voice is ready."),
    });
    announce(lost ? "Speech lost. Chat is still connected." : "Microphone off");
  }
  // Suspend the unavailable transport, never consent. Drop PCM rather than
  // accumulating disconnected speech for replay. A new disclosed epoch gates capture.
  function suspend() {
    if (!state.getState().active) return;
    const retainedConsent = consent;
    const retainedCapture = state.getState().capture;
    suspending = true;
    try {
      pause(true);
      openingId = undefined;
      consent = retainedConsent;
      state.setState({
        capture: retainedCapture,
        notice:
          closedNotice ||
          (retainedConsent
            ? "Voice temporarily unavailable. Listening will recover in the same disclosed scope."
            : "Voice temporarily unavailable. Microphone remains muted."),
      });
    } finally {
      suspending = false;
      syncWakeLock();
    }
  }
  function dialogueDiagnostic(
    code:
      | "DIALOGUE_UNAVAILABLE"
      | "DIALOGUE_STORAGE"
      | "DIALOGUE_PENDING_PRESSURE"
      | "DIALOGUE_INDETERMINATE",
  ) {
    const notices = {
      DIALOGUE_UNAVAILABLE: "Conversation history unavailable. Try opening this chat again.",
      // A failed journal write does not prove loss of a complete native answer.
      DIALOGUE_INDETERMINATE:
        "Conversation text persistence could not be confirmed. Voice history may be incomplete. Restore storage before restarting voice.",
      DIALOGUE_STORAGE:
        "Conversation history writes failed. Restore storage before restarting voice.",
      DIALOGUE_PENDING_PRESSURE:
        "Conversation text is arriving faster than it can be saved. Voice capture stopped at the pending-write limit. Any unsaved text is unavailable after reload. Let pending writes finish and check storage before restarting voice.",
    };
    return notices[code];
  }
  function closeDiagnostic(
    reason: ServerConversationClosed["reason"],
    closed: Pick<ServerConversationClosed, "conversationId" | "epoch">,
  ) {
    if (
      storageFailureCode &&
      storageFailedScope === JSON.stringify([closed.conversationId, closed.epoch])
    )
      return dialogueDiagnostic(storageFailureCode);
    // Only local fixed classes survive an epoch closure. Remote message text
    // can contain provider details or content and must never be retained here.
    const reasons: Record<ServerConversationClosed["reason"], string> = {
      stopped: "The voice session stopped.",
      replaced: "The voice session was replaced.",
      disconnected: "The voice connection was lost.",
      provider_closed: "The voice service closed the connection.",
      provider_error: "The voice service failed.",
      backpressure: "The voice session reached a transport limit.",
      correlation: "The voice service could not match the conversation input.",
      refused: "The voice session was refused.",
    };
    return `${reasons[reason] ?? "The voice session closed."} Microphone off; reply outcome unknown. Resume when voice is ready.`;
  }
  function clearClosedNotice() {
    if (!closedNotice) return;
    closedNotice = "";
    state.setState({ notice: "" });
  }
  function leave() {
    clearClosedNotice();
    if (!state.getState().active) return;
    const leaving = scope();
    const retainedOwner = leaving?.historyOwnerId;
    entryLifetime++;
    agreedEntry = undefined;
    agreedDisclosure = undefined;
    pause(false, false);
    fragments.clear();
    lastInput = undefined;
    utterance = null;
    startedService = null;
    state.setState((s) => ({
      active: false,
      serviceChoice: null,
      personaChoice: null,
      text: "",
      disclosureOpen: false,
      recognition: s.recognition.filter((f) => f.unsaved || f.finalization !== "interim"),
    }));
    syncWakeLock();
    applyLiveProfile();
    if (root.stores.voice.getState().mode === "conversation")
      root.stores.voice.getState().setMode("idle");
    if (retainedOwner && leaving && !state.getState().sessionId) {
      const key = `dialogue:${retainedOwner}`;
      root.stores.chat.getState().setHistoryOwner(key, retainedOwner);
      moveUnassignedWork(null, key, leaving.conversationId, draftOrigin, false);
      // This is the existing host-only UI target, never a backend session.
      // Move this source's volatile evidence with its owner before selection;
      // a later missing-native-history error must not orphan its unsaved tail.
      state.setState((current) => ({
        sessionId: key,
        recognition: current.recognition.map((f) =>
          f.sessionId === null && f.conversationId === leaving?.conversationId
            ? { ...f, sessionId: key }
            : f,
        ),
        outputs: current.outputs.map((o) =>
          o.sessionId === null && o.conversationId === leaving?.conversationId
            ? outputInSession(o, key)
            : o,
        ),
        unassigned: current.unassigned.map((f) =>
          f.sessionId === null && f.conversationId === leaving?.conversationId
            ? { ...f, sessionId: key }
            : f,
        ),
      }));
      root.stores.chat.getState().setActiveSession(key);
    }
  }
  function startEpoch() {
    if (
      disposed ||
      !state.getState().active ||
      requested ||
      openingId ||
      (typeof document !== "undefined" && document.hidden) ||
      root.stores.connection.getState().wsStatus !== "connected"
    )
      return;
    const advertised = state.getState().conversationProfile;
    if (!advertised || agreedEntry !== entryLifetime || agreedDisclosure === undefined) return;
    if (requireCurrentDisclosure()) return;
    if (!state.getState().profile && agreedPersona !== personaKey()) {
      agreedEntry = undefined;
      entryLifetime++;
      setConsent(false);
      pause(false, true);
      state.setState({
        disclosureOpen: true,
        notice: "The persona changed. Review it and select Start. Microphone off.",
      });
      syncWakeLock();
      return;
    }
    clearClosedNotice();
    requested = true;
    ready = false;
    resync = 0;
    generation++;
    state.setState({ token: generation });
    sequence = 0;
    utterance = null;
    ended = false;
    clearTimers();
    resetRecovery();
    const s = state.getState();
    openingId = crypto.randomUUID();
    openingEntry = entryLifetime;
    const persona = startPersona();
    send({
      type: "conversation_start",
      disclosed: advertised,
      ...(s.conversationProfiles.length ? { providerId: advertised.providerId } : {}),
      contextualTasks: true,
      requestId: openingId,
      ...(persona ? { personaRef: persona } : {}),
      ...((!s.sessionId || historyOwnerFor(s.sessionId)) && s.agentProviderId
        ? { agentProviderId: s.agentProviderId }
        : {}),
      ...(s.profile ? { conversationId: s.profile.conversationId } : {}),
      ...(s.sessionId && historyOwnerFor(s.sessionId)
        ? { historyOwnerId: historyOwnerFor(s.sessionId) }
        : s.sessionId
          ? { sessionId: s.sessionId }
          : {}),
    });
  }
  async function capture() {
    const profile = scope();
    if (requireCurrentDisclosure()) return;
    if (
      !state.getState().active ||
      !consent ||
      !profile ||
      mic ||
      (typeof document !== "undefined" && document.hidden)
    )
      return;
    const reason =
      storageFailedScope === liveScopeKey()
        ? dialogueDiagnostic(storageFailureCode ?? "DIALOGUE_STORAGE")
        : state.getState().disclosureOpen
          ? "Review the voice service disclosure. Microphone off."
          : state.getState().connection !== "Connected"
            ? READINESS_NOTICES.connection
            : !ready
              ? READINESS_NOTICES.ready
              : resync !== 0
                ? READINESS_NOTICES.resync
                : "";
    if (reason) {
      state.setState({ notice: reason });
      return;
    }
    const own = generation;
    const input = inputFormat;
    if (!input) return;
    state.setState({ notice: "Opening microphone. Check browser permission if prompted." });
    const captureSession = openConversationMicrophone(
      input.sampleRate,
      (pcm, speaking, level) => {
        if (!current(own) || mic !== captureSession) return;
        inputLevel = level;
        if (speaking) {
          finalAfterSpeech = false;
          lastSpeech = performance.now();
          clearTimeout(hold);
          hold = undefined;
          if (
            playback.playingIds().some((id) => !localTones.has(id)) ||
            recovery.phase !== "audible"
          )
            suppressOutput(true);
          if (playback.pending()) playback.flush();
          playback.quiet(false);
          if (!utterance || ended) {
            if (capturedInputs.size >= 4096) {
              pause(true);
              state.setState({ notice: "Restart voice to continue this long conversation." });
              return;
            }
            utterance = crypto.randomUUID();
            capturedInputs.add(utterance);
            ended = false;
          }
          clearTimeout(silence);
          silence = setTimeout(() => endpoint(own), 700);
        }
        if (!utterance || ended) return;
        if (
          !send({
            type: "conversation_audio",
            conversationId: profile.conversationId,
            epoch: profile.epoch,
            utteranceId: utterance,
            sequence: sequence++,
            rate: input.sampleRate,
            pcm: bytesToBase64(pcm),
          })
        ) {
          suspend();
          startEpoch();
        }
      },
      () => {
        if (!current(own) || mic !== captureSession) return;
        state.setState({ micOn: true, notice: "" });
        playback.quiet(true);
        announce("Microphone on");
        refresh();
      },
      () => {
        if (current(own) && mic === captureSession) {
          pause(true);
          state.setState({ notice: "Microphone input ended. Check the device, then resume." });
        }
      },
    );
    mic = captureSession;
    try {
      await captureSession.ready;
    } catch (error) {
      if (current(own) && mic === captureSession) {
        stopMic();
        setConsent(false, "stopped");
        const name = error instanceof DOMException ? error.name : "";
        // Capture has stopped (L9), whose action is Start again (#3699).
        state.setState({
          notice:
            name === "NotAllowedError"
              ? "Microphone is blocked. Allow it in this site’s browser settings, then Start again."
              : name === "NotFoundError"
                ? "No microphone found. Connect one, then Start again."
                : "Microphone could not be opened. Check the device and browser, then Start again.",
        });
      }
    }
  }
  function endpoint(own: number) {
    if (!current(own) || !utterance || ended) return;
    ended = true;
    clearTimeout(silence);
    silence = undefined;
    const profile = scope()!;
    send({
      type: "conversation_endpoint",
      conversationId: profile.conversationId,
      epoch: profile.epoch,
      utteranceId: utterance,
    });
    if (recovery.phase === "speaking") {
      recovery.endpoint(performance.now());
      checkRecovery();
    } else if (recovery.phase === "audible") playback.quiet(!trustworthy());
    if (profile.capabilities.contextualTasks !== "supported") maybeHold(own);
    permissions.quiet();
    const endedUtterance = utterance;
    const settle = () => {
      if (!current(own)) return;
      manualReview.add(endedUtterance);
      if (utterance === endedUtterance) {
        clearTimeout(hold);
        hold = undefined;
        refresh();
        if (state.getState().text) announce("Needs review");
      }
    };
    // The earlier timer gives way to the one that serves both deadlines.
    finalizing.push({ at: performance.now() + 2000, settle });
    armFinalization();
  }
  let finalAfterSpeech = false;
  function trustworthy() {
    return (
      finalAfterSpeech &&
      !!utterance &&
      [...fragments.keys()].every((id) => !manualReview.has(id)) &&
      lastInput?.utteranceId === utterance &&
      scope()?.capabilities.finalTranscript === "supported" &&
      lastInput?.finalization === "final" &&
      lastInput.origin === "user" &&
      lastInput.certainty === "known" &&
      (lastInput.confidence ?? 0) >= 0.9
    );
  }
  function maybeHold(own: number) {
    if (!ended || !trustworthy() || !state.getState().text || hold) return;
    hold = setTimeout(() => {
      hold = undefined;
      if (current(own) && ended && trustworthy() && performance.now() - lastSpeech >= 700)
        commit(own);
    }, 500);
    refresh();
  }
  function commit(own: number) {
    if (reviewIsIncomplete()) {
      state.setState({ notice: REVIEW_BOUNDED_NOTICE });
      return false;
    }
    const s = state.getState();
    const profile = scope();
    if (
      !current(own) ||
      !profile ||
      !ready ||
      resync ||
      !s.text.trim() ||
      !lastInput ||
      s.interaction === "Checking whether the reply stopped"
    )
      return false;
    // Manual review ends speech through the same bounded recovery transition.
    // Cancel review timers after endpoint(), which may have scheduled them.
    endpoint(own);
    clearTimers();
    const text = s.text.trim();
    for (const id of fragments.keys()) retiredInputs.add(id);
    if (answer(s.sessionId, text)) {
      removeSavedDraft();
      fragments.clear();
      state.setState({ text: "", interaction: "Answering question" });
      lastInput = undefined;
      return true;
    }
    if (requests.size >= 4096) {
      pause();
      state.setState({
        notice: "Reload chat after pending work finishes to continue this long conversation.",
      });
      return false;
    }
    const requestId = crypto.randomUUID();
    const chat = root.stores.chat.getState();
    const draftCorrelation = s.sessionId ? undefined : chat.startDraftTurn();
    requests.set(requestId, {
      ...noticeBinding(profile.conversationId, s.sessionId),
      sessionId: s.sessionId,
      composerDraftId: draftId,
      epoch: profile.epoch,
      text,
      ...(draftCorrelation ? { draftCorrelation } : {}),
    });
    if (
      !send({
        type: "conversation_commit",
        conversationId: profile.conversationId,
        epoch: profile.epoch,
        utteranceId: lastInput.utteranceId,
        requestId,
        text,
      })
    ) {
      suspend();
      startEpoch();
      return false;
    }
    if (s.sessionId)
      root.stores.followUp.getState().addLocal(s.sessionId, {
        requestId,
        text,
        source: "voice-conversation",
        queuedAt: Date.now(),
      });
    else {
      chat.addUserMessage(null, text, "voice-conversation", undefined, { requestId });
      chat.startAssistantMessage(null, undefined, requestId);
    }
    removeSavedDraft();
    fragments.clear();
    lastInput = undefined;
    state.setState({ text: "" });
    announce("Sending");
    playback.quiet(true);
    refresh();
    return true;
  }
  function stopReply() {
    // Explicit output control is neither microphone revocation nor cancellation
    // of a host task. Ordinary host receipts/serialization remain authoritative.
    suppressOutput(!!mic && !ended && !!utterance);
    refresh();
  }

  // Adopt only a task admitted in the live epoch. Update voice before selecting
  // its transcript: the chat subscription still treats other selections as leave.
  function adoptContextualSession(
    work: Pick<
      ConversationWorkReceipt,
      "provenance" | "state" | "turnId" | "conversationId" | "epoch"
    >,
    sessionId: string,
  ) {
    const s = state.getState();
    const p = scope();
    if (
      !s.active ||
      work.provenance !== "contextual" ||
      work.state !== "running" ||
      !work.turnId ||
      p?.conversationId !== work.conversationId ||
      p.epoch !== work.epoch ||
      (s.sessionId !== null && !historyOwnerFor(s.sessionId)) ||
      root.stores.chat.getState().activeSessionId !== s.sessionId
    )
      return;
    const provisionalKey = s.sessionId;
    const priorPage = provisionalKey ? s.dialogue[provisionalKey] : undefined;
    moveUnassignedWork(provisionalKey, sessionId, work.conversationId);
    state.setState({
      sessionId,
      ...(priorPage
        ? {
            dialogue: {
              ...Object.fromEntries(
                Object.entries(s.dialogue).filter(([key]) => key !== provisionalKey),
              ),
              [sessionId]: { ...priorPage, sessionId },
            },
          }
        : {}),
      recognition: s.recognition.map((f) =>
        f.conversationId === work.conversationId && f.sessionId === null ? { ...f, sessionId } : f,
      ),
      outputs: s.outputs.map((o) =>
        o.conversationId === work.conversationId && o.sessionId === null
          ? outputInSession(o, sessionId)
          : o,
      ),
      unassigned: s.unassigned.map((f) =>
        f.conversationId === work.conversationId && f.sessionId === null ? { ...f, sessionId } : f,
      ),
    });
    // This task has no reviewed composer draft. Materialize its own buffer so
    // ordinary session_info routing cannot adopt the independent typed draft.
    root.stores.chat.getState().setActiveSession(sessionId);
  }
  /** Principal/auth boundaries drop all volatile evidence and old callback identities. */
  function clearPrivateDialogue() {
    unassignedWorkOwners.length = 0;
    entryLifetime++;
    generation++;
    paused = false;
    setConsent(false, "idle");
    ready = false;
    requested = false;
    openingId = undefined;
    // Retire the source before cutting playback: no old identity is sent on a new principal socket.
    state.setState({ active: false, profile: null });
    syncWakeLock();
    clearTimers();
    resetRecovery();
    stopMic();
    playback.cut();
    unsavedOverflow = false;
    storageFailedScope = undefined;
    storageFailureCode = undefined;
    dialogueReads.clear();
    requests.clear();
    contextualWork.clear();
    restoredRequests.clear();
    agreedDisclosure = undefined;
    agreedEntry = undefined;
    permissions.clear();
    localTones.clear();
    fragments.clear();
    capturedInputs.clear();
    retiredInputs.clear();
    manualReview.clear();
    incompleteReview.clear();
    unassignedThrough = -1;
    seenRecognition.clear();
    lastInput = undefined;
    utterance = null;
    draftId = null;
    draftOrigin = null;
    savedVoice = "";
    advertisedProfile = null;
    startedService = null;
    state.setState({
      active: false,
      token: generation,
      profile: null,
      conversationProfile: null,
      conversationProfiles: [],
      liveDefault: null,
      serviceChoice: null,
      voiceDraft: null,
      dialogue: {},
      dialogueRestoredThrough: {},
      dialogueNotice: "",
      work: {},
      outputs: [],
      unassigned: [],
      recognition: [],
      unassignedWork: 0,
      available: false,
    });
    if (root.stores.voice.getState().mode === "conversation")
      root.stores.voice.getState().setMode("idle");
  }
  let inputFormat: Extract<ConversationWireEvent, { kind: "ready" }>["input"] | undefined;
  /**
   * Every inbound frame, before the chat routing: rewrites, observations and
   * the frames voice consumes beside the map. The frames this client owns
   * outright go through the handler map to {@link receive} instead (#3389).
   */
  function frame(message: ConsumerServerMessage): ConsumerServerMessage | null {
    // Preserve only exact fixed admission copy; request identity does not make diagnostics safe.
    if (
      message.type === "error" &&
      message.code === "SESSION_LOAD_ERROR" &&
      ![
        "The host cannot verify this conversation. No work was started; your draft is kept.",
        "The host could not verify this conversation. No work was started; your draft is kept.",
        "The host could not load this conversation. No work was started; your draft is kept.",
      ].includes(message.message)
    )
      message = {
        ...message,
        message: "Unable to load conversation history. Try again; your draft is kept.",
      };
    permissions.frame(message);
    if (message.type === "server_hello") {
      if (dialoguePrincipalKey !== undefined && dialoguePrincipalKey !== message.principalKey)
        clearPrivateDialogue();
      dialoguePrincipalKey = message.principalKey;
      durableAvailable = message.capabilities?.sessionDialogue === true;
      state.setState({ durableAvailable });
    }
    if (message.type === "session_info") loadDialogue(message.sessionId);
    if (
      message.type === "error" &&
      message.requestId &&
      dialogueReads.has(message.requestId) &&
      (message.code === "SESSION_NOT_FOUND" || message.code === "SESSION_LOAD_ERROR")
    ) {
      const read = dialogueReads.get(message.requestId)!;
      dialogueReads.delete(message.requestId);
      state.setState((current) => ({
        dialogue: Object.fromEntries(
          Object.entries(current.dialogue).filter(([key]) => key !== read.key),
        ),
        dialogueRestoredThrough: Object.fromEntries(
          Object.entries(current.dialogueRestoredThrough).filter(([key]) => key !== read.key),
        ),
      }));
      // This is a failed read, not a task or provider-opening rejection. The
      // ordinary restoration path owns its readable failure and keeps drafts.
      return { ...message, requestId: undefined };
    }
    if (
      message.type === "error" &&
      (message.code === "DIALOGUE_UNAVAILABLE" ||
        message.code === "DIALOGUE_STORAGE" ||
        message.code === "DIALOGUE_PENDING_PRESSURE" ||
        message.code === "DIALOGUE_INDETERMINATE")
    ) {
      if (message.requestId) dialogueReads.delete(message.requestId);
      if (
        (message.code === "DIALOGUE_STORAGE" ||
          message.code === "DIALOGUE_PENDING_PRESSURE" ||
          message.code === "DIALOGUE_INDETERMINATE") &&
        state.getState().active &&
        (message.historyOwnerId
          ? message.historyOwnerId === scope()?.historyOwnerId
          : !message.sessionId || message.sessionId === state.getState().sessionId)
      ) {
        // Stop new capture/automation, not the already observed current-epoch tail.
        // The host closes the epoch after these callbacks drain. Ready and all
        // identity/disclosure fences remain intact until that ordinary close.
        stopForStorageFailure(message.code);
      }
      if (!unsavedOverflow) state.setState({ dialogueNotice: dialogueDiagnostic(message.code) });
      return null;
    }
    if (message.type === "live_settings") {
      // A saved default changed (#3616). The next Start uses it; a running
      // entry keeps the service it started with.
      state.setState({
        conversationProfiles: message.conversationProfiles,
        liveDefault: message.liveDefault,
      });
      applyLiveProfile();
      return null;
    }
    if (message.type === "server_hello") {
      advertisedProfile = message.conversationProfile ?? null;
      const roster =
        message.conversationProfiles && message.liveDefault ? message.conversationProfiles : [];
      const live =
        message.capabilities?.liveConversation === true &&
        message.capabilities?.conversationPause === true;
      state.setState({
        conversationProfiles: roster,
        liveDefault: roster.length ? message.liveDefault! : null,
        livePersona: message.livePersona ?? null,
      });
      const profile = liveProfile();
      // With a roster, a host whose Start needs a pick is still available: the pick comes first.
      state.setState({
        conversationProfile: profile,
        available: live && (!!profile || roster.length > 0),
      });
      if (state.getState().active) {
        if (profile && !requireCurrentDisclosure()) startEpoch();
        // A pick still to be made before Start is not a missing disclosure (#3616).
        else if (!profile && (startedService !== null || !roster.length)) {
          agreedEntry = undefined;
          entryLifetime++;
          pause(false, true);
          state.setState({
            disclosureOpen: true,
            notice: "Voice is unavailable until this host supplies its disclosure.",
          });
        }
      }
    }
    if (message.type === "session_info" && message.requestId) {
      const binding = contextualWork.get(message.requestId);
      const work = binding?.work;
      // The bridge broadcasts identity before the work receipt names the session.
      // Match both host request and turn; unrelated or stale frames cannot bind.
      if (
        binding &&
        work?.turnId &&
        work.turnId === (message as ServerMessage & { turnId?: string }).turnId &&
        canBindNotice(binding, message.sessionId) &&
        (!work.sessionId || work.sessionId === message.sessionId)
      ) {
        // A known task may acquire its session after Leave. Bind only its
        // provisional notice; the visible chat still follows the active guards.
        moveUnassignedWork(
          binding.noticeOwner,
          message.sessionId,
          work.conversationId,
          binding.draftOrigin,
        );
        binding.work = { ...work, sessionId: message.sessionId };
        adoptContextualSession(work, message.sessionId);
      }
    }
    if (message.type === "session_info" && message.requestId && requests.has(message.requestId)) {
      const request = requests.get(message.requestId)!;
      if (!canBindNotice(request, message.sessionId)) return null;
      if (request.composerDraftId && request.sessionId === null)
        root.stores.drafts
          .getState()
          .associateVoice(request.composerDraftId, message.sessionId, message.requestId);
      moveUnassignedWork(
        request.noticeOwner,
        message.sessionId,
        request.conversationId,
        request.draftOrigin,
      );
      if (
        state.getState().active &&
        scope()?.conversationId === request.conversationId &&
        scope()?.epoch === request.epoch &&
        state.getState().sessionId === request.sessionId
      ) {
        state.setState({
          sessionId: message.sessionId,
          recognition: state
            .getState()
            .recognition.map((f) =>
              f.conversationId === request.conversationId && f.sessionId === null
                ? { ...f, sessionId: message.sessionId }
                : f,
            ),
          outputs: state
            .getState()
            .outputs.map((output) =>
              output.conversationId === request.conversationId && output.sessionId === null
                ? outputInSession(output, message.sessionId)
                : output,
            ),
        });
      }
      return request.draftCorrelation ? { ...message, draftId: request.draftCorrelation } : message;
    }
    const openingRejected =
      message.type === "error" &&
      !!openingId &&
      message.requestId === openingId &&
      !message.turnId &&
      !message.failure &&
      (message.code === "SESSION_NOT_FOUND" ||
        message.code === "SESSION_LOAD_ERROR" ||
        message.code.startsWith("CONVERSATION_"));
    if (openingRejected && (!state.getState().active || openingEntry !== entryLifetime)) {
      // Settle the request that owns this rejection even after selection/entry
      // changed. It never opened a provider and cannot retire the new entry.
      openingId = undefined;
      requested = false;
      if (state.getState().active) queueMicrotask(startEpoch);
      return null;
    }
    if (
      message.type === "error" &&
      (!message.requestId || message.requestId === openingId) &&
      !message.turnId &&
      !message.failure &&
      (message.code === "SESSION_NOT_FOUND" ||
        (message.code === "SESSION_LOAD_ERROR" && openingId !== undefined)) &&
      message.sessionId === state.getState().sessionId
    ) {
      // A history read and provider opening can overlap. Only the opening's
      // own rejection consumes its request; otherwise keep the token so a late
      // provider response is stopped by the retired-entry path below.
      if (openingRejected) openingId = undefined;
      leave();
      state.setState({ profile: null, notice: message.message });
      // Opening correlation is not a backend task request. Let ordinary chat
      // restoration handle the selected chat failure after consuming it here.
      return openingRejected ? { ...message, requestId: undefined } : message;
    }
    if (message.type === "error" && message.code.startsWith("CONVERSATION_")) {
      if (message.requestId && message.requestId !== openingId) return null;
      openingId = undefined;
      pause(true, true, false);
      // A refused first Start opened nothing (#3698): the Start card may pick
      // a service or persona again before the next explicit Start.
      if (!state.getState().profile) {
        startedService = null;
        agreedEntry = undefined;
        syncWakeLock();
      }
      state.setState({
        notice: message.message,
        ...(message.code === "CONVERSATION_UNKNOWN" ? { profile: null } : {}),
        // The host just sent the current persona; a choice made against the old revision is void.
        ...(message.code === "CONVERSATION_PERSONA_CHANGED" ? { personaChoice: null } : {}),
      });
      return null;
    }
    if (message.type === "live_persona") {
      // Takes effect at the next new conversation's Start, never mid-conversation.
      state.setState({ livePersona: message.livePersona });
    }
    return message;
  }
  function dialogueHistory(message: Extract<ConversationFrame, { type: "dialogue_history" }>) {
    const read = message.requestId ? dialogueReads.get(message.requestId) : undefined;
    if (message.requestId && !read) return;
    if (message.requestId) dialogueReads.delete(message.requestId);
    const key = message.sessionId ?? read?.key ?? `dialogue:${message.ownerId}`;
    // Native reads cannot change target. Owner-addressed reads may return
    // the host's canonical owner after a merge; the request pins the source.
    if (read && !read.ownerId && key !== read.key) return;
    const previousPage =
      state.getState().dialogue[key] ??
      Object.values(state.getState().dialogue).find((p) => p.ownerId === message.ownerId);
    if (previousPage && previousPage.generation !== message.generation && !read) return;
    if (!message.sessionId) root.stores.chat.getState().setHistoryOwner(key, message.ownerId);
    const selected = root.stores.chat.getState().activeSessionId;
    if (
      message.sessionId &&
      selected &&
      historyOwnerFor(selected) &&
      state.getState().dialogue[selected]?.ownerId === message.ownerId
    ) {
      const oldBuffer = root.stores.chat.getState().buffers[selected];
      if (state.getState().sessionId === selected) state.setState({ sessionId: message.sessionId });
      if (oldBuffer) root.stores.chat.getState().setMessages(message.sessionId, oldBuffer.messages);
      root.stores.chat.getState().setActiveSession(message.sessionId);
    }

    if (read?.ownerId && message.sessionId && selected === read.key) {
      root.stores.chat.getState().setActiveSession(message.sessionId);
      send({ type: "session_resume", sessionId: message.sessionId });
    }
    if (read?.ownerId && !message.sessionId) {
      root.stores.chat.getState().setMessages(read.key, []);
      root.stores.chat.getState().noteHistoryLoaded(read.key);
      // There is deliberately no backend transcript or synthetic turn.
    }
    let refreshCursor = false;
    state.setState((current) => {
      const old =
        current.dialogue[key] ??
        Object.values(current.dialogue).find((p) => p.ownerId === message.ownerId);
      if (old && old.generation !== message.generation && !read) return current;
      const merged = new Map<number, DialogueRecord>();
      // A new snapshot replaces old pages, retaining a live tail above H.
      if (old && old.generation === message.generation)
        for (const r of old.records)
          if (!read || read.older || r.sequence > message.through) merged.set(r.sequence, r);
      for (const r of message.records) merged.set(r.sequence, r);
      let records = [...merged.values()].sort((a, b) => a.sequence - b.sequence);
      const overflow = records.length > 2000;
      if (overflow && !read) refreshCursor = true;
      if (overflow) records = read?.older ? records.slice(0, 2000) : records.slice(-2000);
      const page = {
        ...message,
        through: Math.max(
          old?.generation === message.generation ? old.through : 0,
          message.through,
        ),
        records,
        before: read ? message.before : old?.before,
        cursor: read ? message.cursor : old?.cursor,
        ...(overflow && !read?.older ? { before: message.before ?? old?.before } : {}),
      };
      const entries = Object.entries({ ...current.dialogue, [key]: page })
        .filter(([k, p]) => k === key || (k !== read?.key && p.ownerId !== message.ownerId))
        .slice(-8);
      return {
        dialogue: Object.fromEntries(entries),
        dialogueRestoredThrough: Object.fromEntries(
          entries.map(([k]) => [
            k,
            k === key && read ? message.through : (current.dialogueRestoredThrough[k] ?? -1),
          ]),
        ),
        dialogueNotice: unsavedOverflow
          ? current.dialogueNotice
          : message.coverage === "partial"
            ? "Voice history may be incomplete."
            : "",
      };
    });
    const retained = state.getState().dialogue[key];
    if (
      message.sessionId &&
      retained?.ownerId === message.ownerId &&
      retained.generation === message.generation
    ) {
      // Exact correlated owner reads authorize O -> canonical C/session S.
      // Native reads and unsolicited current-generation updates authorize
      // only aliases already known to have the returned owner.
      const sourceOwner = read?.ownerId ?? message.ownerId;
      for (const from of new Set(unassignedWorkOwners.map((owner) => owner.sessionId))) {
        if (from && ((read?.ownerId && from === read.key) || historyOwnerFor(from) === sourceOwner))
          moveUnassignedWork(from, message.sessionId);
      }
    }
    if (refreshCursor) queueMicrotask(() => loadDialogue(key));
  }
  /** The live conversation's own frames, routed here by the handler map (#3389). */
  function conversation(
    message: Exclude<ConversationFrame, { type: "dialogue_history" | "tool_resolution" }>,
  ) {
    const s = state.getState();
    if (
      (message.type === "conversation_opened" || message.type === "conversation_closed") &&
      openingId &&
      message.requestId === openingId
    ) {
      // A duplicate/foreign response cannot consume the valid pending request.
      if (
        s.active &&
        openingEntry === entryLifetime &&
        s.profile &&
        (message.conversationId !== s.profile.conversationId || message.epoch <= s.profile.epoch)
      )
        return;
      openingId = undefined;
      if (!s.active || openingEntry !== entryLifetime) {
        requested = false;
        send({ type: "conversation_stop", conversationId: message.conversationId });
        if (s.active) queueMicrotask(startEpoch);
        return;
      }
      if (message.type === "conversation_closed") {
        closedNotice = closeDiagnostic(message.reason, message);
        send({ type: "conversation_stop", conversationId: message.conversationId });
        pause(true, true, false);
        return;
      }
    } else if (message.type === "conversation_opened") return;
    if (message.type === "conversation_work") {
      const p = scope();
      const request = requests.get(message.requestId);
      const ownRequest =
        request?.conversationId === message.conversationId && request.epoch === message.epoch;
      if (
        p?.conversationId !== message.conversationId &&
        !ownRequest &&
        !contextualWork.has(message.requestId)
      )
        return;
      const contextual = retainContextualWork(message);
      if (contextual === false) return;
      if (contextual && message.turnId && message.sessionId)
        moveUnassignedWork(
          contextual.noticeOwner,
          message.sessionId,
          message.conversationId,
          contextual.draftOrigin,
        );
      const neverStarted =
        message.state === "refused" ||
        (!message.turnId && (message.state === "cancelled" || message.state === "error"));
      if (
        ownRequest &&
        neverStarted &&
        request.composerDraftId &&
        !restoredRequests.has(message.requestId)
      ) {
        restoredRequests.add(message.requestId);
        const drafts = root.stores.drafts.getState();
        const id = drafts.resolveId(request.composerDraftId);
        const old = drafts.drafts[id]?.text ?? "";
        drafts.edit(id, request.sessionId, {
          text: [old, request.text].filter(Boolean).join("\n\n"),
        });
      }
      if (message.state === "refused" || message.state === "cancelled" || message.state === "error")
        root.stores.followUp.getState().dropLocal(message.requestId);
      if (s.active && p?.conversationId === message.conversationId) {
        if (message.sessionId) adoptContextualSession(message, message.sessionId);
        const work = Object.fromEntries(
          Object.entries({ ...s.work, [message.requestId]: message }).slice(-128),
        );
        state.setState({ work });
        if (resync > 0) resync--;
        refresh();
        if (consent) void capture();
      }
      return;
    }
    if (!s.active) return;
    if (message.type === "conversation_opened") {
      if (
        !requested ||
        (s.profile &&
          (s.profile.conversationId !== message.conversationId || message.epoch <= s.profile.epoch))
      )
        return;
      clearClosedNotice();
      generation++;
      state.setState({ token: generation });
      stopMic();
      resetRecovery();
      playback.dispose();
      playback = makePlayback();
      fragments.clear();
      unassignedThrough = -1;
      seenRecognition.clear();
      retiredInputs.clear();
      capturedInputs.clear();
      manualReview.clear();
      incompleteReview.clear();
      lastInput = undefined;
      const disclosureMismatch =
        agreedEntry !== entryLifetime ||
        agreedDisclosure !== disclosureKey(message, message.agentProviderId ?? entryProfileId);
      state.setState({
        profile: message,
        connection: "Connected",
        text: "",
        interaction: "Listening",
        disclosureOpen: disclosureMismatch,
      });
      if (disclosureMismatch) setConsent(false);
      else paused = false;
      syncWakeLock();
      resync = message.resync.work + message.resync.outputs;
      ready = false;
      if (consent) void capture();
      return;
    }
    const p = scope();
    if (!p || !("conversationId" in message) || message.conversationId !== p.conversationId) return;
    if (message.type === "conversation_output") {
      updateOutput(message.epoch, message.outputId, message, true);
      if (resync > 0) resync--;
      refresh();
      if (consent) void capture();
      return;
    }
    if (!("epoch" in message) || message.epoch !== p.epoch) return;
    if (message.type === "conversation_closed") {
      // An old epoch can close after explicit Resume has already requested
      // its replacement. The opening's own closed response is handled above;
      // this receipt must not retire the replacement request or its consent.
      if (openingId && requested) return;
      requested = false;
      if (message.reason === "stopped") {
        suspend();
        startEpoch();
      } else if (message.reason === "disconnected" || message.reason === "provider_closed") {
        closedNotice = closeDiagnostic(message.reason, message);
        suspend();
        startEpoch();
      } else {
        closedNotice = closeDiagnostic(message.reason, message);
        pause(true);
      }
      return;
    }
    if (message.type !== "conversation_event") return;
    const event = message.event;
    if (event.kind === "ready") {
      inputFormat = event.input;
      ready = true;
      refresh();
      if (consent) void capture();
      return;
    }
    if (!ready) return;
    if (message.retention === "unsaved") {
      stopForStorageFailure();
      if (event.kind === "unassigned_input_fragment") retainRecognition(event, true);
      else if (
        event.kind === "input_fragment" &&
        capturedInputs.has(event.utteranceId) &&
        !retiredInputs.has(event.utteranceId)
      )
        retainRecognition(event, true);
      else if (event.kind === "output_transcript" && retainUnsaved(event.text)) {
        const old = state
          .getState()
          .outputs.find(
            (o) =>
              o.conversationId === p.conversationId &&
              o.epoch === p.epoch &&
              o.outputId === event.outputId,
          );
        updateOutput(p.epoch, event.outputId, {
          unsavedGenerated: (old?.unsavedGenerated ?? "") + event.text,
          unsavedFragments: (old?.unsavedFragments ?? 0) + 1,
        });
      }
      // Historical failure evidence never enters review, permissions, tasks or playback.
      return;
    }
    if (storageFailedScope === liveScopeKey()) return;
    if (event.kind === "unassigned_input_fragment") {
      if (!retainRecognition(event)) return;
      const retained = state.getState().unassigned;
      if (
        retained.some(
          (f) =>
            f.conversationId === p.conversationId &&
            f.epoch === p.epoch &&
            !f.utteranceId &&
            f.sequence === event.sequence,
        )
      )
        return;
      // Review context is separate from exact archived recognition. Never merge
      // approximate session intervals into captured utterances.
      const fragment = {
        sessionId: s.sessionId,
        conversationId: p.conversationId,
        epoch: p.epoch,
        taskContext: p.capabilities.contextualTasks === "supported",
        ...event,
      };
      if (fragment.taskContext) {
        retainContext(fragment);
        return;
      }
      // Earlier contextual discussion has its own bound and is never review text.
      const unassigned = [...retained.filter((f) => !f.taskContext), fragment];
      let reviewChars = unassigned.reduce((n, f) => n + f.text.length, 0),
        trimmed = false;
      while (
        unassigned.length > CONVERSATION_LIMITS.maxFragmentsPerUtterance ||
        reviewChars > CONVERSATION_LIMITS.maxUtteranceChars
      ) {
        reviewChars -= unassigned.shift()!.text.length;
        trimmed = true;
      }
      state.setState({
        unassigned: [...retained.filter((f) => f.taskContext), ...unassigned],
        ...(trimmed ? { notice: REVIEW_TRIMMED_NOTICE } : {}),
      });
      return;
    }
    if (event.kind === "unassigned_delegation") {
      const ownerDraft = s.sessionId === null ? draftOrigin : null;
      const owner = unassignedWorkOwners.find(
        (item) =>
          item.conversationId === p.conversationId &&
          item.sessionId === s.sessionId &&
          item.draftOrigin === ownerDraft,
      );
      if (owner) owner.count++;
      else
        unassignedWorkOwners.push({
          conversationId: p.conversationId,
          sessionId: s.sessionId,
          draftOrigin: ownerDraft,
          count: 1,
        });
      while (unassignedWorkOwners.length > CONVERSATION_LIMITS.maxFragmentsPerUtterance)
        unassignedWorkOwners.shift();
      refreshUnassignedWork();
      return;
    }
    if (event.kind === "input_fragment") {
      if (!capturedInputs.has(event.utteranceId) || retiredInputs.has(event.utteranceId)) return;
      // Display deduplication must not intercept the existing permission or
      // manual-review path, including its attribution/finality validation.
      const newRecognition = retainRecognition(event);
      if (permissions.input(event)) {
        retiredInputs.add(event.utteranceId);
        fragments.delete(event.utteranceId);
        lastInput = undefined;
        state.setState({
          text: [...fragments.values()]
            .flatMap((items) => [...items.values()].map((f) => f.text))
            .join(" ")
            .trim(),
        });
        saveDraft();
        refresh();
        return;
      }
      if (p.capabilities.contextualTasks === "supported") {
        if (!newRecognition) return;
        // Bounded ephemeral context, never a manual-review draft or grant.
        retainContext({
          sessionId: s.sessionId,
          conversationId: p.conversationId,
          epoch: p.epoch,
          taskContext: true,
          utteranceId: event.utteranceId,
          sequence: event.sequence,
          text: event.text,
          timing: { kind: "unavailable" },
          finalization: event.finalization === "final" ? "final" : "unknown",
        });
        return;
      }
      const items = fragments.get(event.utteranceId) ?? new Map();
      if (event.certainty !== "known" || event.origin !== "user" || (event.confidence ?? 0) < 0.9)
        manualReview.add(event.utteranceId);
      finalAfterSpeech = event.finalization === "final";
      items.set(event.sequence, event);
      fragments.set(event.utteranceId, items);
      lastInput = event;
      let reviewChars = [...fragments.values()].reduce(
        (n, f) => n + [...f.values()].reduce((sum, item) => sum + item.text.length + 1, 0),
        0,
      );
      while (
        items.size > CONVERSATION_LIMITS.maxFragmentsPerUtterance ||
        reviewChars > p.limits.maxCommitChars
      ) {
        const oldest = Math.min(...items.keys());
        const removed = items.get(oldest);
        if (!removed) break;
        reviewChars -= removed.text.length + 1;
        items.delete(oldest);
        incompleteReview.add(event.utteranceId);
        manualReview.add(event.utteranceId);
      }
      const text = [...fragments.values()]
        .flatMap((f) => [...f.values()].sort((a, b) => a.sequence - b.sequence).map((f) => f.text))
        .join(" ")
        .trim();
      state.setState({
        text,
        notice:
          event.certainty === "unknown" || event.origin !== "user" ? UNCLEAR_NOTICE : s.notice,
      });
      if (reviewIsIncomplete()) {
        removeSavedDraft();
        clearTimeout(hold);
        hold = undefined;
        state.setState({ notice: REVIEW_BOUNDED_NOTICE });
        refresh();
        return;
      }
      saveDraft();
      maybeHold(generation);
      refresh();
    } else if (event.kind === "output_transcript") {
      const old = state
        .getState()
        .outputs.find(
          (output) =>
            output.conversationId === p.conversationId &&
            output.epoch === p.epoch &&
            output.outputId === event.outputId,
        );
      updateOutput(p.epoch, event.outputId, {
        generated: ((old?.generated ?? "") + event.text).slice(0, p.limits.maxGeneratedChars),
      });
    } else if (event.kind === "audio") {
      try {
        const pcm = base64ToBytes(event.pcm);
        if (
          state.getState().disclosureOpen ||
          (typeof document !== "undefined" && document.hidden)
        ) {
          updateOutput(p.epoch, event.outputId, { playback: "unknown" });
          return;
        }
        if (recovery.phase !== "audible") {
          recovery.observe(pcm, performance.now());
          updateOutput(p.epoch, event.outputId, { playback: "unknown" });
          // Poll before the next event; never enqueue a suppressed chunk.
          return;
        }
        playback.enqueue(event.outputId, pcm, event.format);
      } catch {
        pause(true);
      }
    } else if (event.kind === "interrupted") {
      suppressOutput(!!mic && !ended && !!utterance);
      refresh();
    }
  }
  /**
   * The frames this client owns, from their handler-map entries (#3389). The
   * map is their only router: `frame` passes them through unchanged.
   */
  function receive(message: ConversationFrame) {
    if (message.type === "dialogue_history") dialogueHistory(message);
    else if (message.type === "tool_resolution") permissions.resolution(message);
    else conversation(message);
  }
  const unwatchChat = root.stores.chat.subscribe((next, previous) => {
    if (state.getState().active) {
      if (
        next.activeSessionId !== previous.activeSessionId &&
        next.activeSessionId !== state.getState().sessionId
      )
        leave();
      else refresh();
    }
    if (next.activeSessionId !== previous.activeSessionId) refreshUnassignedWork();
  });
  const unwatchDrafts = root.stores.drafts.subscribe((next, previous) => {
    // Ordinary composer sends are accepted by the draft client after inbound
    // validation. Observe that exact receipt before it consumes/rotates the
    // draft, independently of current selection or removable device aliases.
    if (next.sends !== previous.sends)
      for (const receipt of Object.values(next.sends)) {
        if (
          receipt.state !== "accepted" ||
          previous.sends[receipt.requestId]?.state === "accepted" ||
          !receipt.acceptedSessionId
        )
          continue;
        if (receipt.sessionId !== null && !historyOwnerFor(receipt.sessionId)) continue;
        const origin = next.originOf(next.sendDraftId(receipt.requestId) ?? receipt.draftId);
        moveUnassignedWork(receipt.sessionId, receipt.acceptedSessionId, undefined, origin);
      }
    refreshUnassignedWork();
  });
  const unwatchProvider = root.stores.provider.subscribe(() => {
    requireCurrentDisclosure();
  });
  const unwatchConnection = root.stores.connection.subscribe((next, previous) => {
    if (next.wsStatus !== previous.wsStatus && next.wsStatus !== "connected") {
      dialogueReads.clear();
      advertisedProfile = null;
      state.setState({
        conversationProfile: null,
        conversationProfiles: [],
        liveDefault: null,
        available: false,
      });
    }
    if (!state.getState().active || next.wsStatus === previous.wsStatus) return;
    if (next.wsStatus !== "connected") suspend();
    else {
      state.setState({ connection: "Reconnecting" });
      startEpoch();
      announce(consent ? "Reconnected. Restoring listening." : "Reconnected. Microphone off.");
    }
  });
  const hidden = () => {
    if (!state.getState().active) return;
    if (document.hidden) {
      // Visibility is local unavailability, not a broken provider connection.
      // End the current capture interval, retain the epoch/context and consent.
      if (ready && mic) endpoint(generation);
      clearTimers();
      resetRecovery();
      generation++;
      state.setState({ token: generation });
      stopMic();
      saveDraft();
      playback.flush();
      playback.quiet(false);
      if (!closedNotice)
        state.setState({
          notice: "Voice is paused while this page is hidden. Microphone intent is unchanged.",
        });
    } else if (!requested) startEpoch();
    else if (consent) void capture();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", hidden);
  const unwatchAuth = root.authLock.registerStop(async () => {
    leave();
    clearPrivateDialogue();
  });
  return {
    loadDialogue,
    historyOwnerFor,
    state,
    frame,
    receive,
    permissions,
    attachControls() {
      controlOwners++;
      let attached = true;
      return () => {
        if (!attached) return;
        attached = false;
        controlOwners--;
        queueMicrotask(() => {
          if (!controlOwners) leave();
        });
      };
    },
    recoverOutput() {
      if (
        !state.getState().active ||
        !ready ||
        state.getState().disclosureOpen ||
        recovery.phase !== "muted"
      )
        return;
      resetRecovery();
      playback.flush();
      playback.quiet(true);
      state.setState({
        notice: "Reply audio recovered manually; delayed interrupted audio may still play.",
      });
    },
    enter() {
      if (
        disposed ||
        !state.getState().available ||
        state.getState().active ||
        root.stores.voice.getState().mode !== "idle" ||
        root.stores.voice.getState().local !== "idle"
      )
        return;
      const sessionId = root.stores.chat.getState().activeSessionId;
      if (state.getState().unassigned.some((f) => !f.taskContext && f.sessionId !== sessionId)) {
        state.setState({ notice: "Return to the previous chat to review its recognized speech." });
        return;
      }
      draftId = root.stores.drafts.getState().idFor(sessionId);
      savedVoice = "";
      draftOrigin = root.stores.drafts.getState().originOf(draftId);
      const providers = root.stores.provider.getState();
      const agentProviderId = providers.available.some(
        (provider) => provider.id === providers.selectedId,
      )
        ? providers.selectedId
        : null;
      entryLifetime++;
      entryProfileId = providers.pinnedId ?? agentProviderId;
      startedService = null;
      state.setState({ serviceChoice: null, personaChoice: null });
      state.setState({
        active: true,
        sessionId,
        agentProviderId,
        recognition: state
          .getState()
          .recognition.filter((f) => !f.contextual || f.sessionId === sessionId),
        unassigned: state
          .getState()
          .unassigned.filter((f) => !f.taskContext || f.sessionId === sessionId),
        profile: null,
        work: {},
        connection: "Connecting",
        disclosureOpen: true,
        text: "",
        notice: "",
        interaction: "Listening",
      });
      // A new entry needs Start even when the service matches the last visit.
      agreedDisclosure = undefined;
      applyLiveProfile();
      root.stores.voice.getState().setMode("conversation");
      agreedEntry = undefined;
      paused = false;
      setConsent(false, "idle");
      permissions.refresh();
    },
    start() {
      const profile = applyLiveProfile();
      if (
        !state.getState().active ||
        !profile ||
        (typeof document !== "undefined" && document.hidden) ||
        root.stores.connection.getState().wsStatus !== "connected"
      )
        return;
      // The service is fixed for this entry from here, whatever is saved later.
      if (state.getState().conversationProfiles.length) startedService = profile.providerId;
      agreedDisclosure = disclosureKey(profile);
      agreedPersona = personaKey();
      agreedEntry = entryLifetime;
      paused = false;
      state.setState({ disclosureOpen: false });
      setConsent(true);
      startEpoch();
      void capture();
    },
    details() {
      state.setState({ disclosureOpen: true });
      syncWakeLock();
    },
    /**
     * The one-time service pick before Start (#3616 L1/L2): Change when
     * several services are usable, or the explicit pick a missing default
     * requires. It applies to this entry's Start only and is never saved;
     * `null` returns to the effective service. Ignored once Start was agreed,
     * and for an id the host does not register.
     */
    chooseService(providerId: string | null) {
      const s = state.getState();
      if (!s.active || startedService !== null || agreedEntry === entryLifetime) return;
      if (providerId !== null && !s.conversationProfiles.some((p) => p.providerId === providerId))
        return;
      state.setState({ serviceChoice: providerId });
      applyLiveProfile();
    },
    /**
     * The persona this entry's Start sends (#3698), chosen on the Start card.
     * It never saves anything itself; `null` returns to the saved persona.
     * Ignored once Start was agreed. The host still refuses a ref whose
     * revision is no longer current, so nothing stale can open.
     */
    choosePersona(ref: ConversationPersonaRef | null) {
      const s = state.getState();
      if (!s.active || startedService !== null || agreedEntry === entryLifetime) return;
      state.setState({
        personaChoice: ref && {
          id: ref.id,
          revision: ref.revision,
          ...(ref.voice === "default" ? { voice: "default" as const } : {}),
        },
      });
    },
    resume() {
      if (state.getState().disclosureOpen) return;
      paused = false;
      setConsent(true);
      if (!ready) startEpoch();
      void capture();
    },
    mute() {
      setConsent(false, "muted");
      if (ready && mic) endpoint(generation);
      clearTimers();
      stopMic();
      state.setState({ notice: MUTED_NOTICE });
      playback.quiet(true);
      permissions.refresh();
      announce("Microphone off");
    },
    commit,
    reviewUnassigned() {
      const s = state.getState();
      const selected = s.unassigned.filter(
        (f) => !f.taskContext && f.sessionId === root.stores.chat.getState().activeSessionId,
      );
      if (!selected.length) return false;
      // One explicit transfer, with no send. Existing draft and review text
      // remain intact; the existing voice review path preserves provenance.
      const text = selected.map((f) => f.text).join("");
      leave();
      const voice = root.stores.voice.getState();
      voice.setReviewText([voice.reviewText, text].filter(Boolean).join("\n\n"));
      // Moving recognition does not resolve a work request with unknown association.
      state.setState({
        unassigned: s.unassigned.filter((f) => !selected.includes(f)),
        recognition: state
          .getState()
          .recognition.map((f) =>
            !f.contextual &&
            selected.some(
              (r) =>
                r.conversationId === f.conversationId &&
                r.epoch === f.epoch &&
                r.sequence === f.sequence &&
                (f.kind === "input_fragment" ? r.utteranceId === f.utteranceId : !r.utteranceId),
            )
              ? { ...f, text: "", moved: true as const }
              : f,
          ),
      });
      return true;
    },
    discard() {
      if (ready && mic) endpoint(generation);
      clearTimers();
      // Replay retirement spans the epoch; deletion owns only this draft.
      // Earlier submitted/consumed input must keep its retained display evidence.
      const discardedInputs = new Set(fragments.keys());
      for (const id of discardedInputs) retiredInputs.add(id);
      removeSavedDraft();
      fragments.clear();
      lastInput = undefined;
      state.setState((s) => ({
        text: "",
        recognition: s.recognition.filter(
          (f) => f.kind !== "input_fragment" || !discardedInputs.has(f.utteranceId),
        ),
      }));
      refresh();
    },
    stopReply,
    leave,
    /** Display-only meter readings: the newest microphone block and what plays now. */
    levels: () => ({ input: mic ? inputLevel : 0, output: playback.level() }),
    dispose() {
      leave();
      disposed = true;
      wakeLock.release();
      unwatchChat();
      unwatchDrafts();
      unwatchProvider();
      unwatchConnection();
      unwatchAuth();
      playback.dispose();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", hidden);
      requests.clear();
      contextualWork.clear();
      unassignedWorkOwners.length = 0;
    },
  };
}
