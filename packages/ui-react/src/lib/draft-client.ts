import {
  COMPOSER_FILES_CAPABILITY,
  type ClientMessage,
  type Draft,
  type ServerMessage,
  type SessionDraftLimits,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import { createDraftApi, type DraftApi, type DraftCallResult } from "./draft-api.js";
import {
  bindableFiles,
  draftSnapshots,
  hasContent,
  holdsSnapshots,
  snapshotSaveList,
  type ComposerDraft,
  type ComposerSnapshot,
  type DraftSend,
  type DraftStoreState,
} from "../stores/draft-state.js";
import { detectClientEnvironment } from "./client-environment.js";
import { restorationOf } from "../stores/chat-state.js";
import type { PendingAttachment } from "./image-attachments.js";
import { moveTracks, removeTracks, trackKey } from "./draft-tracks.js";
import { ensureFrame, framesFor, subscribeFrames } from "./image-frames.js";

/** How long a Check again may wait for the host before it counts as unreachable. */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Keeps one root's drafts (D52 §5, #951) in step with the host and with the
 * messages sent from them.
 *
 * - **Saving.** Only a host that advertises `capabilities.sessionDrafts`
 *   is asked. A changed draft is saved after a pause, images uploaded first,
 *   under If-Match of the revision it last acknowledged; a draft emptied by
 *   the reader is deleted at that revision. A refusal is never reported as
 *   a save, and nothing local is dropped because of one.
 * - **Restoring.** Every hello, and every return to the page, lists the
 *   host's drafts: a newer version replaces a clean draft and is a conflict
 *   on a dirty one, and a draft another device deleted goes only if nothing
 *   here is newer.
 * - **Sends.** The host's acceptance, refusal or silence settles exactly
 *   the request it names. Nothing is sent again without the reader's
 *   Send again.
 *
 * Every call is an authenticated data operation: none sends a message,
 * starts a turn, answers a question or grants anything.
 */

/** A pause in typing before a change is saved. */
const SAVE_DELAY_MS = 800;
/**
 * While a chat is full of outgoing snapshots, how often a visible tab asks the
 * host whether another tab or device freed a slot (#3155, maintainer ruling A
 * of 2026-11-08: a bounded re-read; there is no draft change frame).
 */
const FULL_RECHECK_MS = 15_000;
/** Backoff for a save that got no answer or a transient refusal. */
const RETRY_MS = [2_000, 4_000, 8_000, 16_000, 30_000, 60_000];
/**
 * Reads a refresh keeps out at once (#5264): a reconnect that finds many
 * drafts changed elsewhere neither waits on one read at a time nor asks for
 * all of them together.
 */
const REFRESH_READS = 4;
/**
 * At most this many calls for one edit of a draft end in a 400 (#4566). A
 * 400 is the host's answer to the body, and it gives the same answer to
 * the same body: one recovery (a re-upload, a re-read list, gone files
 * dropped) is tried, and then the client stops until the content changes.
 */
const MAX_REFUSED_CALLS = 2;
/** What a 400 was recovered as: each kind of recovery is tried once per edit. */
type RefusalKind = "image" | "file" | "list" | "other";

/** Errors the host sends for a frame it could not tie to a request, when they name none. */
const UNCORRELATED = ["RATE_LIMITED", "PARSE_ERROR", "INTERNAL_ERROR"];

interface DraftClientOptions {
  send: (msg: ClientMessage) => boolean;
  noteTurnSend?: (requestId: string) => void;
  api?: DraftApi;
}

export function createDraftClient(root: BrainUiServices, options: DraftClientOptions) {
  const drafts = root.stores.drafts;
  const chat = root.stores.chat;
  const api = options.api ?? createDraftApi(root.apiBase, root.request);
  let disposed = false;
  /** Drafts with a call in flight: one at a time per draft. */
  const busy = new Set<string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const failures = new Map<string, number>();
  /** 400s for one edit of a draft (#4566): a refused edit is not sent again. */
  const refusals = new Map<
    string,
    { edit: number; counts: Partial<Record<RefusalKind, number>> }
  >();
  /**
   * A refused save whose missing originals are still to be found (#4566):
   * its read got no answer. The read is tried again, never the refused body.
   */
  const recoveries = new Map<
    string,
    { edit: number; fileIds: string[]; body: { message?: string } }
  >();
  /** Drafts whose refused snapshot list is being read again: no save goes out meanwhile. */
  /** The edit each re-read belongs to: a newer edit is saved as itself, and ends the re-read. */
  const reconciling = new Map<string, number>();
  const reconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Idempotency keys per draft for the save in flight: a retry of the same body reuses it. */
  const saveKeys = new Map<string, { body: string; key: string }>();
  /**
   * The save this tab last sent per draft and got no answer for (#3155):
   * what Check again compares the host's draft with. Cleared by any answer.
   */
  const unanswered = new Map<
    string,
    {
      ifMatch: number;
      edit: number;
      complete: boolean;
      body: {
        sessionId: string | null;
        text: string;
        attachmentIds: string[];
        fileIds?: string[];
        snapshots?: ReturnType<typeof snapshotSaveList>["writes"];
      };
      uploads: Map<PendingAttachment, string>;
    }
  >();
  const uploadKeys = new WeakMap<PendingAttachment, Map<string, string>>();
  /** Bumped whenever a draft's host copy changes, so a list read before it cannot judge it. */
  const hostSeq = new Map<string, number>();
  /** A device fork replaces an entry with another writer's retained version. */
  const deviceSeq = new Map<string, number>();
  let listing = false;

  const key = () => crypto.randomUUID();
  const live = () => !disposed && drafts.getState().supported === true;

  function schedule(draftId: string, delay = SAVE_DELAY_MS) {
    if (!live()) return;
    clearTimeout(timers.get(draftId));
    timers.set(
      draftId,
      setTimeout(() => {
        timers.delete(draftId);
        void sync(draftId);
      }, delay),
    );
  }

  /**
   * A send's snapshot step (#3155): saved at once, without waiting for a
   * timer, so pressing Send reaches the host as directly as the frame did
   * before snapshots. Only send steps use it; typing keeps its pause and
   * retries keep their backoff.
   */
  function soon(draftId: string) {
    if (!live()) return;
    clearTimeout(timers.get(draftId));
    timers.delete(draftId);
    queueMicrotask(() => {
      void sync(draftId);
    });
  }

  function backoff(draftId: string) {
    const n = failures.get(draftId) ?? 0;
    failures.set(draftId, n + 1);
    schedule(draftId, RETRY_MS[Math.min(n, RETRY_MS.length - 1)]);
  }

  /** The draft needs a call: different from what the host acknowledged, or owed a bind or a delete. */
  function owed(d: ComposerDraft): boolean {
    if (d.deviceOnly || d.conflict) return false;
    // A refused edit waits for the next change, whoever makes it (#4566).
    if (d.failure?.kind === "refused") {
      if (d.failure.edit === d.edit) return false;
    } else if (d.failure && d.failure.kind !== "unsaved") return false;
    if (d.bind) return true;
    // A snapshot's send is out: a save made meanwhile would list it again,
    // and the host would refuse it once the acceptance releases it (#3733). It waits.
    if (sendingSnapshot(d.draftId)) return false;
    if (!hasContent(d) && !holdsSnapshots(d))
      return (d.host !== null || d.uncertain) && !held(d.draftId);
    // Only originals this id cannot bind (#4566): the save would be empty,
    // and the host refuses an empty one. It waits for content or a file
    // chosen again; what the host still holds of it (older text, deleted
    // snapshots) is deleted there.
    // Only after a change here: a draft restored clean (its device record keeps no snapshots) is not emptied.
    if (!saveable(d))
      return (d.host !== null ? d.host.edit !== d.edit : d.uncertain) && !held(d.draftId);
    return d.host === null || d.host.edit !== d.edit;
  }

  /** What a save of this draft would list: anything beyond originals carried from another id or gone. */
  function saveable(d: ComposerDraft): boolean {
    // Local snapshots only: the host's copy of ones deleted here is not content to save.
    return (
      d.text.length > 0 ||
      d.attachments.length > 0 ||
      bindableFiles(d).length > 0 ||
      draftSnapshots(d).length > 0
    );
  }

  /**
   * Count a 400 for this edit (#4566). True while one recovery may still be
   * tried; otherwise the edit is marked refused and nothing is sent again
   * until the content changes.
   */
  function mayRecover(
    draftId: string,
    edit: number,
    body: { message?: string },
    kind: RefusalKind,
  ): boolean {
    const last = refusals.get(draftId);
    const entry = last?.edit === edit ? last : { edit, counts: {} };
    const count = (entry.counts[kind] ?? 0) + 1;
    refusals.set(draftId, { ...entry, counts: { ...entry.counts, [kind]: count } });
    if (count < MAX_REFUSED_CALLS) return true;
    refuse(draftId, edit, body);
    return false;
  }

  /**
   * A recovery that changed the body (some originals left out) made progress:
   * another refusal of the smaller body may recover again. Each one leaves out
   * at least one original, so this ends.
   */
  function progressed(draftId: string, kind: RefusalKind) {
    const last = refusals.get(draftId);
    const count = last?.counts[kind] ?? 0;
    if (last && count > 0)
      refusals.set(draftId, { ...last, counts: { ...last.counts, [kind]: count - 1 } });
  }

  /** Apply what a recovery read found: originals left out, or the edit refused when none is proven. */
  function applyGone(d: ComposerDraft, gone: string[], body: { message?: string }) {
    recoveries.delete(d.draftId);
    if (gone.length === 0) {
      refuse(d.draftId, d.edit, body);
      return;
    }
    drafts.getState().filesGone(d.draftId, gone);
    progressed(d.draftId, "file");
    backoff(d.draftId);
  }

  function refuse(draftId: string, edit: number, body: { message?: string }) {
    refusals.set(draftId, { edit, counts: { other: MAX_REFUSED_CALLS } });
    failures.delete(draftId);
    drafts.getState().saveFailed(draftId, {
      kind: "refused",
      edit,
      reason: String(body.message ?? "") || "No reason given.",
    });
  }

  function sendingSnapshot(draftId: string): boolean {
    const store = drafts.getState();
    return Object.values(store.sends).some(
      (s) => s.snapshotId && s.state === "pending" && store.sendDraftId(s.requestId) === draftId,
    );
  }

  function held(draftId: string): boolean {
    return Object.values(drafts.getState().sends).some(
      (s) =>
        (s.draftId === draftId || drafts.getState().sendDraftId(s.requestId) === draftId) &&
        (s.state === "pending" || s.state === "unconfirmed"),
    );
  }

  function bumpHost(draftId: string) {
    hostSeq.set(draftId, (hostSeq.get(draftId) ?? 0) + 1);
  }

  /**
   * A failed call's meaning for the draft. `edit` is the generation the
   * call carried: a size or capacity refusal of an older edit says nothing
   * about the content now, which is tried again instead.
   */
  function failed(
    draftId: string,
    result: Exclude<DraftCallResult<unknown>, { ok: true }>,
    edit?: number,
    save = false,
  ): void {
    const body = result.body;
    const store = drafts.getState();
    if (
      (result.status === 413 || result.status === 507) &&
      edit !== undefined &&
      store.drafts[draftId]?.edit !== edit
    ) {
      schedule(draftId, 0);
      return;
    }
    if (result.status === 409 && body.error === "DRAFT_CONFLICT" && body.current) {
      // A revision this tab already accounts for (the host kept the row at
      // the next revision after accepting a snapshot's send): save again over it.
      const known = store.drafts[draftId]?.host?.revision;
      if (store.snapshotsOn && known !== undefined && (body.current as Draft).revision <= known) {
        schedule(draftId, 0);
        return;
      }
      store.conflictWith(draftId, body.current as Draft, true);
      return;
    }
    if (result.status === 409 && body.error === "DRAFT_OUTGOING_FULL") {
      // Nothing was stored and nothing sent (rev 5 §2): the new snapshots
      // come back to the composer, and the chat shows the queue-full notice.
      const d = store.drafts[draftId];
      const acked = new Set((d?.host?.snapshots ?? []).map((x) => x.snapshotId));
      const created = draftSnapshots(d)
        .filter((x) => !acked.has(x.snapshotId) && !x.retiring && !x.replaces)
        .map((x) => x.snapshotId);
      if (created.length > 0)
        store.snapshotsRefused(
          draftId,
          created,
          Number(body.limit) || store.limits.maxOutgoingSnapshots || 10,
        );
      else backoff(draftId);
      return;
    }
    if (result.status === 400) {
      const at = edit ?? store.drafts[draftId]?.edit ?? 0;
      const d = store.drafts[draftId];
      if (store.snapshotsOn && d?.host && holdsSnapshots(d)) {
        // The host refused the list: its own may have moved (an acceptance
        // released a snapshot). Read it, and save again from what it holds,
        // once: the same list refused again is not sent again (#4566). A
        // draft the host never stored has no list of its own to read.
        if (mayRecover(draftId, at, body, "list")) {
          reconcile(draftId, at);
        }
        return;
      }
      // Any other 400 is the host's answer to this content as it is (#4566).
      refuse(draftId, at, body);
      return;
    }
    if (result.status === 410 || (result.status === 404 && body.error === "DRAFT_NOT_FOUND")) {
      bumpHost(draftId);
      store.hostGone(draftId);
      for (const id of Object.keys(drafts.getState().drafts))
        if (owed(drafts.getState().drafts[id]!)) schedule(id, 0);
      return;
    }
    if (result.status === 413) {
      store.saveFailed(draftId, {
        kind: "too_large",
        limit: Number(body.limit) || store.limits.maxDraftBytes,
        bound: String(body.bound ?? "draft"),
      });
      return;
    }
    if (result.status === 507) {
      store.saveFailed(draftId, {
        kind: "full",
        limit: Number(body.limit) || store.limits.maxDrafts,
        bound: String(body.bound ?? "drafts"),
      });
      return;
    }
    // No answer at all: the host may have stored it. That is settled before
    // an emptied draft is forgotten (`step`).
    // A save that got no answer may have been stored (#3155): the indicator
    // says it couldn't confirm, and Check again reads what the host holds.
    store.saveFailed(
      draftId,
      save && result.status === 0 ? { kind: "unsaved", lost: true } : { kind: "unsaved" },
      result.status === 0,
    );
    backoff(draftId);
  }

  async function sync(draftId: string): Promise<void> {
    if (!live() || busy.has(draftId)) return;
    if (reconciling.has(draftId)) {
      if (reconciling.get(draftId) === drafts.getState().drafts[draftId]?.edit) return;
      endReconcile(draftId);
    }
    const d = drafts.getState().drafts[draftId];
    if (!d || !owed(d)) return;
    busy.add(draftId);
    try {
      await step(d);
    } finally {
      busy.delete(draftId);
      drafts.getState().saving(draftId, null);
    }
    const after = drafts.getState().drafts[draftId];
    if (after && owed(after) && !timers.has(draftId)) schedule(draftId, 0);
    flushOrphans();
  }

  async function step(d: ComposerDraft): Promise<void> {
    const store = drafts.getState();
    const deviceGeneration = deviceSeq.get(d.draftId) ?? 0;
    const current = () => !disposed && deviceGeneration === (deviceSeq.get(d.draftId) ?? 0);
    if (d.bind && d.host) {
      const result = await api.bind(d.draftId, d.bind);
      if (!current()) return;
      if (result.ok) {
        bumpHost(d.draftId);
        drafts.getState().bound(d.draftId, result.value.revision);
        return;
      }
      if (result.status === 409 && result.body.error === "DRAFT_NOT_ACCEPTED") {
        drafts.getState().bindFailed(d.draftId);
        return;
      }
      failed(d.draftId, result, d.edit);
      return;
    }
    if (((!hasContent(d) && !holdsSnapshots(d)) || !saveable(d)) && !d.host && d.uncertain) {
      // Emptied after a save that got no answer: ask what the host holds,
      // and delete what it stored, rather than let a refresh bring it back.
      const read = await api.get(d.draftId);
      if (!current()) return;
      // The lost save created revision 1. A later one is another device's
      // edit since: never deleted unseen, it is a conflict on the empty draft.
      if (read.ok && read.value.revision > 1) {
        drafts.getState().hostHolds(d.draftId, read.value);
        drafts.getState().conflictWith(d.draftId, read.value, true);
        return;
      }
      if (read.ok) {
        // Send waits while this is out, as for any delete of a draft (#4567).
        drafts.getState().deleting(d.draftId, true);
        const result = await api
          .remove(d.draftId, read.value.revision)
          .finally(() => drafts.getState().deleting(d.draftId, false));
        if (!current()) return;
        if (!result.ok && pendingOnHost(d, result)) return;
        if (!result.ok && result.status !== 404 && result.status !== 410) {
          failed(d.draftId, result, d.edit);
          return;
        }
      } else if (read.status !== 404 && read.status !== 410) {
        failed(d.draftId, read, d.edit);
        return;
      }
      bumpHost(d.draftId);
      drafts.getState().removed(d.draftId);
      return;
    }
    if ((!hasContent(d) && !holdsSnapshots(d)) || !saveable(d)) {
      if (!d.host) return;
      // Send waits while this is out: a message made now would be one of a draft the host is deleting (#4567).
      drafts.getState().deleting(d.draftId, true);
      const result = await api
        .remove(d.draftId, d.host.revision)
        .finally(() => drafts.getState().deleting(d.draftId, false));
      if (!current()) return;
      if (result.ok) {
        bumpHost(d.draftId);
        failures.delete(d.draftId);
        // Its snapshots were the chat's: a slot is free now.
        const full = drafts.getState().outgoingFull;
        if (
          (d.host.snapshots?.length ?? 0) > 0 &&
          full &&
          (full.draftId === d.draftId ||
            (full.sessionId !== null && full.sessionId === d.sessionId))
        )
          drafts.getState().clearOutgoingFull();
        drafts.getState().removed(d.draftId);
        retryFull();
        return;
      }
      if (result.status === 410 || result.status === 404) {
        bumpHost(d.draftId);
        drafts.getState().removed(d.draftId);
        return;
      }
      if (pendingOnHost(d, result)) return;
      // The edit this delete was for: one typed since is not refused by its answer.
      failed(d.draftId, result, d.edit);
      return;
    }
    store.saving(d.draftId, Date.now());
    // Images first: a save lists only images the host already stores.
    const uploads = new Map(d.uploads);
    for (const attachment of d.attachments) {
      if (uploads.has(attachment)) continue;
      let keys = uploadKeys.get(attachment);
      if (!keys) {
        keys = new Map();
        uploadKeys.set(attachment, keys);
      }
      let k = keys.get(d.draftId);
      if (!k) {
        k = key();
        keys.set(d.draftId, k);
      }
      const result = await api.upload(d.draftId, k, {
        mime: attachment.attachment.mediaType,
        base64: attachment.attachment.data,
        name: attachment.name || null,
      });
      if (!current()) return;
      if (!result.ok) {
        failed(d.draftId, result, d.edit);
        return;
      }
      uploads.set(attachment, result.value.attachmentId);
      drafts.getState().uploaded(d.draftId, attachment, result.value.attachmentId);
    }
    // Only originals minted for this id can be bound here (#3155); one
    // carried from another id waits to be chosen again, and is not listed.
    // A refused save's read got no answer: read again rather than send the refused body (#4566).
    const pending = recoveries.get(d.draftId);
    if (pending && pending.edit !== d.edit) recoveries.delete(d.draftId);
    else if (pending) {
      const gone = await goneFiles(d, pending.fileIds);
      if (!current()) return;
      // Changed while the read was out: what it found was about the edit it read for.
      if (drafts.getState().drafts[d.draftId]?.edit !== d.edit) {
        recoveries.delete(d.draftId);
        schedule(d.draftId, 0);
        return;
      }
      if (gone === null) {
        backoff(d.draftId);
        return;
      }
      applyGone(d, gone, pending.body);
      return;
    }
    const fileIds = bindableFiles(d).map((f) => f.file.fileId);
    // The whole snapshot list on every save, once the draft has one (#3588).
    const list = store.snapshotsOn && holdsSnapshots(d) ? snapshotSaveList(d) : null;
    const body = {
      // A save never moves a draft: a bound one stays its host session's until a bind.
      sessionId: d.host ? d.host.sessionId : d.sessionId,
      text: d.text,
      attachmentIds: d.attachments.map((a) => uploads.get(a)!),
      // Listed whenever this revision or the last one binds any, so removing
      // the last original unbinds it; omitted for a host without them.
      ...(fileIds.length > 0 || (d.host?.fileIds?.length ?? 0) > 0 ? { fileIds } : {}),
      ...(list ? { snapshots: list.writes } : {}),
    };
    const ifMatch = d.host?.revision ?? 0;
    const fingerprint = JSON.stringify([ifMatch, body]);
    const previous = saveKeys.get(d.draftId);
    const idempotencyKey = previous?.body === fingerprint ? previous.key : key();
    saveKeys.set(d.draftId, { body: fingerprint, key: idempotencyKey });
    const result = await api.save(d.draftId, ifMatch, idempotencyKey, body);
    if (!current()) return;
    if (!result.ok && result.status === 0)
      unanswered.set(d.draftId, {
        ifMatch,
        edit: d.edit,
        complete: !list || list.complete,
        body,
        uploads,
      });
    else unanswered.delete(d.draftId);
    if (result.ok) {
      saveKeys.delete(d.draftId);
      failures.delete(d.draftId);
      refusals.delete(d.draftId);
      recoveries.delete(d.draftId);
      bumpHost(d.draftId);
      drafts.getState().saved(
        d.draftId,
        {
          // A Send again swap is two saves: until the second, this is not the whole edit.
          revision: result.value.revision,
          edit: list && !list.complete ? -1 : d.edit,
          sessionId: body.sessionId,
          attachmentIds: body.attachmentIds,
          ...(body.fileIds ? { fileIds: body.fileIds } : {}),
          ...(list ? { snapshots: list.writes } : {}),
          updatedAt: result.value.updatedAt,
        },
        uploads,
      );
      if (list) advanceSnapshots(d.draftId);
      return;
    }
    if (result.status === 409 && result.body.error === "DRAFT_KEY_REUSED") {
      saveKeys.delete(d.draftId);
      backoff(d.draftId);
      return;
    }
    const message = String(result.body.message ?? "");
    // An original the host no longer stores for this draft (swept, or never
    // stored under this id): its bytes are not here to upload again, so it
    // is left out and reads as needing to be chosen again (#4566).
    if (
      result.status === 400 &&
      result.body.error === "ATTACHMENT_INVALID" &&
      /no longer available|not stored/i.test(message) &&
      fileIds.length > 0
    ) {
      if (!mayRecover(d.draftId, d.edit, result.body, "file")) return;
      const gone = await goneFiles(d, fileIds);
      if (!current()) return;
      if (drafts.getState().drafts[d.draftId]?.edit !== d.edit) {
        schedule(d.draftId, 0);
        return;
      }
      // The read got no answer: nothing was learned. The next try reads again.
      if (gone === null) {
        recoveries.set(d.draftId, { edit: d.edit, fileIds, body: result.body });
        backoff(d.draftId);
        return;
      }
      applyGone(d, gone, result.body);
      return;
    }
    // An image the host no longer stores (swept, or dropped by another
    // revision): upload again rather than save a list it cannot attach.
    if (result.status === 400 && /attachment/i.test(message)) {
      if (!mayRecover(d.draftId, d.edit, result.body, "image")) return;
      drafts.getState().forgetUploads(d.draftId);
      backoff(d.draftId);
      return;
    }
    failed(d.draftId, result, d.edit, true);
  }

  /**
   * Which of the originals a refused save listed the host no longer stores
   * for this draft (#4566). The host's draft lists only stored ones: one it
   * bound before and lists no longer is gone. When none is, and the draft
   * holds no snapshot that could be the one refused, every original it does
   * not list is. Null: the read got no answer, so nothing is proven.
   */
  async function goneFiles(d: ComposerDraft, fileIds: readonly string[]): Promise<string[] | null> {
    const read = await api.get(d.draftId);
    // No answer is no evidence; any other refusal of the read proves nothing gone either.
    if (!read.ok && transient(read.status)) return null;
    if (!read.ok && read.status !== 404 && read.status !== 410) return [];
    const listed = new Set(read.ok ? (read.value.files ?? []).map((f) => f.fileId) : []);
    const bound = new Set(d.host?.fileIds ?? []);
    const unlisted = fileIds.filter((id) => !listed.has(id));
    const proven = unlisted.filter((id) => bound.has(id));
    if (proven.length > 0) return proven;
    // A new or changed snapshot's originals may be the refused ones (the host
    // checks only those): they are not the composer's to leave out.
    const acked = new Map((d.host?.snapshots ?? []).map((s) => [s.snapshotId, s.fileIds.join()]));
    return draftSnapshots(d).some(
      (s) => s.files.length > 0 && acked.get(s.snapshotId) !== s.files.map((f) => f.fileId).join(),
    )
      ? []
      : unlisted;
  }

  /**
   * The host refused a snapshot list. Read what it holds: a held or
   * dispatched snapshot it no longer lists was released by its acceptance,
   * the only way one leaves without being returned first.
   */
  /**
   * Re-read a refused list with no save going out meanwhile (#4566). A read
   * that gets no answer is tried again, backing off; the refused list is not
   * sent again until one does.
   */
  /** `edit`: the edit the refused save carried; a newer one is saved as itself. */
  function reconcile(draftId: string, edit: number, tries = 0) {
    // A host that stopped keeping drafts is not asked again.
    if (!live()) {
      endReconcile(draftId);
      return;
    }
    // Refused for an edit already superseded: the newer one is saved instead.
    if (drafts.getState().drafts[draftId]?.edit !== edit) {
      schedule(draftId, 0);
      return;
    }
    reconciling.set(draftId, edit);
    void reconcileSnapshots(draftId, edit).then((again) => {
      if (reconciling.get(draftId) !== edit) return;
      if (again && !disposed && drafts.getState().drafts[draftId]?.edit === edit) {
        reconcileTimers.set(
          draftId,
          setTimeout(
            () => {
              reconcileTimers.delete(draftId);
              if (reconciling.get(draftId) === edit) reconcile(draftId, edit, tries + 1);
            },
            RETRY_MS[Math.min(tries, RETRY_MS.length - 1)],
          ),
        );
        return;
      }
      reconciling.delete(draftId);
      // A newer edit waited for this re-read: it goes now.
      if (again) schedule(draftId, 0);
    });
  }

  /**
   * A delete the host refused because a message of this draft still waits there (#4567): the host's
   * list comes back, so that message shows with its Cancel and Check again, and saves list it. Not
   * asked to delete again until then. True when handled.
   */
  function pendingOnHost(
    d: ComposerDraft,
    result: Exclude<DraftCallResult<unknown>, { ok: true }>,
  ): boolean {
    if (result.status !== 409 || result.body.error !== "DRAFT_OUTGOING_PENDING") return false;
    bumpHost(d.draftId);
    if (result.body.current)
      drafts.getState().adoptHostSnapshots(d.draftId, result.body.current as Draft);
    else refuse(d.draftId, d.edit, result.body);
    return true;
  }

  /** Another version took this id's place: what was refused or being recovered was the old one's (#4566). */
  function forgetVersion(draftId: string) {
    refusals.delete(draftId);
    recoveries.delete(draftId);
    endReconcile(draftId);
  }

  function endReconcile(draftId: string) {
    reconciling.delete(draftId);
    clearTimeout(reconcileTimers.get(draftId));
    reconcileTimers.delete(draftId);
  }

  /** True when the read got no answer and is owed again. */
  async function reconcileSnapshots(draftId: string, edit: number): Promise<boolean> {
    const seq = hostSeq.get(draftId) ?? 0;
    const read = await api.get(draftId);
    if (disposed) return false;
    // A newer edit took over, or the host's copy changed here meanwhile: this read is stale.
    if (reconciling.get(draftId) !== edit || (hostSeq.get(draftId) ?? 0) !== seq) return false;
    const store = drafts.getState();
    const d = store.drafts[draftId];
    if (!d) return false;
    if (!read.ok) {
      if (read.status === 404 || read.status === 410) {
        bumpHost(draftId);
        store.hostGone(draftId);
        return false;
      }
      // No answer, or a transient refusal: read again. Any other answer is the
      // host's, and the save it refused goes back to its own bound.
      if (transient(read.status)) return true;
      backoff(draftId);
      return false;
    }
    const held = new Set((read.value.snapshots ?? []).map((x) => x.snapshotId));
    for (const s of draftSnapshots(d)) {
      const acked = d.host?.snapshots?.some((x) => x.snapshotId === s.snapshotId);
      if (acked && !held.has(s.snapshotId) && s.state !== "returned") {
        const send = store.sends[s.requestId];
        if (send) drafts.getState().accepted(s.requestId, d.sessionId ?? undefined);
        else drafts.getState().snapshotReleased(draftId, s.requestId);
      }
    }
    const now = drafts.getState().drafts[draftId];
    if (!now?.host) {
      backoff(draftId);
      return false;
    }
    // Saved again over the host's revision, with the host's list as acknowledged, and a snapshot only
    // the host holds (one a reload did not keep here) shown again with its own actions (#4566).
    // Still the refused edit: a new one would lift its bound, and the same list would go again and again.
    bumpHost(draftId);
    drafts.getState().adoptHostSnapshots(draftId, read.value, { sameEdit: true });
    backoff(draftId);
    return false;
  }

  /** Whether a snapshot of this draft may send now: connected, and a new chat's only from its own view. */
  function canDispatch(d: ComposerDraft): boolean {
    if (
      root.stores.connection.getState().wsStatus !== "connected" ||
      root.authLock.state.getState().phase !== "active"
    )
      return false;
    // A conversation still being restored takes no message yet (#1328): it waits, never fails.
    if (d.sessionId !== null && restorationOf(chat.getState())?.sessionId === d.sessionId)
      return false;
    if (d.sessionId !== null) return true;
    const c = chat.getState();
    return (
      c.activeSessionId === null &&
      drafts.getState().fresh === d.draftId &&
      c.pendingDraftId === null
    );
  }

  const hostState = (d: ComposerDraft, s: ComposerSnapshot) =>
    d.host?.snapshots?.find((x) => x.snapshotId === s.snapshotId);

  /**
   * After an acknowledged save: a held snapshot whose files are all stored and
   * bound moves to dispatched, and a dispatched one this tab owes is sent,
   * once, from the revision that holds it (rev 5 §2).
   */
  function advanceSnapshots(draftId: string) {
    const d = drafts.getState().drafts[draftId];
    if (!d || !live() || !drafts.getState().snapshotsOn || !canDispatch(d)) return;
    for (const s of draftSnapshots(d)) {
      const stored = hostState(d, s);
      if (
        s.state === "held" &&
        !s.paused &&
        !s.uploads?.length &&
        stored?.state === "held" &&
        stored.fileIds.length === s.files.length &&
        stored.fileIds.every((id, i) => id === s.files[i]!.fileId)
      ) {
        drafts
          .getState()
          .patchSnapshot(draftId, s.snapshotId, { state: "dispatched", dispatch: "due" });
        soon(draftId);
      }
    }
    const now = drafts.getState().drafts[draftId]!;
    for (const s of draftSnapshots(now)) {
      if (
        s.state === "dispatched" &&
        s.dispatch === "due" &&
        !s.retiring &&
        hostState(now, s)?.state === "dispatched" &&
        !drafts.getState().sends[s.requestId]
      ) {
        // Its images' frames go with it (#3155): it waits for them, and a frame's settling advances it.
        const known = s.files.flatMap((f) => (f.file ? [f.file] : []));
        for (const file of known) ensureFrame(root, file);
        const frames = framesFor(root, known);
        if (frames) dispatch(now, s, frames);
      }
    }
  }

  /** The frame a snapshot sends when this tab has none from its Send (a restored one). */
  function frameFor(
    d: ComposerDraft,
    s: ComposerSnapshot,
  ): Extract<ClientMessage, { type: "chat_message" }> {
    return {
      type: "chat_message",
      text: s.text,
      ...(d.sessionId ? { sessionId: d.sessionId } : {}),
      requestId: s.requestId,
      client: detectClientEnvironment(),
      source: "typed",
    };
  }

  /** Send a dispatched snapshot's message: its text, its files, and a revision that holds it. */
  function dispatch(
    d: ComposerDraft,
    s: ComposerSnapshot,
    frames: NonNullable<ReturnType<typeof framesFor>>,
  ) {
    const draftRef = { draftId: d.draftId, revision: d.host!.revision };
    const {
      draftRef: _r,
      attachmentRefs: _a,
      draftId: _c,
      attachments: _f,
      ...template
    } = s.message ?? frameFor(d, s);
    const fileIds = s.files.map((f) => f.fileId);
    const message: Extract<ClientMessage, { type: "chat_message" }> = {
      ...template,
      type: "chat_message",
      text: s.text,
      requestId: s.requestId,
      draftRef,
      ...(fileIds.length
        ? { attachmentRefs: fileIds.map((fileId) => ({ kind: "attachment" as const, fileId })) }
        : {}),
      // Each image original's frame, naming it (`ChatImageAttachment.fileId`).
      ...(frames.attachments.length ? { attachments: frames.attachments } : {}),
    };
    const attachmentFiles = s.files.flatMap((f) =>
      f.file ? [{ file: f.file, lineage: d.draftId }] : [],
    );
    drafts.getState().patchSnapshot(d.draftId, s.snapshotId, { dispatch: "sent" }, true);
    drafts.getState().beginSnapshotSend({
      requestId: s.requestId,
      draftId: d.draftId,
      sessionId: d.sessionId,
      text: s.text,
      attachments: [],
      ...(attachmentFiles.length ? { attachmentFiles } : {}),
      snapshotId: s.snapshotId,
      draftRef,
      message,
    });
    // The transcript draws it as the composer always has: the bubble became the message.
    const c = chat.getState();
    const key = d.sessionId;
    const buffer = key === null ? c.draft : c.buffers[key];
    const streaming = buffer?.isStreaming ?? false;
    const source = message.source ?? "typed";
    if (streaming && key !== null && root.stores.connection.getState().followUpQueue) {
      root.stores.followUp.getState().addLocal(key, {
        requestId: s.requestId,
        text: s.text,
        source,
        ...(frames.previews.length ? { attachments: frames.previews } : {}),
        ...(message.thinkingLevel !== undefined ? { thinkingLevel: message.thinkingLevel } : {}),
        queuedAt: Date.now(),
      });
    } else {
      c.addUserMessage(
        key,
        s.text,
        source,
        frames.previews.length ? frames.previews : undefined,
        {
          requestId: s.requestId,
          ...(message.thinkingLevel !== undefined ? { thinkingLevel: message.thinkingLevel } : {}),
        },
        undefined,
        attachmentFiles.length ? attachmentFiles.map((f) => f.file) : undefined,
      );
    }
    if (!streaming) c.startAssistantMessage(key, undefined, s.requestId);
    const correlation = key ? undefined : c.startDraftTurn();
    const sent = options.send({ ...message, ...(correlation ? { draftId: correlation } : {}) });
    if (!sent) {
      const send = drafts.getState().sends[s.requestId];
      if (send) withdraw(send);
      drafts.getState().sendFailed(s.requestId);
    }
  }

  /** Orphans whose delete got no answer, waiting for their next try. */
  const orphanRetries = new Map<
    string,
    {
      orphan: { draftId: string; revision: number };
      tries: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  /** Orphans whose delete is out: a list taken meanwhile still shows them, and is not believed. */
  const deleting = new Set<string>();

  function removeOrphan(orphan: { draftId: string; revision: number }, tries = 0) {
    // A read of it begun before this delete is stale whatever the delete's answer.
    bumpHost(orphan.draftId);
    deleting.add(orphan.draftId);
    void api.remove(orphan.draftId, orphan.revision).then((result) => {
      bumpHost(orphan.draftId);
      if (disposed) return;
      orphanRetries.delete(orphan.draftId);
      if (result.ok || !transient(result.status)) deleting.delete(orphan.draftId);
      // No answer: try again later, backing off as saves do. A conflict means
      // another device changed it since: it is theirs, and the next list shows it.
      if (!result.ok && transient(result.status)) {
        const timer = setTimeout(
          () => removeOrphan(orphan, tries + 1),
          RETRY_MS[Math.min(tries, RETRY_MS.length - 1)],
        );
        orphanRetries.set(orphan.draftId, { orphan, tries: tries + 1, timer });
      } else if (result.ok) retryFull();
    });
  }

  function flushOrphans() {
    if (!live()) return;
    for (const orphan of drafts.getState().takeOrphans()) {
      if (!orphanRetries.has(orphan.draftId)) removeOrphan(orphan);
    }
  }

  let refreshRetry: { timer: ReturnType<typeof setTimeout>; tries: number } | null = null;
  /** A list or a read that got no answer, or a transient refusal: ask again, backing off. */
  function retryRefresh() {
    if (disposed) return;
    const tries = refreshRetry?.tries ?? 0;
    if (refreshRetry) clearTimeout(refreshRetry.timer);
    refreshRetry = {
      tries: tries + 1,
      timer: setTimeout(
        () => {
          void refresh();
        },
        RETRY_MS[Math.min(tries, RETRY_MS.length - 1)],
      ),
    };
  }
  const transient = (status: number) =>
    status === 0 || status >= 500 || status === 401 || status === 403;

  /** The host's drafts, applied: newer versions restored or raised as conflicts. */
  async function refresh(): Promise<void> {
    if (!live() || listing) return;
    listing = true;
    try {
      // What this device kept goes back first (#1014), so the host's
      // versions meet it as they would meet the page that wrote it.
      await root.localWork?.restoring();
    } catch {
      /* restoring never rejects; nothing to wait for */
    }
    if (disposed) {
      listing = false;
      return;
    }
    const before = new Map(hostSeq);
    try {
      const result = await api.list();
      if (disposed) return;
      if (!result.ok) {
        if (transient(result.status)) retryRefresh();
        return;
      }
      let readFailed = false;
      const listed = new Map(result.value.drafts.map((s) => [s.draftId, s]));
      let freed = false;
      // Gone from the host while nothing here is newer: deleted or sent
      // elsewhere. First, so a draft that replaced it for the same session
      // is restored as itself rather than as a conflict on a draft that is gone.
      for (const d of Object.values(drafts.getState().drafts)) {
        if (!d.host || listed.has(d.draftId) || busy.has(d.draftId)) continue;
        if ((hostSeq.get(d.draftId) ?? 0) !== (before.get(d.draftId) ?? 0)) continue;
        drafts.getState().hostGone(d.draftId);
        freed = true;
      }
      // Each read starts once the drafts before it are within reach, and is
      // applied in the host's order, as a read one at a time would be.
      const summaries = result.value.drafts;
      const reads: Array<{
        draftId: string;
        seq: number;
        full: Promise<DraftCallResult<Draft>>;
      } | null> = [];
      const read = (summary: (typeof summaries)[number]) => {
        const local = drafts.getState().drafts[summary.draftId];
        if (local?.host && local.host.revision >= summary.revision) return null;
        if (local?.conflict?.sameId && local.conflict.other.revision >= summary.revision)
          return null;
        if (busy.has(summary.draftId) || deleting.has(summary.draftId)) return null;
        return {
          draftId: summary.draftId,
          seq: hostSeq.get(summary.draftId) ?? 0,
          full: api.get(summary.draftId),
        };
      };
      for (let i = 0; i < summaries.length; i++) {
        while (reads.length < summaries.length && reads.length < i + REFRESH_READS)
          reads.push(read(summaries[reads.length]!));
        const out = reads[i];
        if (!out) continue;
        const { draftId, seq } = out;
        const full = await out.full;
        if (disposed) return;
        // Something here changed what the host holds while the read was out
        // (a save, a delete, a send that consumed it): the read is stale.
        if (
          (hostSeq.get(draftId) ?? 0) !== seq ||
          (before.get(draftId) ?? 0) !== seq ||
          busy.has(draftId) ||
          deleting.has(draftId)
        )
          continue;
        if (full.ok) drafts.getState().restore(full.value);
        else if (transient(full.status)) readFailed = true;
      }
      // A draft deleted or sent elsewhere freed a place on the host.
      if (freed) retryFull();
      if (readFailed) retryRefresh();
      else if (refreshRetry) {
        clearTimeout(refreshRetry.timer);
        refreshRetry = null;
      }
    } finally {
      listing = false;
    }
    for (const d of Object.values(drafts.getState().drafts)) if (owed(d)) schedule(d.draftId, 0);
  }

  /** Take the optimistic rows of a send out of the transcript: the review block stands for it. */
  function withdraw(send: DraftSend) {
    chat.getState().withdrawSend(send.sessionId, send.requestId);
    root.stores.followUp.getState().dropLocal(send.requestId);
  }

  /** The host accepted a send: its staged tracks are the message's, and a new chat's become its session's. */
  function acceptedTracks(send: DraftSend, sessionId: string | undefined) {
    if (send.tracks) removeTracks(root, send.tracks.key, send.tracks.ids);
    if (send.sessionId === null && sessionId) {
      const origin = drafts
        .getState()
        .originOf(drafts.getState().sendDraftId(send.requestId) ?? send.draftId);
      moveTracks(root, trackKey(null, origin), trackKey(sessionId, origin));
    }
  }

  /** A save was refused for capacity: another draft's deletion may have made room. */
  function retryFull() {
    for (const d of Object.values(drafts.getState().drafts)) {
      if (d.failure?.kind !== "full") continue;
      drafts.getState().saveFailed(d.draftId, { kind: "unsaved" });
      schedule(d.draftId, 0);
    }
  }

  /**
   * A new chat's held first message acts only in its own new chat: if the
   * view shows another (or any session), it opens that one first, as New
   * chat does, so the other's transcript and announcement stay its own.
   */
  function openOwnNewChat(send: DraftSend) {
    const c = chat.getState();
    const draftId = drafts.getState().sendDraftId(send.requestId) ?? send.draftId;
    if (
      c.activeSessionId !== null ||
      drafts.getState().fresh !== draftId ||
      c.pendingDraftId !== null
    ) {
      c.clearMessages();
      drafts.getState().showNewChat(draftId);
    }
  }

  /** A send's rows in its transcript, as the composer drew them when it was sent. */
  function restoreRows(send: DraftSend, key: string | null) {
    const c = chat.getState();
    const buffer = key === null ? c.draft : c.buffers[key];
    if (buffer?.messages.some((m) => m.role === "user" && m.requestId === send.requestId)) return;
    // Image originals' frames are the message's own (#3155), drawn from the frame it sent.
    const framed = (send.message.attachments ?? [])
      .filter((a) => a.fileId)
      .map((a) => ({ previewUrl: `data:${a.mediaType};base64,${a.data}`, mediaType: a.mediaType }));
    const previews = [
      ...send.attachments.map((a) => ({
        previewUrl: a.previewUrl,
        mediaType: a.attachment.mediaType,
      })),
      ...framed,
    ];
    c.addUserMessage(
      key,
      send.text,
      send.message.source,
      previews.length ? previews : undefined,
      {
        requestId: send.requestId,
        ...(send.message.thinkingLevel !== undefined
          ? { thinkingLevel: send.message.thinkingLevel }
          : {}),
      },
      send.files?.length ? send.files : undefined,
      send.attachmentFiles?.length ? send.attachmentFiles.map((f) => f.file) : undefined,
    );
    if (!(buffer?.isStreaming ?? false)) c.startAssistantMessage(key, undefined, send.requestId);
  }

  // Changes to a draft's content schedule its save. A change made while one
  // is being handled (adopting a restored snapshot, taking orphans) is
  // handled after it, against the state that one was handled to (#5264):
  // never inside it, where the rest of it would act on a state already gone.
  let handling = false;
  let queued: { state: DraftStoreState; prev: DraftStoreState } | null = null;
  const unsubscribeDrafts = drafts.subscribe((state, prev) => {
    if (handling) {
      queued = { state, prev: queued?.prev ?? prev };
      return;
    }
    handling = true;
    try {
      let next: { state: DraftStoreState; prev: DraftStoreState } | null = { state, prev };
      while (next) {
        queued = null;
        draftsChanged(next.state, next.prev);
        next = queued;
      }
    } finally {
      handling = false;
      queued = null;
    }
  });

  function draftsChanged(state: DraftStoreState, prev: DraftStoreState) {
    for (const [id, d] of Object.entries(state.drafts))
      if (d.deviceEpoch !== undefined && d.deviceEpoch !== prev.drafts[id]?.deviceEpoch) {
        deviceSeq.set(id, (deviceSeq.get(id) ?? 0) + 1);
        bumpHost(id);
        forgetVersion(id);
        // Its edit count starts again, so the change below may not look like one: it is owed as itself.
        if (owed(d)) schedule(id, 0);
      }
    for (const [id, d] of Object.entries(state.drafts))
      if (!prev.drafts[id] && d.deviceConflict) {
        // The other identity can be a predecessor retired by a send while
        // the native fork was pending. Its outstanding calls still need a fence.
        const sources = new Set([...Object.keys(prev.drafts), d.deviceConflict.otherId]);
        for (const source of sources)
          if (state.resolveId(source) === id || source === d.deviceConflict.otherId) {
            deviceSeq.set(source, (deviceSeq.get(source) ?? 0) + 1);
            bumpHost(source);
            forgetVersion(source);
            // The retained version back under its id may look unchanged by its edit count: it is owed as itself.
            const back = state.drafts[source];
            if (back && owed(back)) schedule(source, 0);
          }
      }
    // A draft forgotten here leaves nothing to recover: an id typed into again is new work.
    for (const id of Object.keys(prev.drafts)) if (!state.drafts[id]) forgetVersion(id);
    if (!live()) return;
    for (const [id, d] of Object.entries(state.drafts)) {
      const before = prev.drafts[id];
      if (
        before &&
        before.edit === d.edit &&
        before.conflict === d.conflict &&
        before.bind === d.bind &&
        before.host === d.host
      )
        continue;
      // A snapshot change is a send's step: it goes at once, not after a pause in typing.
      const snapshotStep = before?.snapshots !== d.snapshots && d.snapshots !== undefined;
      if (owed(d)) {
        if (snapshotStep) soon(id);
        else schedule(id, d.edit !== before?.edit ? SAVE_DELAY_MS : 0);
      }
    }
    // A send that settled may release a draft that only it was holding, or
    // one whose saves waited for a snapshot's answer.
    if (state.sends !== prev.sends)
      for (const d of Object.values(state.drafts))
        if ((!hasContent(d) || holdsSnapshots(d)) && owed(d)) schedule(d.draftId, 0);
    if (state.snapshotsOn) adoptRestored(state);
    if (state.orphans.length > 0 && state.orphans !== prev.orphans) flushOrphans();
  }

  /**
   * A dispatched snapshot this page did not send (a reload, another tab's):
   * no answer will come for it here, so it reads as unconfirmed, with Check
   * and Send again, and is never sent again by itself (rev 5 §4).
   */
  function adoptRestored(state: ReturnType<typeof drafts.getState>) {
    for (const d of Object.values(state.drafts)) {
      for (const s of draftSnapshots(d)) {
        if (
          s.state !== "dispatched" ||
          s.dispatch ||
          s.retiring ||
          state.sends[s.requestId] ||
          !hostState(d, s)
        )
          continue;
        drafts.getState().beginSnapshotSend({
          requestId: s.requestId,
          draftId: d.draftId,
          sessionId: d.sessionId,
          text: s.text,
          attachments: [],
          snapshotId: s.snapshotId,
          draftRef: null,
          message: s.message ?? frameFor(d, s),
          unconfirmedAs: "disconnected",
        });
      }
    }
  }

  /** Every send still waiting is held for review: nothing will answer for it now. */
  function holdPending(reason: "disconnected" | "uncorrelated") {
    for (const requestId of drafts.getState().unconfirmed(reason)) {
      const send = drafts.getState().sends[requestId];
      if (send) withdraw(send);
    }
  }

  // Silence from the host about a send: the socket closed.
  const unsubscribeConnection = root.stores.connection.subscribe((state, prev) => {
    if (prev.wsStatus === "connected" && state.wsStatus !== "connected")
      holdPending("disconnected");
    if (prev.wsStatus !== "connected" && state.wsStatus === "connected") advanceAll();
  });
  // A new chat's snapshot sends only from its own view: it waits until shown.
  const unsubscribeView = chat.subscribe((state, prev) => {
    if (
      state.activeSessionId !== prev.activeSessionId ||
      state.pendingDraftId !== prev.pendingDraftId ||
      restorationOf(state) !== restorationOf(prev)
    )
      advanceAll();
  });
  function advanceAll() {
    if (drafts.getState().snapshotsOn)
      for (const id of Object.keys(drafts.getState().drafts)) advanceSnapshots(id);
  }
  // A frame a due snapshot waited for has settled.
  const unsubscribeFrames = subscribeFrames(root, () => {
    if (!disposed) advanceAll();
  });

  /**
   * The queue-full notice (#3155) clears when this tab frees a slot, and
   * otherwise from a host read: the chat's drafts are listed, and each one of
   * that chat is read for its snapshots. Reads only, never a save; it runs
   * only while the notice shows and the tab is visible, every
   * FULL_RECHECK_MS, and at once on focus, `online` and hello.
   */
  let fullTimer: ReturnType<typeof setTimeout> | null = null;
  let fullChecking = false;
  const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
  function scheduleFullCheck() {
    if (fullTimer) {
      clearTimeout(fullTimer);
      fullTimer = null;
    }
    if (disposed || !drafts.getState().outgoingFull || !visible()) return;
    fullTimer = setTimeout(() => {
      fullTimer = null;
      void recheckFull();
    }, FULL_RECHECK_MS);
  }
  async function recheckFull(): Promise<void> {
    const full = drafts.getState().outgoingFull;
    if (disposed || !full || fullChecking || !visible() || !live()) {
      scheduleFullCheck();
      return;
    }
    fullChecking = true;
    try {
      const listed = await api.list();
      if (disposed || drafts.getState().outgoingFull !== full) return;
      if (!listed.ok) return;
      const ids = listed.value.drafts
        .filter(
          (x) =>
            x.draftId === full.draftId ||
            (full.sessionId !== null && x.sessionId === full.sessionId),
        )
        .map((x) => x.draftId);
      let count = 0;
      for (const id of ids) {
        const read = await api.get(id);
        if (disposed || drafts.getState().outgoingFull !== full) return;
        // A draft gone since the list holds nothing; any other failure proves nothing.
        if (!read.ok) {
          if (read.status === 404 || read.status === 410) continue;
          return;
        }
        count += read.value.snapshots?.length ?? 0;
      }
      if (count < full.limit) drafts.getState().clearOutgoingFull();
    } finally {
      fullChecking = false;
      scheduleFullCheck();
    }
  }
  const unsubscribeFull = drafts.subscribe((state, prev) => {
    if (state.outgoingFull !== prev.outgoingFull) scheduleFullCheck();
  });
  const onFocus = () => {
    if (drafts.getState().outgoingFull) void recheckFull();
  };
  if (typeof window !== "undefined") window.addEventListener("focus", onFocus);

  const onVisible = () => {
    if (document.visibilityState === "visible") {
      void refresh();
      if (drafts.getState().outgoingFull) void recheckFull();
    } else scheduleFullCheck();
  };
  const onOnline = () => {
    void refresh();
    if (drafts.getState().outgoingFull) void recheckFull();
    for (const d of Object.values(drafts.getState().drafts)) if (owed(d)) schedule(d.draftId, 0);
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);

  return {
    /** The host's hello: whether it keeps drafts, and its limits. */
    hello(msg: Extract<ServerMessage, { type: "server_hello" }>): void {
      if (disposed) return;
      const supported = msg.capabilities?.sessionDrafts === true;
      // Composer originals need durable drafts to bind them (#3155, design §9).
      const files =
        supported && msg.capabilities?.[COMPOSER_FILES_CAPABILITY] === true
          ? (msg.attachmentLimits ?? null)
          : null;
      const limits = supported
        ? (msg.sessionDraftLimits as SessionDraftLimits | undefined)
        : undefined;
      // Durable snapshots need a host that says it keeps them, and request receipts to settle them (#3155).
      const snapshots =
        files !== null &&
        typeof limits?.maxOutgoingSnapshots === "number" &&
        msg.capabilities?.chatRequestAck === true;
      drafts.getState().setSupport(supported, limits, files, snapshots);
      if (!supported) return;
      failures.clear();
      // A new connection is new evidence: what was full may have room now.
      retryFull();
      void refresh();
      for (const d of Object.values(drafts.getState().drafts)) if (owed(d)) schedule(d.draftId, 0);
      if (drafts.getState().outgoingFull) void recheckFull();
    },

    /**
     * An `error` frame. One that names no request and is a frame-level
     * refusal may have been any send's: every waiting send is held. One that
     * names its request settles only that one, through `receipt`.
     */
    error(msg: Extract<ServerMessage, { type: "error" }>): void {
      if (!msg.requestId && UNCORRELATED.includes(msg.code)) holdPending("uncorrelated");
    },

    /** A queue report names requests the host holds: each was accepted. They stay pending pills, not rows. */
    queued(msg: Extract<ServerMessage, { type: "session_queue" }>): void {
      const ids = [...msg.followUps.map((f) => f.requestId), msg.started?.requestId].filter(
        (id): id is string => Boolean(id),
      );
      for (const requestId of ids) {
        const send = drafts.getState().sends[requestId];
        if (!send || send.state === "accepted" || send.state === "refused") continue;
        // Held, its pending entry withdrawn: back as this page's own, so the
        // report draws the full text and images it kept, not the host's summary.
        if (
          send.state === "unconfirmed" &&
          !root.stores.followUp
            .getState()
            .local[msg.sessionId]?.some((l) => l.requestId === requestId)
        ) {
          root.stores.followUp.getState().addLocal(msg.sessionId, {
            requestId,
            text: send.text,
            source: send.message.source ?? "typed",
            ...(send.attachments.length
              ? {
                  attachments: send.attachments.map((a) => ({
                    previewUrl: a.previewUrl,
                    mediaType: a.attachment.mediaType,
                  })),
                }
              : {}),
            ...(send.files?.length ? { files: send.files } : {}),
            ...(send.message.thinkingLevel !== undefined
              ? { thinkingLevel: send.message.thinkingLevel }
              : {}),
            queuedAt: send.sentAt,
          });
        }
        bumpHost(send.draftId);
        drafts.getState().accepted(requestId, msg.sessionId);
        acceptedTracks(send, msg.sessionId);
      }
    },

    /** A host frame that names a chat request: it accepted or refused exactly that one. */
    receipt(
      requestId: string,
      state: "accepted" | "refused",
      sessionId: string | undefined,
      reason?: string,
    ): boolean {
      const send = drafts.getState().sends[requestId];
      if (!send) return false;
      if (state === "accepted") {
        // What the host holds for that draft changed: a read begun before this is stale.
        bumpHost(send.draftId);
        drafts.getState().accepted(requestId, sessionId);
        acceptedTracks(send, sessionId);
        // Consuming a saved draft frees a place on the host.
        if (send.draftRef) retryFull();
        // Accepted after all: its rows come back before the turn's frames do.
        if (send.state === "unconfirmed") restoreRows(send, sessionId ?? send.sessionId);
      } else {
        drafts.getState().refused(requestId, reason);
        // Its bubble says it was not sent: the transcript does not say it twice.
        if (send.snapshotId) withdraw(send);
      }
      return true;
    },

    /** Send again: the same snapshot, under a new request id. */
    resend(requestId: string): boolean {
      const store = drafts.getState();
      const nextRequestId = crypto.randomUUID();
      const held = store.sends[requestId];
      if (!held || held.state !== "unconfirmed") return false;
      if (held.sessionId === null) openOwnNewChat(held);
      options.noteTurnSend?.(nextRequestId);
      const next = drafts.getState().resend(requestId, nextRequestId);
      if (!next) return false;
      // The session's tracker waits on the request now sent, not the one replaced.
      root.stores.trackers.getState().rekeyRequest(requestId, nextRequestId);
      restoreRows(next, next.sessionId);
      const correlation = next.sessionId ? undefined : chat.getState().startDraftTurn();
      const message = { ...next.message, ...(correlation ? { draftId: correlation } : {}) };
      const sent = options.send(message);
      // Nothing left: like a closed socket, every send still waiting is held.
      if (!sent) holdPending("disconnected");
      return sent;
    },

    /** Edit: the held send's text and images go back into its own draft, in its own view. */
    edit(requestId: string): void {
      const held = drafts.getState().sends[requestId];
      if (!held || held.state !== "unconfirmed") return;
      if (held.sessionId === null) openOwnNewChat(held);
      drafts.getState().editSend(requestId);
    },

    /**
     * Check again: the session's recovery envelope says whether the host
     * accepted this request. A first message has no session to ask about.
     */
    async check(requestId: string): Promise<void> {
      const send = drafts.getState().sends[requestId];
      if (!send || send.state !== "unconfirmed") return;
      const sessionId = send.sessionId;
      if (!sessionId || root.stores.trackers.getState().recoverySupported !== true) {
        drafts
          .getState()
          .setChecked(requestId, "cant_check", sessionId ? "host too old" : "no session yet");
        return;
      }
      drafts.getState().setChecked(requestId, "checking");
      const result = await root.api.sessionRecovery(sessionId, {
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      if (disposed) return;
      const current = drafts.getState().sends[requestId];
      if (!current || current.state !== "unconfirmed") return;
      if (!result.ok) {
        const reason =
          result.reason === "host_too_old"
            ? "host too old"
            : result.reason === "session_not_found"
              ? "session not found"
              : result.reason === "unauthorized"
                ? "not authorized"
                : "host unreachable";
        drafts.getState().setChecked(requestId, "cant_check", reason);
        return;
      }
      if (result.recovery.latest.requestId === requestId) {
        bumpHost(current.draftId);
        drafts.getState().accepted(requestId, sessionId);
        acceptedTracks(current, sessionId);
        root.stores.trackers.getState().accepted([requestId]);
        // It is a normal turn: the transcript reads it from the host.
        options.send({ type: "session_resume", sessionId });
        return;
      }
      // No acceptance on record at all: this request was not accepted. The
      // snapshot returns, and Edit or Delete… are offered (rev 5 §2).
      if (current.snapshotId && result.recovery.revision === 0) {
        drafts.getState().refused(requestId);
        const draftId = drafts.getState().sendDraftId(requestId) ?? current.draftId;
        drafts
          .getState()
          .patchSnapshot(
            draftId,
            current.snapshotId,
            { why: { kind: "failed", reason: "The brain has no record of it." } },
            true,
          );
        return;
      }
      // Another request is the latest: this one may have been accepted
      // before it, or never. That proves neither (D52 §6 names only the latest).
      drafts.getState().setChecked(requestId, "cant_check", "the host's latest is another message");
    },

    /**
     * Send again for a snapshot's send: a new request replaces it. The old
     * snapshot is returned and then left out as its successor is created,
     * so the swap never needs a free slot; only then is the new one sent.
     */
    resendSnapshot(requestId: string): boolean {
      const store = drafts.getState();
      const send = store.sends[requestId];
      if (!send?.snapshotId || send.state !== "unconfirmed") return false;
      const draftId = store.sendDraftId(requestId) ?? send.draftId;
      const nextRequestId = crypto.randomUUID();
      options.noteTurnSend?.(nextRequestId);
      const { draftRef: _r, attachmentRefs: _a, ...template } = send.message;
      store.resendSnapshot(draftId, send.snapshotId, {
        snapshotId: crypto.randomUUID(),
        requestId: nextRequestId,
        message: { ...template, requestId: nextRequestId },
      });
      root.stores.trackers.getState().rekeyRequest(requestId, nextRequestId);
      // The old request is abandoned here: an answer for it now finds nothing.
      drafts.getState().abandonSend(requestId);
      schedule(draftId, 0);
      return true;
    },

    /**
     * Check again for a draft save whose answer was lost (#3155, rev 5 §1):
     * one read of the draft, never a save. When the host's revision is the
     * one that save would have made, with the same text, images, original
     * bindings and snapshot list, the host stored it, and the draft takes it
     * as acknowledged. Anything else changes nothing here; the save's own
     * retries go on as before.
     */
    async checkSave(
      draftId: string,
    ): Promise<"saved" | "not_saved" | "changed" | "unreachable" | "none"> {
      const attempt = unanswered.get(draftId);
      if (!attempt || disposed) return "none";
      const seq = hostSeq.get(draftId) ?? 0;
      const read = await api.get(draftId);
      if (disposed) return "none";
      // Another answer arrived while the read was out: it is the newer evidence.
      if (unanswered.get(draftId) !== attempt || (hostSeq.get(draftId) ?? 0) !== seq)
        return "changed";
      if (!read.ok)
        return read.status === 404 || read.status === 410
          ? attempt.ifMatch === 0
            ? "not_saved"
            : "changed"
          : "unreachable";
      const host = read.value;
      if (host.revision === attempt.ifMatch) return "not_saved";
      const same = (a: readonly string[], b: readonly string[]) =>
        a.length === b.length && a.every((x, i) => x === b[i]);
      const snapshots = (host.snapshots ?? []).map(
        (x) => `${x.snapshotId}:${x.state}:${x.fileIds.join(",")}`,
      );
      const sent = (attempt.body.snapshots ?? []).map(
        (x) => `${x.snapshotId}:${x.state}:${x.fileIds.join(",")}`,
      );
      const stored =
        host.revision === attempt.ifMatch + 1 &&
        host.text === attempt.body.text &&
        same(
          host.attachments.map((a) => a.attachmentId),
          attempt.body.attachmentIds,
        ) &&
        same(
          (host.files ?? []).map((f) => f.fileId),
          attempt.body.fileIds ?? [],
        ) &&
        (attempt.body.snapshots === undefined || same(snapshots, sent));
      if (!stored) return "changed";
      const d = drafts.getState().drafts[draftId];
      if (!d) return "none";
      unanswered.delete(draftId);
      saveKeys.delete(draftId);
      failures.delete(draftId);
      bumpHost(draftId);
      drafts.getState().saved(
        draftId,
        {
          revision: host.revision,
          edit: attempt.complete ? attempt.edit : -1,
          sessionId: attempt.body.sessionId,
          attachmentIds: attempt.body.attachmentIds,
          ...(attempt.body.fileIds ? { fileIds: attempt.body.fileIds } : {}),
          ...(attempt.body.snapshots ? { snapshots: attempt.body.snapshots } : {}),
          updatedAt: host.updatedAt,
        },
        attempt.uploads,
      );
      if (attempt.body.snapshots) advanceSnapshots(draftId);
      return "saved";
    },

    /** Send on a paused snapshot (a hold restored after reload): only now, and only by this tap. */
    sendPaused(draftId: string, snapshotId: string): void {
      const d = drafts.getState().drafts[draftId];
      const s = d && draftSnapshots(d).find((x) => x.snapshotId === snapshotId);
      if (!d || !s || s.state !== "held" || !s.paused) return;
      options.noteTurnSend?.(s.requestId);
      drafts.getState().patchSnapshot(draftId, snapshotId, {
        paused: false,
        state: "dispatched",
        dispatch: "due",
        message: s.message ?? frameFor(d, s),
      });
      schedule(draftId, 0);
    },

    dispose(): void {
      disposed = true;
      refusals.clear();
      for (const timer of reconcileTimers.values()) clearTimeout(timer);
      reconcileTimers.clear();
      recoveries.clear();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const retry of orphanRetries.values()) clearTimeout(retry.timer);
      if (refreshRetry) clearTimeout(refreshRetry.timer);
      orphanRetries.clear();
      unsubscribeDrafts();
      unsubscribeFrames();
      unsubscribeConnection();
      unsubscribeView();
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", onVisible);
      if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
      if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
      if (fullTimer) clearTimeout(fullTimer);
      unsubscribeFull();
    },
  };
}

export type DraftClient = ReturnType<typeof createDraftClient>;
