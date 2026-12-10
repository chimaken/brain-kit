import { followDraftTarget } from "./draft-target.js";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { AttachmentFile, SharedFileMeta } from "@schlessera/brain-ui-sdk/protocol";
import { attachmentFileSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainStores } from "../stores/create-stores.js";
import {
  hasContent,
  holdsSnapshots,
  type ComposerDraft,
  type DraftFile,
  type LocalDraft,
} from "../stores/draft-state.js";
import { mintDraftId } from "./drafts.js";
import type { PendingAttachment } from "./image-attachments.js";
import {
  PartitionRefusedError,
  accountPartition,
  type LocalPartitions,
  type PartitionHandle,
  type PartitionWrite,
} from "./local-partitions.js";

/**
 * The work context, kept on this device in the signed-in account's
 * partition (#1014): every draft's text and images, the voice review text,
 * the uploaded tracks the view holds (by reference), the selection, the
 * focused element and where the transcript was read.
 *
 * It is written a moment after each change, and at once by
 * {@link LocalWork.snapshotNow}, which resolves only after the write has
 * committed. After an authenticated boot as the same account it is put
 * back: the drafts, the review text, the selection and focus, then the
 * transcript's place. Another account restores nothing from it, and this
 * page never writes one account's work into another's partition.
 *
 * Device-local only: never a server save, never on another device, and not
 * protection against someone with access to the device. Staged tracks keep
 * their own lifetime (`tracks in this tab only`, #1112): their references
 * are kept, and a reload does not bring the queue back. An IME composition
 * is not kept; only committed text is.
 */

/** Where the reader was, beyond the drafts themselves. */
interface WorkContext {
  sessionId: string | null;
  draftId: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  /** The focused element's stable id (see {@link stableFocusId}). */
  focusId: string | null;
  /** The first message in view and how far its top sat from the transcript's top. */
  scroll: { anchor: string; offset: number; fingerprint?: string } | null;
  reviewText: string;
  tracks: SharedFileMeta[];
  /** Uploaded references in inactive staged views, kept for warm reauthentication only. */
  stagedTracks?: Array<{ key: string; tracks: SharedFileMeta[] }>;
  /**
   * Composer files still uploading, by the draft they were for (#3155):
   * names only, never bytes. A reload cannot finish them, so it names them.
   */
  uploading?: Array<{ draftId: string; sessionId: string | null; names: string[] }>;
}

/** What a view reports at the moment a snapshot is taken. */
type WorkProbe = () => Partial<Pick<WorkContext, "selectionStart" | "selectionEnd" | "scroll">>;

/** What a restore hands back to the views, each consumed once. */
export interface WorkRestore {
  selection: { draftId: string; start: number; end: number } | null;
  focusId: string | null;
  scroll: { sessionId: string | null; anchor: string; offset: number; fingerprint?: string } | null;
  /**
   * Files that were still uploading when the page closed, per draft
   * (#3155): their chips are gone, and the composer of that draft says so
   * until dismissed. Only after a cold restore; optional for older callers.
   */
  uploads?: Array<{ draftId: string; sessionId: string | null; names: string[] }>;
}

export interface LocalWorkStatus {
  /** The last write failed (quota, private mode, no storage): the composer says so. */
  failed: boolean;
  /** Changes not yet committed. */
  pending: boolean;
}

export interface LocalWork {
  status: StoreApi<LocalWorkStatus>;
  restore: StoreApi<WorkRestore>;
  /** Write everything now. Resolves after the transaction commits; rejects when it could not. */
  snapshotNow(): Promise<void>;
  /** @internal Explicitly open the latest retained other version after keeping current edits. */
  openDeviceVersion(draftId: string, signal?: AbortSignal): Promise<void>;
  /** A view's report of where the reader is; returns its removal. */
  register(probe: WorkProbe): () => void;
  /** @internal Append once, committing the draft and recording receipt together. Never sends. */
  addTranscript(
    id: string,
    text: string,
    draftId: string,
    sessionId: string | null,
  ): Promise<number>;
  /** Something a probe reads changed: write a moment from now. */
  changed(): void;
  /** Resolves once a restore for the held account has finished, if one is under way. */
  restoring(): Promise<void>;
  /** Pause writes and drop the in-memory account payload after the gate unmounts. */
  lock(): void;
  /** @internal Stop scheduling writes and wait for every started write before sign-out clearing. */
  quiesce(): Promise<void>;
  /** Read the saved context only after explicit same-account authentication. */
  resume(): Promise<boolean>;
  dispose(): void;
}

/** A pause after a change before it is written. */
const LOCAL_WRITE_DELAY_MS = 250;
/** The longest a change waits while changes keep coming. */
const LOCAL_WRITE_MAX_DELAY_MS = 2_000;

/**
 * What a transcript message says, in short: a replay rebuilds messages with
 * new ids, so the anchor is a place in the transcript checked against this,
 * and a place that now holds another message is looked for by it.
 */
export function messageFingerprint(m: { role: string; content: string }): string {
  let h = 5381;
  const text = m.content.slice(0, 400);
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${m.role}:${text.length}:${h.toString(36)}`;
}

/** The composer's field, by the attribute the kit gives it; else an element's own id. */
function stableFocusId(el: Element | null): string | null {
  if (!el || el === document.body) return null;
  if (el.matches("textarea[data-composer]")) return "composer";
  const named = el.closest("[data-focus-id]")?.getAttribute("data-focus-id");
  if (named) return `focus:${named}`;
  return el.id ? `id:${el.id}` : null;
}

function findByFocusId(id: string): HTMLElement | null {
  if (id === "composer") return document.querySelector<HTMLElement>("textarea[data-composer]");
  if (id.startsWith("focus:"))
    return document.querySelector<HTMLElement>(`[data-focus-id="${CSS.escape(id.slice(6))}"]`);
  if (id.startsWith("id:")) return document.getElementById(id.slice(3));
  return null;
}

type StoredAttachment = { data: string; mediaType: string; bytes: number; name: string };
type StoredDraft = Omit<LocalDraft, "attachments"> & {
  v: 1;
  deviceRevision?: number;
  attachments: StoredAttachment[];
};
const draftVersion = (value: unknown): number =>
  (value as StoredDraft | undefined)?.deviceRevision ?? 0;
function serializedDraft(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const { deviceRevision: _revision, ...content } = value as StoredDraft;
  return JSON.stringify(content);
}
const sameContent = (a: StoredDraft, b: StoredDraft): boolean =>
  a.sessionId === b.sessionId &&
  a.text === b.text &&
  JSON.stringify(a.attachments) === JSON.stringify(b.attachments) &&
  JSON.stringify(a.files ?? []) === JSON.stringify(b.files ?? []);
type StoredContext = WorkContext & { v: 1 };

const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStrOrNull = (v: unknown): v is string | null => v === null || isStr(v);

/** @internal A kept draft, if it is well formed: what comes out of storage is not trusted. */
export function parseDraft(raw: unknown): LocalDraft | null {
  const r = raw as Partial<StoredDraft> | null;
  if (
    !r ||
    r.v !== 1 ||
    !isStr(r.draftId) ||
    !isStrOrNull(r.sessionId ?? null) ||
    !isStr(r.text) ||
    !isNum(r.editedAt) ||
    !Array.isArray(r.attachments)
  )
    return null;
  const attachments: PendingAttachment[] = [];
  for (const a of r.attachments) {
    if (
      !a ||
      !isStr(a.data) ||
      !isStr(a.mediaType) ||
      !a.mediaType.startsWith("image/") ||
      !isNum(a.bytes) ||
      !isStr(a.name)
    )
      return null;
    attachments.push({
      attachment: {
        data: a.data,
        mediaType: a.mediaType as PendingAttachment["attachment"]["mediaType"],
      },
      previewUrl: `data:${a.mediaType};base64,${a.data}`,
      bytes: a.bytes,
      name: a.name,
    });
  }
  // Originals are host references (#3155). One that does not parse is
  // dropped on its own; the host's copy of the draft still lists it.
  const files: DraftFile[] = [];
  for (const f of Array.isArray(r.files) ? r.files : []) {
    const parsed = f && isStr(f.lineage) ? attachmentFileSchema.safeParse(f.file) : null;
    if (parsed?.success) files.push({ file: parsed.data as AttachmentFile, lineage: f.lineage });
  }
  const h = r.host;
  const host =
    h &&
    isNum(h.revision) &&
    isStrOrNull(h.sessionId ?? null) &&
    isNum(h.updatedAt) &&
    typeof h.clean === "boolean"
      ? {
          revision: h.revision,
          sessionId: h.sessionId ?? null,
          updatedAt: h.updatedAt,
          clean: h.clean,
        }
      : null;
  // A record written before #1214 has neither: it restores as it always did.
  // A malformed bind is dropped on its own, never the whole draft.
  const b = r.bind;
  const bind =
    b && isStr(b.sessionId) && isStr(b.requestId)
      ? { sessionId: b.sessionId, requestId: b.requestId }
      : null;
  return {
    draftId: r.draftId,
    sessionId: r.sessionId ?? null,
    text: r.text,
    attachments,
    ...(files.length ? { files } : {}),
    editedAt: r.editedAt,
    host,
    deviceOnly: r.deviceOnly === true,
    ...(r.deviceConflict &&
    isStr(r.deviceConflict.otherId) &&
    isStrOrNull(r.deviceConflict.sessionId)
      ? { deviceConflict: r.deviceConflict }
      : {}),
    ...(r.uncertain === true ? { uncertain: true } : {}),
    ...(bind ? { bind } : {}),
    ...(isStr(r.refused) && r.refused ? { refused: r.refused } : {}),
  };
}

function parseContext(raw: unknown): WorkContext | null {
  const r = raw as Partial<StoredContext> | null;
  if (
    !r ||
    r.v !== 1 ||
    !isStrOrNull(r.sessionId ?? null) ||
    !isStr(r.draftId) ||
    !isStr(r.reviewText ?? "")
  )
    return null;
  const sel = (v: unknown) => (isNum(v) && v >= 0 ? v : null);
  const scroll =
    r.scroll && isStr(r.scroll.anchor) && isNum(r.scroll.offset)
      ? {
          anchor: r.scroll.anchor,
          offset: r.scroll.offset,
          ...(isStr(r.scroll.fingerprint) ? { fingerprint: r.scroll.fingerprint } : {}),
        }
      : null;
  return {
    sessionId: r.sessionId ?? null,
    draftId: r.draftId,
    selectionStart: sel(r.selectionStart),
    selectionEnd: sel(r.selectionEnd),
    focusId: isStr(r.focusId) ? r.focusId : null,
    scroll,
    reviewText: r.reviewText ?? "",
    tracks: Array.isArray(r.tracks) ? r.tracks : [],
    stagedTracks: Array.isArray(r.stagedTracks)
      ? r.stagedTracks.filter(
          (v) => v && isStr(v.key) && /^(session|draft):.+/.test(v.key) && Array.isArray(v.tracks),
        )
      : undefined,
    uploading: Array.isArray(r.uploading)
      ? r.uploading
          .flatMap((v) =>
            v && isStr(v.draftId) && Array.isArray(v.names)
              ? [
                  {
                    draftId: v.draftId,
                    sessionId: isStr(v.sessionId) ? v.sessionId : null,
                    names: v.names.filter(isStr).slice(0, 10),
                  },
                ]
              : [],
          )
          .filter((v) => v.names.length > 0)
      : undefined,
  };
}

/** @internal The record a draft is kept on this device as. */
export function storeDraft(d: ComposerDraft): StoredDraft {
  return {
    v: 1,
    draftId: d.draftId,
    sessionId: d.sessionId,
    text: d.text,
    attachments: d.attachments.map((a) => ({
      data: a.attachment.data,
      mediaType: a.attachment.mediaType,
      bytes: a.bytes,
      name: a.name,
    })),
    ...(d.files?.length
      ? { files: d.files.map((f) => ({ file: f.file, lineage: f.lineage })) }
      : {}),
    editedAt: d.editedAt,
    deviceOnly: d.deviceOnly === true,
    ...(d.deviceConflict ? { deviceConflict: d.deviceConflict } : {}),
    host: d.host
      ? {
          revision: d.host.revision,
          sessionId: d.host.sessionId,
          updatedAt: d.host.updatedAt,
          clean: d.host.edit === d.edit,
        }
      : null,
    // Reconciliation the draft client still owes the host (#1214).
    ...(d.uncertain ? { uncertain: true } : {}),
    ...(d.bind ? { bind: { sessionId: d.bind.sessionId, requestId: d.bind.requestId } } : {}),
    // The host refused this content as it is (#4566): the cause survives a
    // reload. Not for a draft with outgoing snapshots: the record does not
    // keep them, so what was refused is not what comes back.
    ...(d.failure?.kind === "refused" && d.failure.edit === d.edit && !holdsSnapshots(d)
      ? { refused: d.failure.reason }
      : {}),
  };
}

/** Background host status is not an edit or an intervening adoption. */
function sameEditableSnapshot(a: ComposerDraft | undefined, b: ComposerDraft | undefined): boolean {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.edit === b.edit &&
      a.deviceEpoch === b.deviceEpoch &&
      sameContent(storeDraft(a), storeDraft(b)))
  );
}

interface LocalWorkOptions {
  stores: BrainStores;
  partitions: LocalPartitions;
  /** This root's records, apart from another root's in the same partition. */
  scope: string;
  /** The current view's track references. */
  tracks: (sessionId: string | null, draftId: string) => SharedFileMeta[];
  /** Calls back on every change to the root's staged tracks. */
  watchTracks: (fn: () => void) => () => void;
  restoreTracks?: (sessionId: string | null, draftId: string, tracks: SharedFileMeta[]) => void;
  allTracks?: () => NonNullable<WorkContext["stagedTracks"]>;
  restoreAllTracks?: (views: NonNullable<WorkContext["stagedTracks"]>) => void;
  /** Composer files still uploading, by draft (#3155): names only. */
  uploading?: () => NonNullable<WorkContext["uploading"]>;
  /** Calls back on every change to the root's upload queues. */
  watchUploads?: (fn: () => void) => () => void;
  /**
   * The client holds another account than the one this page restored for:
   * the first account's drafts are in this page's stores, so the page must
   * not go on under the second. Reloads by default.
   */
  onAccountSwitch?: () => void;
  /** @internal Resume the conversation selected by a cold tab's own context. */
  onSessionRestore?: (sessionId: string) => void;
}

const memoryWriteLocks = new Map<string, Promise<void>>();
async function lockWork(name: string, work: () => Promise<void>): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    await navigator.locks.request(name, work);
    return;
  }
  // Non-browser roots still serialize independent roots in this runtime.
  const previous = memoryWriteLocks.get(name) ?? Promise.resolve();
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = previous.then(() => done);
  memoryWriteLocks.set(name, waiting);
  await previous;
  try {
    await work();
  } finally {
    release();
    if (memoryWriteLocks.get(name) === waiting) memoryWriteLocks.delete(name);
  }
}

export function createLocalWork(options: LocalWorkOptions): LocalWork {
  const { stores, partitions, scope } = options;
  const draftKey = (id: string) => `${scope}/draft/${id}`;
  const sharedContextKey = `${scope}/context`;
  // The drafts are shared; a tab's selection/branch belongs to that tab.
  let tab: string = crypto.randomUUID();
  try {
    const key = `brain-ui:work-tab:${scope}`;
    tab = sessionStorage.getItem(key) ?? tab;
    sessionStorage.setItem(key, tab);
  } catch {
    /* no tab recovery when session storage is unavailable */
  }
  let contextKey = `${scope}/context/${tab}`;
  let releaseTab = () => {};
  let tabDisposed = false;
  // Duplicating a tab copies sessionStorage. Hold the identity for this
  // page's lifetime: a simultaneous copy gets a new one, a reload reuses it.
  const tabReady =
    typeof navigator !== "undefined" && navigator.locks
      ? new Promise<void>((ready) => {
          const claim = () => {
            void navigator.locks
              .request(`brain-ui:work-tab:${scope}:${tab}`, { ifAvailable: true }, (lock) => {
                if (!lock && !tabDisposed) {
                  tab = crypto.randomUUID();
                  claim();
                  return;
                }
                contextKey = `${scope}/context/${tab}`;
                try {
                  sessionStorage.setItem(`brain-ui:work-tab:${scope}`, tab);
                } catch {
                  /* editing still works without session storage */
                }
                if (tabDisposed) {
                  ready();
                  return;
                }
                return new Promise<void>((release) => {
                  releaseTab = release;
                  ready();
                });
              })
              .catch(() => ready());
          };
          claim();
        })
      : Promise.resolve();
  const status = createStore<LocalWorkStatus>(() => ({ failed: false, pending: false }));
  const restore = createStore<WorkRestore>(() => ({
    selection: null,
    focusId: null,
    scroll: null,
    uploads: [],
  }));
  const probes = new Set<WorkProbe>();
  /** The account this page restored for and writes to; another account is never written. */
  let bound: string | null = null;
  let partition: PartitionHandle | null = null;
  let restoreDone: Promise<void> = Promise.resolve();
  /**
   * What the partition holds now, as last committed: each draft id with the
   * object written for it (null when it was read back rather than written
   * here), and the context as text.
   */
  let written = new Map<string, ComposerDraft | null>();
  let committed = new Map<string, string>();
  let versions = new Map<string, number>();
  // A valid session draft skipped during restore is still durable user work.
  // This root must not treat an unadopted conflict as a deliberate deletion.
  const retained = new Map<string, string>();
  let writtenContext = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingSince = 0;
  let chain: Promise<void> = Promise.resolve();
  const openingVersions = new Map<string, Promise<void>>();
  let disposed = false;
  let locked = false;
  let generation = 0;
  let revision = 0;
  let committedRevision = 0;
  const receiptKey = (id: string) => `recording:accepted:${id}`;
  // A provisional commit can be redirected only while this root still knows
  // the activation's identity. Reload must not guess a lost session owner.
  const pendingAcceptances = new Map<string, { draftId: string; sessionId: string | null }>();
  const finalizing = new Set<AbortController>();
  type Acceptance = {
    id: string;
    draft: ComposerDraft;
    textHash: string;
    finalized?: boolean;
    signal?: AbortSignal;
  };

  const held = () => stores.connection.getState().accountKey;
  let switching = false;
  function switchAccount() {
    if (switching || disposed) return;
    switching = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    (
      options.onAccountSwitch ??
      (() => {
        if (typeof location !== "undefined") location.reload();
      })
    )();
  }

  function context(): WorkContext {
    const sessionId = stores.chat.getState().activeSessionId;
    const drafts = stores.drafts.getState();
    const draftId = drafts.idFor(sessionId);
    const ctx: WorkContext = {
      sessionId,
      draftId,
      selectionStart: null,
      selectionEnd: null,
      focusId: typeof document === "undefined" ? null : stableFocusId(document.activeElement),
      scroll: null,
      reviewText: stores.voice.getState().reviewText,
      tracks: options.tracks(sessionId, drafts.originOf(draftId)),
      stagedTracks: options.allTracks?.(),
    };
    const uploading = options.uploading?.();
    if (uploading?.length) ctx.uploading = uploading;
    for (const probe of probes) Object.assign(ctx, probe());
    return ctx;
  }

  /** One write of everything that changed since the last commit. */
  async function flush(acceptance?: Acceptance): Promise<void> {
    const writingGeneration = generation;
    const writingAccount = bound;
    try {
      await lockWork(`brain-ui:work:${writingAccount}:${scope}`, () => {
        if (writingGeneration !== generation || (acceptance && locked))
          throw new PartitionRefusedError(accountPartition(writingAccount ?? ""));
        return flushLocked(acceptance);
      });
    } catch (error) {
      if (!(error instanceof PartitionRefusedError))
        status.setState({ failed: true, pending: false });
      throw error;
    }
  }
  async function flushLocked(acceptance?: Acceptance): Promise<void> {
    // A snapshot asked for and then cancelled by the root going is not a receipt.
    if (disposed) throw new Error("The work context was disposed before it was written");
    if (locked || bound === null || partition === null) {
      if (acceptance) throw new PartitionRefusedError(accountPartition(bound ?? ""));
      return;
    }
    if (held() !== bound) throw new PartitionRefusedError(accountPartition(bound));
    const writingRevision = revision;
    const writingGeneration = generation;
    const writingAccount = bound;
    const writingPartition = partition;
    const checkGeneration = () => {
      if (disposed || locked || writingGeneration !== generation)
        throw new PartitionRefusedError(accountPartition(writingAccount));
    };
    const drafts = { ...stores.drafts.getState().drafts };
    if (acceptance) drafts[acceptance.draft.draftId] = acceptance.draft;
    const changes: PartitionWrite[] = acceptance
      ? [
          {
            put: receiptKey(acceptance.id),
            value: {
              draftId: acceptance.draft.draftId,
              revision: acceptance.draft.edit,
              textHash: acceptance.textHash,
              finalized: acceptance.finalized === true,
            },
          },
        ]
      : [];
    const next = new Map<string, ComposerDraft | null>();
    const nextCommitted = new Map<string, string>();
    for (const d of Object.values(drafts)) {
      // An emptied draft the host still holds is kept too: its deletion is still owed.
      // So is one whose first save got no answer: the host may hold it (#1214).
      if (!hasContent(d) && d.host === null && !d.deviceConflict && !d.uncertain) continue;
      next.set(d.draftId, d);
      const forced = acceptance?.draft.draftId === d.draftId;
      // The draft store replaces a draft object on every edit: the object
      // last written here is still what the device holds, so it is neither
      // rebuilt nor serialized again (#4746). Every path that resets its
      // committed text also forgets the object (written holds null).
      const baseline = committed.get(d.draftId);
      if (!forced && baseline !== undefined && written.get(d.draftId) === d) {
        nextCommitted.set(d.draftId, baseline);
        continue;
      }
      const value = storeDraft(d);
      const serialized = JSON.stringify(value);
      nextCommitted.set(d.draftId, serialized);
      if (baseline !== serialized || forced) changes.push({ put: draftKey(d.draftId), value });
    }
    for (const [id, serialized] of retained)
      if (!next.has(id)) {
        next.set(id, null);
        nextCommitted.set(id, serialized);
      }
    for (const id of written.keys())
      if (!next.has(id)) {
        const baseline = committed.get(id);
        const saved = baseline ? parseDraft(JSON.parse(baseline)) : null;
        // An empty tombstone stays; an emptied uncertain record is not one and is deleted once settled.
        if (saved && !saved.text && !saved.attachments.length && !saved.host && !saved.uncertain) {
          next.set(id, null);
          nextCommitted.set(id, baseline!);
        } else changes.push({ delete: draftKey(id) });
      }
    const ctx = context();
    const text = JSON.stringify(ctx);
    // Draft mutations may need to retarget an otherwise unchanged context
    // inside this native transaction, before any later snapshot can run.
    if (text !== writtenContext || changes.length > 0) {
      const value = { v: 1, ...ctx } satisfies StoredContext;
      changes.push({ put: contextKey, value }, { put: sharedContextKey, value });
    }
    if (changes.length === 0) {
      committedRevision = writingRevision;
      status.setState({ pending: false });
      return;
    }
    type Fork = {
      source: string;
      branch: string;
      sessionId: string | null;
      other: LocalDraft | null;
      kept: StoredDraft[];
    };
    let forks: Fork[] = [];
    let writtenHere = new Set<string>();
    const nextVersions = new Map(versions);
    // Only the context moved: it is written without reading any stored
    // draft (#4746). A draft change, deletion or receipt goes through mutate.
    const contextOnly =
      !acceptance &&
      changes.every((c) => "put" in c && (c.put === contextKey || c.put === sharedContextKey));
    // write has no callback inside the transaction, so lock() and dispose()
    // abort it instead: a context put they precede commits nothing (#4891).
    const writeContext = async () => {
      checkGeneration();
      const controller = new AbortController();
      finalizing.add(controller);
      try {
        await writingPartition.write(changes, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) checkGeneration();
        throw error;
      } finally {
        finalizing.delete(controller);
      }
      return { forks: [] as Fork[], written: [] as string[] };
    };
    try {
      const outcome = contextOnly
        ? await writeContext()
        : await writingPartition.mutate(
            `${scope}/draft/`,
            (stored) => {
              checkGeneration();
              const actual = new Map(stored.map((r) => [r.key, r.value as StoredDraft]));
              const planned: PartitionWrite[] = [];
              const result: Fork[] = [];
              const staleRecord = (id: string, saved: StoredDraft | undefined) =>
                draftVersion(saved) !== (versions.get(id) ?? 0) ||
                serializedDraft(saved) !== committed.get(id);
              const removals = new Set<string>();
              const predecessors = new Map<string, { id: string; saved: StoredDraft }>();
              for (const c of changes)
                if ("delete" in c && c.delete.startsWith(`${scope}/draft/`)) {
                  const id = c.delete.slice(`${scope}/draft/`.length);
                  const saved = actual.get(c.delete);
                  if (!staleRecord(id, saved)) removals.add(c.delete);
                  else if (saved && (saved.text.length || saved.attachments.length || saved.host)) {
                    const successor = stores.drafts.getState().resolveId(id);
                    if (
                      successor !== id &&
                      changes.some(
                        (change) => "put" in change && change.put === draftKey(successor),
                      )
                    )
                      predecessors.set(successor, { id, saved });
                  }
                }
              for (const change of changes) {
                const key = "put" in change ? change.put : change.delete;
                if (!key.startsWith(`${scope}/draft/`)) {
                  planned.push(change);
                  continue;
                }
                const id = key.slice(`${scope}/draft/`.length);
                const saved = actual.get(key);
                const incoming = "put" in change ? (change.value as StoredDraft) : null;
                const stale = staleRecord(id, saved);
                // A rotated writer's successor carries its incoming version. Keep
                // the stale predecessor without creating a second empty branch.
                if (!incoming && [...predecessors.values()].some((p) => p.id === id)) {
                  next.set(id, null);
                  nextCommitted.set(id, serializedDraft(saved)!);
                  nextVersions.set(id, draftVersion(saved));
                  continue;
                }
                const predecessor = predecessors.get(id);
                const collision =
                  (!saved || saved.sessionId !== incoming?.sessionId) &&
                  incoming?.sessionId !== null &&
                  incoming?.sessionId !== undefined
                    ? [...actual].find(
                        ([k, v]) =>
                          v.sessionId === incoming.sessionId &&
                          (v.text.length > 0 || v.attachments.length > 0 || v.host !== null) &&
                          k !== key &&
                          !removals.has(k),
                      )
                    : undefined;
                if (
                  (stale && (!incoming || !saved || !sameContent(incoming, saved))) ||
                  collision ||
                  predecessor
                ) {
                  // A divergent write never replaces the already-committed owner.
                  // Branch content, context and any acceptance receipt co-commit.
                  // A collision can coexist with a stale source or predecessor.
                  // Every committed record remains owned, even when only one is
                  // named by the notice. Omitting one from memory is not deletion.
                  const kept = [
                    ...new Map(
                      [saved, predecessor?.saved, collision?.[1]]
                        .filter((d): d is StoredDraft => d !== undefined)
                        .map((d) => [d.draftId, d]),
                    ).values(),
                  ];
                  const other =
                    predecessor?.saved ??
                    (saved && (saved.text.length || saved.attachments.length || saved.host)
                      ? saved
                      : (collision?.[1] ?? saved));
                  const branch = mintDraftId();
                  const source = incoming ?? {
                    v: 1 as const,
                    draftId: id,
                    sessionId: drafts[id]?.sessionId ?? parseDraft(saved)?.sessionId ?? null,
                    text: "",
                    attachments: [],
                    editedAt: Date.now(),
                    host: null,
                  };
                  const viewSession = source.sessionId ?? predecessor?.saved.sessionId ?? null;
                  const value: StoredDraft = {
                    ...source,
                    draftId: branch,
                    sessionId: null,
                    host: null,
                    uncertain: undefined,
                    bind: undefined,
                    deviceRevision: 1,
                    deviceConflict: { otherId: other?.draftId ?? id, sessionId: viewSession },
                  };
                  planned.push({ put: draftKey(branch), value });
                  result.push({
                    source: id,
                    branch,
                    sessionId: viewSession,
                    other: other ? parseDraft(other) : null,
                    kept,
                  });
                  next.delete(id);
                  nextCommitted.delete(id);
                  nextVersions.delete(id);
                  for (const d of kept) {
                    next.set(d.draftId, null);
                    nextCommitted.set(d.draftId, serializedDraft(d)!);
                    nextVersions.set(d.draftId, draftVersion(d));
                  }
                  next.set(branch, null);
                  nextCommitted.set(branch, serializedDraft(value)!);
                  nextVersions.set(branch, 1);
                  // Update the planned context and receipt without changing navigation.
                  for (const c of changes)
                    if ("put" in c) {
                      if (
                        (c.put === contextKey || c.put === sharedContextKey) &&
                        ((c.value as StoredContext).draftId === id ||
                          (predecessor &&
                            (c.value as StoredContext).sessionId === viewSession &&
                            !drafts[(c.value as StoredContext).draftId]))
                      )
                        c.value = { ...(c.value as StoredContext), draftId: branch };
                      if (
                        c.put === (acceptance ? receiptKey(acceptance.id) : "") &&
                        (c.value as { draftId: string }).draftId === id
                      )
                        c.value = { ...(c.value as object), draftId: branch };
                    }
                  continue;
                }
                if (incoming) {
                  const value = { ...incoming, deviceRevision: draftVersion(saved) + 1 };
                  planned.push({ put: key, value });
                  actual.set(key, value);
                  nextCommitted.set(id, serializedDraft(value)!);
                  nextVersions.set(id, value.deviceRevision);
                } else {
                  // Keep an empty revision tombstone. A stale write after deletion
                  // must branch rather than reuse the deleted identity's revision.
                  if (saved) {
                    const value: StoredDraft = {
                      ...saved,
                      text: "",
                      attachments: [],
                      host: null,
                      deviceConflict: undefined,
                      uncertain: undefined,
                      bind: undefined,
                      deviceRevision: draftVersion(saved) + 1,
                    };
                    planned.push({ put: key, value });
                    actual.set(key, value);
                    next.set(id, null);
                    nextCommitted.set(id, serializedDraft(value)!);
                    nextVersions.set(id, value.deviceRevision!);
                  }
                }
              }
              // A kept owner may receive an ordinary put later in this same
              // transaction. Adoption and expectations must use its final value.
              const finalForks = result.map((f) => ({
                ...f,
                kept: f.kept.map((d) => actual.get(draftKey(d.draftId)) ?? d),
                other: f.other
                  ? (parseDraft(actual.get(draftKey(f.other.draftId))) ?? f.other)
                  : null,
              }));
              return {
                changes: planned,
                result: {
                  forks: finalForks,
                  written: planned.flatMap((c) =>
                    "put" in c && c.put.startsWith(`${scope}/draft/`)
                      ? [c.put.slice(`${scope}/draft/`.length)]
                      : [],
                  ),
                },
              };
            },
            acceptance?.signal,
          );
      forks = outcome.forks;
      writtenHere = new Set(outcome.written);
    } catch (error) {
      // No branch association or kept notice can precede native commit.
      if (!(error instanceof PartitionRefusedError))
        status.setState({ failed: true, pending: false });
      throw error;
    }
    checkGeneration();
    committedRevision = writingRevision;
    const previousCommitted = committed;
    const previousVersions = versions;
    written = next;
    committed = nextCommitted;
    versions = nextVersions;
    // Association changes use the live draft, so typing during commit is
    // still visible. Their next snapshot updates the same retained branch.
    const state = stores.drafts.getState();
    const pendingSources = new Set(forks.flatMap((f) => [f.source, state.resolveId(f.source)]));
    const kept = new Map(forks.flatMap((f) => f.kept.map((d) => [d.draftId, d] as const)));
    const protectedOwners = new Set(pendingSources);
    for (const [id, saved] of kept) {
      const current = state.drafts[id];
      const editedDuringCommit =
        current &&
        !sameEditableSnapshot(current, drafts[id]) &&
        !sameContent(storeDraft(current), saved);
      if (!editedDuringCommit || pendingSources.has(id)) continue;
      protectedOwners.add(id);
      if (!writtenHere.has(id)) {
        // Learning a foreign revision is not adoption. Keep the expectation
        // this edit began with until its own divergent version is committed.
        const old = previousCommitted.get(id);
        if (old === undefined) committed.delete(id);
        else committed.set(id, old);
        const version = previousVersions.get(id);
        if (version === undefined) versions.delete(id);
        else versions.set(id, version);
      }
    }
    // Protect every pending source before applying any fork. Another fork's
    // notice must not restore over content that a later fork still needs.
    for (const fork of forks)
      stores.drafts
        .getState()
        .keepDeviceBranch(
          fork.source,
          fork.branch,
          fork.other,
          fork.sessionId,
          protectedOwners.has(fork.other?.draftId ?? ""),
        );
    for (const [id, saved] of kept) {
      const d = parseDraft(saved);
      if (
        !d ||
        (!d.text && !d.attachments.length && !(d.host && !d.host.clean) && !d.deviceConflict)
      )
        continue;
      // A moved source now has its own branch. Its original and every clean
      // additional owner can adopt the native record without changing views.
      if (pendingSources.has(id) || !protectedOwners.has(id)) {
        const current = stores.drafts.getState().drafts[id];
        if (!current || JSON.stringify(storeDraft(current)) !== serializedDraft(saved))
          stores.drafts.getState().adoptDeviceRecord(d);
        retained.delete(id);
      }
      if (!stores.drafts.getState().drafts[id]) retained.set(id, committed.get(id)!);
    }
    writtenContext = forks.length ? "" : text;
    status.setState({ failed: false, pending: timer !== null });
  }

  function enqueue(): Promise<void> {
    const run = chain.then(() => flush());
    // The chain goes on after a failure; the caller of this run still sees it.
    chain = run.catch(() => {});
    return run;
  }

  function changed() {
    if (disposed || locked || bound === null) return;
    revision++;
    const now = Date.now();
    // Steady typing moves the write on, but never past the longest wait.
    if (timer !== null && now - pendingSince >= LOCAL_WRITE_MAX_DELAY_MS - LOCAL_WRITE_DELAY_MS)
      return;
    if (timer !== null) clearTimeout(timer);
    else pendingSince = now;
    status.setState({ pending: true });
    timer = setTimeout(() => {
      timer = null;
      void enqueue().catch(() => {});
    }, LOCAL_WRITE_DELAY_MS);
  }

  async function bind(key: string, warm = false): Promise<boolean> {
    const binding = generation;
    const initialSession = stores.chat.getState().activeSessionId;
    await tabReady;
    if (disposed || held() !== key || binding !== generation) return false;
    const handle = partitions.open(accountPartition(key));
    const records = await handle.list(`${scope}/`);
    if (disposed || held() !== key || binding !== generation) return false;
    const kept: LocalDraft[] = [];
    let ctx: WorkContext | null = null;
    for (const { key: k, value } of records) {
      if (k === contextKey) ctx = parseContext(value);
      else if (k.startsWith(`${scope}/draft/`)) {
        const d = parseDraft(value);
        if (d) kept.push(d);
      }
    }
    const ownContext = ctx !== null;
    if (!ctx) ctx = parseContext(records.find((r) => r.key === sharedContextKey)?.value);
    const canRestoreView = warm || !Object.values(stores.drafts.getState().drafts).some(hasContent);
    // Shared navigation is only a fallback. A cold tab resumes its own
    // committed view unless the reader already navigated or started typing.
    let restoredSession = false;
    if (
      ctx &&
      (warm ||
        (ownContext && stores.chat.getState().activeSessionId === initialSession && canRestoreView))
    ) {
      restoredSession = !warm && ctx.sessionId !== initialSession;
      stores.chat.getState().setActiveSession(ctx.sessionId);
    }
    stores.drafts.getState().restoreLocal(kept);
    if (warm && ctx?.stagedTracks) options.restoreAllTracks?.(ctx.stagedTracks);
    const drafts = stores.drafts.getState();
    // Track each stored baseline. A draft this root adopts may be replaced
    // or removed; a valid conflicting session draft remains untouched.
    for (const { key: k, value } of records)
      if (k.startsWith(`${scope}/draft/`)) {
        const id = k.slice(`${scope}/draft/`.length);
        written.set(id, null);
        committed.set(id, serializedDraft(value)!);
        versions.set(id, draftVersion(value));
        const saved = parseDraft(value);
        if (
          saved &&
          saved.sessionId !== null &&
          !drafts.drafts[id] &&
          (saved.text.length > 0 || saved.attachments.length > 0)
        )
          retained.set(id, serializedDraft(value)!);
      }
    if (ctx) {
      const activeSession = stores.chat.getState().activeSessionId;
      if (ctx.sessionId === activeSession && canRestoreView) {
        // A new chat's own draft goes back into the new-chat view.
        // Not over a new chat the reader has already started typing in.
        if (
          ctx.sessionId === null &&
          (drafts.drafts[ctx.draftId] || (warm && ctx.tracks.length)) &&
          !hasContent(drafts.drafts[drafts.fresh])
        )
          drafts.openUnbound(ctx.draftId);
        if (
          activeSession !== null &&
          drafts.drafts[ctx.draftId]?.sessionId === null &&
          drafts.drafts[ctx.draftId]?.deviceConflict
        )
          drafts.showDeviceBranch(activeSession, ctx.draftId);
        const now = stores.drafts.getState();
        const draftId = now.idFor(activeSession);
        // The selection is the kept draft's: a draft this page holds instead keeps its own.
        // A sign-out's reset gives the new-chat view a new id (#5412): an
        // empty new-chat composer is still the one the reader left, so a warm
        // resume gives it back its caret and focus under that id.
        const same =
          now.resolveId(ctx.draftId) === draftId ||
          (warm &&
            ctx.sessionId === null &&
            activeSession === null &&
            !now.drafts[now.resolveId(ctx.draftId)] &&
            !hasContent(now.drafts[draftId]));
        if (warm && !ctx.stagedTracks)
          options.restoreTracks?.(ctx.sessionId, drafts.originOf(ctx.draftId), ctx.tracks);
        restore.setState({
          selection:
            same && ctx.selectionStart !== null && ctx.selectionEnd !== null
              ? { draftId, start: ctx.selectionStart, end: ctx.selectionEnd }
              : null,
          focusId: same || ctx.focusId !== "composer" ? ctx.focusId : null,
          scroll: ctx.scroll ? { sessionId: ctx.sessionId, ...ctx.scroll } : null,
        });
        // The composer refocuses its own field with the selection; anything
        // else is focused once it has mounted, if it does within a moment.
        if (
          ctx.focusId &&
          ctx.focusId !== "composer" &&
          typeof requestAnimationFrame !== "undefined"
        ) {
          const id = ctx.focusId;
          const until = Date.now() + 1_000;
          const attempt = () => {
            if (disposed || restore.getState().focusId !== id) return;
            const el = findByFocusId(id);
            if (el) {
              el.focus({ preventScroll: true });
              restore.setState({ focusId: null });
              return;
            }
            if (Date.now() < until) requestAnimationFrame(attempt);
            else restore.setState({ focusId: null });
          };
          requestAnimationFrame(attempt);
        }
      }
      if (ctx.reviewText && !stores.voice.getState().reviewText)
        stores.voice.getState().setReviewText(ctx.reviewText);
      // A cold page has no queue: what was uploading is gone, and the
      // composer names it (rev 5 §1). A warm restore keeps its queue.
      if (!warm && ctx.uploading?.length) {
        const ids = stores.drafts.getState();
        restore.setState({
          uploads: ctx.uploading.map((u) => ({
            draftId: ids.resolveId(u.draftId),
            sessionId: u.sessionId,
            names: u.names,
          })),
        });
      }
    }
    partition = handle;
    bound = key;
    if (restoredSession && ctx?.sessionId !== null && ctx?.sessionId !== undefined)
      options.onSessionRestore?.(ctx.sessionId);
    // Anything that changed while the restore was out is written now.
    changed();
    return ctx !== null;
  }

  function onAccount() {
    const key = held();
    // The first account this page holds is the one it restores for; it never rebinds to another.
    if (locked || key === null || bound !== null || disposed) return;
    restoreDone = bind(key)
      .then(() => {})
      .catch(() => {
        // Unreadable storage restores nothing; editing goes on, and writes report their own failure.
        if (!disposed && held() === key) {
          partition = partitions.open(accountPartition(key));
          bound = key;
        }
      });
  }

  const unsubscribers = [
    stores.connection.subscribe((s, prev) => {
      // Another account while this page holds the first one's work: the page
      // starts again, as a sign-in as another account does (#578 §1).
      if (s.accountKey !== null && bound !== null && s.accountKey !== bound) {
        switchAccount();
        return;
      }
      if (s.accountKey !== prev.accountKey) onAccount();
      // The same account again, after a refusal: what waited is written.
      if (s.accountKey !== null && s.accountKey === bound && prev.accountKey !== bound) changed();
    }),
    stores.drafts.subscribe((s, prev) => {
      if (s.drafts !== prev.drafts || s.fresh !== prev.fresh) changed();
    }),
    stores.voice.subscribe((s, prev) => {
      if (s.reviewText !== prev.reviewText) changed();
    }),
    stores.chat.subscribe((s, prev) => {
      if (s.activeSessionId !== prev.activeSessionId) changed();
    }),
    options.watchTracks(changed),
    ...(options.watchUploads ? [options.watchUploads(changed)] : []),
  ];
  const onDom = () => changed();
  if (typeof document !== "undefined") {
    document.addEventListener("selectionchange", onDom);
    document.addEventListener("focusin", onDom);
  }
  onAccount();

  return {
    status,
    restore,
    async snapshotNow() {
      if (bound === null) throw new PartitionRefusedError("account:");
      // Changes made while a transaction commits belong to this snapshot too.
      // The final iteration and the caller's unmount run in one microtask turn.
      do {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        await enqueue();
        if (locked || bound === null) throw new PartitionRefusedError("account:");
      } while (committedRevision !== revision);
    },
    openDeviceVersion(draftId, signal) {
      if (signal?.aborted) return Promise.resolve();
      const pending = openingVersions.get(draftId);
      if (pending) return pending;
      const open = async () => {
        await this.snapshotNow();
        if (signal?.aborted) return;
        const readingGeneration = generation;
        const handle = partition;
        if (!handle) throw new PartitionRefusedError("account:");
        const before = stores.drafts.getState().drafts[draftId];
        const raw = await handle.get(draftKey(draftId));
        if (locked || disposed || readingGeneration !== generation)
          throw new PartitionRefusedError(handle.id);
        // A late read cannot replace text/images edited while it was out,
        // nor advance that writer's expected baseline past unseen changes.
        if (signal?.aborted) return;
        const unchanged = sameEditableSnapshot(stores.drafts.getState().drafts[draftId], before);
        const saved = unchanged ? parseDraft(raw) : null;
        if (saved) {
          written.set(draftId, null);
          committed.set(draftId, serializedDraft(raw)!);
          versions.set(draftId, draftVersion(raw));
        }
        // Explicit adoption makes this writer responsible for later clearing,
        // even when cold restore retained the row rather than replacing edits.
        retained.delete(draftId);
        stores.drafts.getState().openDeviceVersion(draftId, saved ?? undefined);
      };
      const cancelled = () => {
        if (openingVersions.get(draftId) === operation) openingVersions.delete(draftId);
      };
      const operation = open().finally(() => {
        cancelled();
        signal?.removeEventListener("abort", cancelled);
      });
      openingVersions.set(draftId, operation);
      signal?.addEventListener("abort", cancelled, { once: true });
      return operation;
    },
    addTranscript(id, text, draftId, sessionId) {
      const account = held();
      const acceptanceGeneration = generation;
      const pending = pendingAcceptances.get(id);
      const target = followDraftTarget(
        stores.drafts,
        pending?.draftId ?? draftId,
        pending ? pending.sessionId : sessionId,
      );
      const run = chain.then(async () => {
        if (
          account === null ||
          account !== bound ||
          held() !== account ||
          !partition ||
          disposed ||
          locked ||
          acceptanceGeneration !== generation
        )
          throw new PartitionRefusedError(accountPartition(account ?? ""));
        const textHash = Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
          (b) => b.toString(16).padStart(2, "0"),
        ).join("");
        if (locked || acceptanceGeneration !== generation || held() !== account)
          throw new PartitionRefusedError(accountPartition(account));
        const receipt = (await partition.get(receiptKey(id))) as
          | { revision: number; textHash: string; finalized?: boolean }
          | undefined;
        if (held() !== account || locked || acceptanceGeneration !== generation)
          throw new PartitionRefusedError(accountPartition(account));
        if (receipt?.textHash !== undefined && receipt.textHash !== textHash)
          throw new Error("This recording was already added with a different transcript");
        if (receipt?.finalized === true) return receipt.revision;
        let activation = pendingAcceptances.get(id);
        if (receipt && !activation)
          throw new Error(
            "The accepted draft's owner could not be recovered. The recording is kept.",
          );
        if (!receipt) {
          const state = stores.drafts.getState();
          const { draftId: targetId, sessionId: owner } = target.current();
          const current = state.drafts[targetId];
          const before = current?.text ?? "";
          const base: ComposerDraft = current ?? {
            draftId: targetId,
            sessionId: owner,
            text: "",
            attachments: [],
            files: [],
            editedAt: Date.now(),
            edit: 0,
            host: null,
            uploads: new Map(),
            failure: null,
            savingSince: null,
            conflict: null,
            uncertain: false,
            bind: null,
          };
          const draft: ComposerDraft = {
            ...base,
            text: before ? `${before}\n${text}` : text,
            edit: base.edit + 1,
            deviceOnly: true,
          };
          await flush({ id, draft, textHash });
          if (locked || acceptanceGeneration !== generation)
            throw new PartitionRefusedError(accountPartition(account));
          activation = { ...target.current() };
          pendingAcceptances.set(id, activation);
          if (!disposed) {
            const latest = stores.drafts.getState();
            const liveText = latest.drafts[activation.draftId]?.text ?? "";
            latest.edit(activation.draftId, activation.sessionId, {
              text: liveText ? `${liveText}\n${text}` : text,
              deviceOnly: true,
            });
          }
        }
        let keptDraft: ComposerDraft;
        for (;;) {
          if (held() !== account || disposed || locked || acceptanceGeneration !== generation)
            throw new PartitionRefusedError(accountPartition(account));
          const latest = stores.drafts.getState();
          const resolved = target.current();
          activation = { ...resolved };
          pendingAcceptances.set(id, activation);
          const candidate = latest.drafts[resolved.draftId];
          if (!candidate || !candidate.text.includes(text))
            throw new Error("The draft changed before its accepted transcript was saved");
          const controller = new AbortController();
          finalizing.add(controller);
          const guard = () => {
            const now = target.current();
            if (now.draftId !== resolved.draftId || now.sessionId !== resolved.sessionId)
              controller.abort();
          };
          const unwatch = stores.drafts.subscribe(guard);
          try {
            // Co-commit the stable owner and the cleanup permission. If its
            // identity rotates inside native IndexedDB, abort that transaction.
            await flush({
              id,
              draft: candidate,
              textHash,
              finalized: true,
              signal: controller.signal,
            });
            keptDraft = candidate;
            break;
          } catch (error) {
            if (
              !controller.signal.aborted ||
              disposed ||
              locked ||
              acceptanceGeneration !== generation
            )
              throw error;
          } finally {
            unwatch();
            finalizing.delete(controller);
          }
        }
        pendingAcceptances.delete(id);
        if (held() !== account || disposed || locked || acceptanceGeneration !== generation)
          throw new PartitionRefusedError(accountPartition(account));
        return keptDraft.edit;
      });
      const operation = run.finally(target.dispose);
      chain = operation.then(
        () => {},
        () => {},
      );
      return operation;
    },
    register(probe) {
      probes.add(probe);
      return () => {
        probes.delete(probe);
      };
    },
    changed,
    restoring: () => restoreDone,
    lock() {
      generation++;
      for (const controller of finalizing) controller.abort();
      pendingAcceptances.clear();
      locked = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      bound = null;
      partition = null;
      written.clear();
      committed.clear();
      versions.clear();
      retained.clear();
      writtenContext = "";
      restore.setState({ selection: null, focusId: null, scroll: null, uploads: [] });
      status.setState({ pending: false });
    },
    async quiesce() {
      this.lock();
      await chain;
      await restoreDone;
    },
    async resume() {
      const key = held();
      if (!key || disposed) return false;
      try {
        const restored = await bind(key, true);
        if (restored) {
          locked = false;
          changed();
        }
        return restored;
      } catch {
        return false;
      }
    },
    dispose() {
      disposed = true;
      tabDisposed = true;
      releaseTab();
      for (const controller of finalizing) controller.abort();
      pendingAcceptances.clear();
      if (timer !== null) clearTimeout(timer);
      for (const off of unsubscribers) off();
      if (typeof document !== "undefined") {
        document.removeEventListener("selectionchange", onDom);
        document.removeEventListener("focusin", onDom);
      }
    },
  };
}
