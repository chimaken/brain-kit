import { followDraftTarget } from "../../lib/draft-target.js";
import { AssociateRecordings } from "./associate-recordings.js";
import type { BrainUiRoot } from "../../root.js";
import { Fragment, useEffect, useRef, useState, useCallback, type RefObject } from "react";
import { Button, RecordingRow, Tray } from "@schlessera/brain-ui-kit";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";
import { accountPartition } from "../../lib/local-partitions.js";
import {
  recordingTime,
  TRANSCRIPT_CHANGED,
  RECORDING_UNAVAILABLE,
  type RecordingStore,
  type Recording,
} from "../../lib/recordings.js";
import type { VoiceProvidersResponse } from "@schlessera/brain-ui-sdk/protocol";
import {
  freshDiscovery,
  invalidateDiscovery,
  loadDiscovery,
  providerLabel,
  type DictationProvider,
} from "../../voice/dictation-providers.js";
import { useVoiceStore } from "../../voice/voice-store.js";
import { formatBytes } from "../../lib/format-bytes.js";
import { recordingClock, recordingDuration } from "./recording-labels.js";

export const SAVED_AUDIO_UNAVAILABLE =
  "Transcribing saved recordings isn\u0027t available on this server yet. Your recording is kept. Play it back and type, or keep it for later.";
const RETRY_PROVIDER_UNAVAILABLE =
  "The service that made the failed attempt isn\u0027t available on this host, so it can\u0027t be retried. Your recording is kept.";
export const ACCEPT_FAILED = "Couldn\u0027t save your draft on this device. The recording is kept.";
const EMPTY_ROWS: Recording[] = [];

/**
 * Which service a saved recording would go to (#3709, plan §5). The
 * effective dictation provider when it can transcribe saved audio; otherwise
 * an explicit choice among the registered providers that can, for this
 * recording only; otherwise nothing. A retry stays with the service its
 * failed attempt used.
 */
type SavedAudioRoute =
  | { kind: "fixed"; provider: DictationProvider }
  | { kind: "choose"; lead: string; options: DictationProvider[] }
  | { kind: "none" };

function savedAudioRoute(
  snapshot: VoiceProvidersResponse,
  retryProvider?: string | null,
): SavedAudioRoute {
  const capable = snapshot.providers.filter(
    (provider) => provider.capabilities.savedAudio === true,
  );
  if (retryProvider) {
    const original = capable.find((provider) => provider.id === retryProvider);
    return original ? { kind: "fixed", provider: original } : { kind: "none" };
  }
  const effective = snapshot.providers.find(
    (provider) => provider.id === snapshot.dictation.effective,
  );
  if (effective?.capabilities.savedAudio) return { kind: "fixed", provider: effective };
  if (!capable.length) return { kind: "none" };
  return {
    kind: "choose",
    lead: effective
      ? `${providerLabel(effective)} can\u0027t transcribe saved recordings.`
      : "Your dictation service isn\u0027t set.",
    options: capable,
  };
}

/** Readable partitions only. Auth changes hide stale async results before paint. */
export function RecordingsTray({
  composerRef,
  onAccepted,
}: {
  composerRef?: RefObject<HTMLDivElement | null>;
  onAccepted?: () => void;
}) {
  const root = useBrainUiRoot();
  const account = useRootStore("connection", (s) => s.accountKey);
  const offline = useRootStore("connection", (s) => s.wsStatus !== "connected");
  const [inventory, setInventory] = useState<{
    account: string | null;
    rows: Recording[];
    removed: string[];
  }>({ account, rows: [], removed: [] });
  const [open, setOpen] = useState(false);
  const [associateRoot, setAssociateRoot] = useState<BrainUiRoot | null>(null);
  const [notice, setNotice] = useState("");
  const [noticeScope, setNoticeScope] = useState({ root, account });
  if (noticeScope.root !== root || noticeScope.account !== account) {
    setNoticeScope({ root, account });
    setNotice("");
  }
  const tray = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLButtonElement>(null);
  const focusComposer = useCallback(() => {
    const field =
      composerRef?.current?.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(field.value.length, field.value.length);
  }, [composerRef]);
  useEffect(() => {
    const store = root.recordings;
    if (!store) return;
    let live = true;
    let serial = 0;
    const readable = account
      ? [accountPartition(account), "unassigned" as const]
      : ["unassigned" as const];
    const refresh = async (recover = false) => {
      const generation = ++serial;
      const rows: Recording[] = [];
      const removed: string[] = [];
      for (const partition of readable) {
        if (recover) {
          try {
            const result = await store.recover(partition);
            rows.push(...result.recordings);
            if (result.removedMessage) removed.push(result.removedMessage);
            continue;
          } catch {
            /* A live recorder owns recovery; its committed inventory is still readable. */
          }
        }
        rows.push(...(await store.list(partition)));
      }
      if (live && root.stores.connection.getState().accountKey === account)
        setInventory((current) => {
          const notices = recover ? removed : current.account === account ? current.removed : [];
          if (generation !== serial)
            return recover && current.account === account
              ? { ...current, removed: notices }
              : current;
          return {
            account,
            rows: rows
              .filter((r) => r.state !== "recording")
              .sort(
                (a, b) =>
                  Number(a.partition === "unassigned") - Number(b.partition === "unassigned") ||
                  (b.createdAt ?? 0) - (a.createdAt ?? 0),
              ),
            removed: notices,
          };
        });
    };
    const update = () => {
      void refresh().catch(() => {});
    };
    const unwatch = store.subscribe(update);
    void refresh(true).catch(() => {});
    return () => {
      live = false;
      unwatch();
    };
  }, [root, account]);
  const rows = inventory.account === account ? inventory.rows : EMPTY_ROWS;
  const focusAfterRef = useRef<string | null>(null);
  useEffect(() => {
    const focusAfter = focusAfterRef.current;
    if (focusAfter === null) return;
    if (rows.some((r) => r.id === focusAfter)) return;
    focusAfterRef.current = null;
    const next = !open ? null : tray.current?.querySelector<HTMLElement>("[data-recording-focus]");
    (next ?? header.current)?.focus({ preventScroll: true });
    if (!rows.length) focusComposer();
  }, [rows, focusComposer, open]);
  const remove = async (row: Recording) => {
    const nodes = [
      ...(tray.current?.querySelectorAll<HTMLElement>("[data-recording-focus]") ?? []),
    ];
    const at = nodes.findIndex((n) => n.dataset.recordingFocus === row.id);
    const nextId = nodes[at + 1]?.dataset.recordingFocus;
    await root.recordings!.discard(row.partition, row.id);
    if (!(nextId && open) && !(rows.length > 1)) {
      focusAfterRef.current = row.id;
    }
    setInventory((current) => ({ ...current, rows: current.rows.filter((r) => r.id !== row.id) }));
    if (nextId && open) nodes[at + 1]?.focus({ preventScroll: true });
    else if (rows.length > 1) header.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <div className="sr-only" aria-live="polite" data-recording-live="">
        {notice}
      </div>
      {inventory.account === account &&
        inventory.removed.map((text) => (
          <p key={text} className="text-xs text-muted-foreground">
            {text}
          </p>
        ))}
      {rows.length > 0 && (
        <div
          ref={tray}
          className="mb-2"
          data-recordings-tray=""
          style={{ maxWidth: 720, marginInline: "auto" }}
        >
          {/* A bounded panel whose header carries the count and size (#3253). Its
          body stays mounted while closed, so playback and edits survive. */}
          <Tray
            ref={header}
            icon="mic"
            label={`On this device · ${rows.length} ${rows.length === 1 ? "recording" : "recordings"} · ${formatBytes(rows.reduce((n, r) => n + r.bytes, 0))}`}
            open={open}
            onOpenChange={setOpen}
            maxHeight="40vh"
          >
            <p className="px-1 text-xs text-muted-foreground">
              Kept in this browser. Not protected from someone who can use this device.
            </p>
            {rows.map((row, i) => (
              <Fragment key={`${row.partition}/${row.id}`}>
                {row.partition === "unassigned" && rows[i - 1]?.partition !== "unassigned" && (
                  <p className="px-1 text-xs text-muted-foreground">Not linked to an account</p>
                )}
                <RecordingItem
                  onAssociate={account ? () => setAssociateRoot(root) : undefined}
                  row={row}
                  offline={offline}
                  onDiscard={() => remove(row)}
                  onAccepted={() => {
                    setNotice("Added to your draft. The recording was deleted from this device.");
                    onAccepted?.();
                    setTimeout(focusComposer, 0);
                  }}
                />
              </Fragment>
            ))}
          </Tray>
        </div>
      )}
      {associateRoot === root && account && (
        <AssociateRecordings onClose={() => setAssociateRoot(null)} />
      )}
    </>
  );
}

/** Rows waiting on each recordings store's transcriptions, and the one poll they share (#5264). */
const transcriptionPolls = new WeakMap<
  RecordingStore,
  { rows: number; timer: ReturnType<typeof setInterval> }
>();

/**
 * One transcription poll per recordings store, every two seconds, however
 * many rows are transcribing: each sync reads them all. The poll stops with
 * the last row that waits on it.
 */
function pollTranscriptions(recordings: RecordingStore): () => void {
  let poll = transcriptionPolls.get(recordings);
  if (!poll) {
    // A sync that fails is tried again on the next beat.
    poll = {
      rows: 0,
      timer: setInterval(() => void recordings.syncTranscriptions().catch(() => undefined), 2000),
    };
    transcriptionPolls.set(recordings, poll);
  }
  const own = poll;
  own.rows++;
  return () => {
    if (--own.rows > 0) return;
    clearInterval(own.timer);
    if (transcriptionPolls.get(recordings) === own) transcriptionPolls.delete(recordings);
  };
}

export function RecordingItem({
  row,
  offline,
  onDiscard,
  onAccepted,
  onAssociate,
  localOnly = false,
  store,
}: {
  onAssociate?: () => void;
  row: Recording;
  offline: boolean;
  onDiscard: () => Promise<void>;
  onAccepted: () => void;
  localOnly?: boolean;
  store?: RecordingStore;
}) {
  const root = useBrainUiRoot();
  const recordings = store ?? root.recordings!;
  const [confirm, setConfirm] = useState(false);
  // The root's discovery, as Settings and every take see it: a change of
  // service or availability reaches every item, collapsed or not.
  const discovered = useVoiceStore((s) => s.discovery?.snapshot ?? null);
  // An open confirmation keeps the route it disclosed until it uploads or is
  // cancelled; a later change of service needs a new, explicit confirmation.
  const [confirmation, setConfirmation] = useState<SavedAudioRoute | null>(null);
  const uploadConfirm = confirmation !== null;
  // The per-recording choice when the dictation service can't transcribe saved audio. Never saved.
  const [chosen, setChosen] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [confirmScope, setConfirmScope] = useState({
    root,
    recordings,
    localOnly,
    offline,
    partition: row.partition,
    id: row.id,
  });
  if (
    confirmScope.root !== root ||
    confirmScope.recordings !== recordings ||
    confirmScope.localOnly !== localOnly ||
    confirmScope.offline !== offline ||
    confirmScope.partition !== row.partition ||
    confirmScope.id !== row.id
  ) {
    setConfirmScope({
      root,
      recordings,
      localOnly,
      offline,
      partition: row.partition,
      id: row.id,
    });
    setConfirmation(null);
    setChosen(null);
  }
  useEffect(() => {
    let live = true;
    if (localOnly || offline || row.partition === "unassigned") return;
    // Read-only discovery: it names the services, it mints and sends nothing.
    void loadDiscovery(root)
      .then(async () => {
        if (live) await recordings.syncTranscriptions();
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [root, recordings, localOnly, offline, row.partition, row.id]);

  const [text, setText] = useState(row.transcript ?? "");
  const [error, setError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (row.state !== "transcribing" || busy || offline || localOnly) return;
    return pollTranscriptions(recordings);
  }, [row.state, busy, offline, localOnly, recordings]);
  const active = useRef(false);
  const chain = useRef(Promise.resolve());
  const observedTranscript = useRef(row.transcript);
  const dirty = useRef(false);
  const editVersion = useRef(0);
  const [savedVersion, setSavedVersion] = useState(0);
  useEffect(() => {
    if (
      row.state === "accepted" ||
      (!dirty.current && observedTranscript.current !== row.transcript)
    ) {
      setText(row.transcript ?? "");
      observedTranscript.current = row.transcript;
    }
  }, [row.state, row.transcript, savedVersion]);
  const mounted = useRef(true);
  const keep = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const playback = useRef<{ url: string; revoke(): void } | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (confirm) keep.current?.querySelector<HTMLElement>("[role=button]")?.focus();
  }, [confirm]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      playback.current?.revoke();
    };
  }, []);
  const name = `recording from ${recordingClock(row)}, ${recordingDuration(row)}`;
  const run = async (fn: () => Promise<void>) => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      await chain.current.catch(() => {});
      await fn();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "The recording is kept.");
    } finally {
      active.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const play = () =>
    void run(async () => {
      playback.current?.revoke();
      const audio = await recordings.playback(row.partition, row.id);
      if (!mounted.current) {
        audio.revoke();
        return;
      }
      playback.current = audio;
      setUrl(audio.url);
    });
  const accept = () => {
    const chat = root.stores.chat.getState();
    const draftId = root.stores.drafts.getState().idFor(chat.activeSessionId);
    const sessionId = chat.activeSessionId;
    const version = editVersion.current;
    const authEpoch = root.authLock.epoch();
    const target = followDraftTarget(root.stores.drafts, draftId, sessionId);
    void run(async () => {
      try {
        if (
          authEpoch !== root.authLock.epoch() ||
          root.authLock.state.getState().phase !== "active"
        )
          throw new Error(ACCEPT_FAILED);
        try {
          await chain.current;
        } catch (error) {
          if (!dirty.current) throw error;
          // Retry the displayed correction after a failed input transaction.
          // Never swallow that failure and accept the older stored text.
          chain.current = recordings.saveTranscript(row.partition, row.id, text);
          await chain.current;
          if (editVersion.current === version) {
            dirty.current = false;
            if (mounted.current) setSaveError("");
          }
          if (mounted.current) setSavedVersion(version);
        }
        const owner = target.current();
        await recordings.accept(row.partition, row.id, owner.draftId, owner.sessionId, text);
      } catch (error) {
        throw new Error(
          error instanceof Error &&
            (error.message === TRANSCRIPT_CHANGED || error.message === RECORDING_UNAVAILABLE)
            ? error.message
            : ACCEPT_FAILED,
        );
      }
      onAccepted();
    }).finally(target.dispose);
  };
  const retry =
    row.transcription?.status === "failed" &&
    row.transcription.failure?.retryable &&
    row.transcription.retryCount < 3
      ? row.transcription.attemptId
      : undefined;
  const retryProvider = retry ? row.transcription?.providerId : undefined;
  const available: SavedAudioRoute = discovered
    ? savedAudioRoute(discovered, retryProvider)
    : { kind: "none" };
  const route = confirmation ?? available;
  const target =
    route.kind === "fixed"
      ? route.provider
      : route.kind === "choose"
        ? route.options.find(
            (option) =>
              option.id === (chosen ?? (route.options.length === 1 ? route.options[0]!.id : null)),
          )
        : undefined;
  const provider = route.kind !== "none";
  /** A new confirmation names the service current discovery resolves now. */
  const openConfirmation = () => {
    setError("");
    setChosen(null);
    const current = freshDiscovery(root);
    if (current) {
      setConfirmation(savedAudioRoute(current, retryProvider));
      return;
    }
    void loadDiscovery(root).then(
      (snapshot) => {
        const next = savedAudioRoute(snapshot, retryProvider);
        if (mounted.current && next.kind !== "none") setConfirmation(next);
      },
      () => {
        if (mounted.current)
          setError(
            "Couldn\u0027t check which service transcribes recordings. The recording is kept.",
          );
      },
    );
  };
  const terminal =
    !!row.transcription &&
    (row.transcription.status === "outcome_unknown" ||
      row.transcription.status === "consumed" ||
      (row.transcription.status === "failed" && !retry));
  const working = busy || row.state === "transcribing";
  return (
    <div tabIndex={-1} data-recording-focus={row.id} aria-label={name}>
      <RecordingRow
        time={recordingClock(row)}
        length={recordingTime(row.durationMs)}
        durationLabel={recordingDuration(row)}
        state={row.state}
        savedThrough={recordingTime(row.savedThroughMs)}
        interrupted={row.interruptedAt !== undefined}
        offline={offline}
      >
        {!localOnly && (row.state === "transcript-ready" || row.state === "accepted") && (
          <>
            <label className="mt-2 block text-xs text-muted-foreground">
              Transcript · from {recordingClock(row)} recording
              <textarea
                aria-label={`Transcript of ${name}`}
                value={text}
                disabled={busy || row.state === "accepted"}
                className="mt-1 block min-h-24 w-full rounded-lg border border-border bg-background p-2 text-sm text-foreground"
                onChange={(event) => {
                  const value = event.target.value;
                  setText(value);
                  dirty.current = true;
                  const version = ++editVersion.current;
                  // Input writes serialize. Acceptance waits for the newest edit;
                  // a failed edit prevents acceptance of older stored text.
                  chain.current = chain.current
                    .catch(() => {})
                    .then(() => recordings.saveTranscript(row.partition, row.id, value));
                  void chain.current.then(
                    () => {
                      if (version === editVersion.current) {
                        dirty.current = false;
                        if (mounted.current) setSaveError("");
                      }
                      if (mounted.current) setSavedVersion(version);
                    },
                    () => {
                      if (mounted.current)
                        setSaveError(
                          "Couldn\u0027t save the transcript on this device. The recording is kept.",
                        );
                    },
                  );
                }}
              />
            </label>
            <p className="mt-2 text-xs text-muted-foreground">
              The recording stays on this device until you accept or discard.
            </p>
          </>
        )}
        {!localOnly &&
          provider &&
          !offline &&
          row.partition !== "unassigned" &&
          !terminal &&
          !["transcript-ready", "accepted", "transcribing"].includes(row.state) &&
          !uploadConfirm && (
            <div className="mt-2">
              <Button
                label={retry ? "Retry" : "Transcribe"}
                ariaLabel={`${retry ? "Retry transcription of" : "Transcribe"} ${name}`}
                block={false}
                reach
                disabled={busy || !row.chunkCount}
                onClick={openConfirmation}
              />
            </div>
          )}
        {uploadConfirm && provider && !offline && (
          <div role="group" aria-label={`Upload ${name}`} className="mt-2">
            {route.kind === "choose" ? (
              <fieldset className="min-w-0">
                <legend className="text-xs">
                  {route.lead} Upload this recording ({recordingTime(row.durationMs)} ·{" "}
                  {formatBytes(row.bytes)}) to your server, which sends it to the service you
                  choose. Transcribe with:
                </legend>
                <div className="mt-1 flex flex-col">
                  {route.options.map((option) => (
                    <label key={option.id} className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name={`transcribe-with-${row.id}`}
                        checked={target?.id === option.id}
                        disabled={busy}
                        onChange={() => setChosen(option.id)}
                        className="h-5 w-5"
                      />
                      {providerLabel(option)}
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : (
              <p className="text-xs">
                Upload this recording ({recordingTime(row.durationMs)} · {formatBytes(row.bytes)})
                to your server for transcription? Your server sends it to{" "}
                {target ? providerLabel(target) : "your dictation service"}.
              </p>
            )}
            <div className="mt-2 flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
              <Button
                label="Upload and transcribe"
                block={false}
                reach
                disabled={busy || !target}
                onClick={() => {
                  if (!target) return;
                  const confirmed = target.id;
                  setConfirmation(null);
                  setChosen(null);
                  setUploadPercent(0);
                  // The upload names the service this confirmation showed; the server uses exactly that one.
                  void run(async () => {
                    try {
                      await recordings.transcribe(
                        row.partition,
                        row.id,
                        setUploadPercent,
                        retry,
                        confirmed,
                      );
                    } catch (error) {
                      // The host no longer has that service: learn what it has now.
                      // Nothing is retried; the next upload is confirmed afresh.
                      if (
                        (error as { code?: unknown } | null)?.code === "speech_provider_unavailable"
                      ) {
                        invalidateDiscovery(root);
                        void loadDiscovery(root, { force: true }).catch(() => {});
                      }
                      throw error;
                    }
                  }).finally(() => {
                    if (mounted.current) setUploadPercent(null);
                  });
                }}
              />
              <Button
                label="Cancel"
                tone="ghost"
                block={false}
                reach
                disabled={busy}
                onClick={() => {
                  setConfirmation(null);
                  setChosen(null);
                }}
              />
            </div>
          </div>
        )}
        {((busy && uploadPercent !== null) || row.state === "transcribing") && (
          <p role="status" className="mt-2 text-xs">
            {busy && uploadPercent !== null && uploadPercent < 100
              ? `Uploading… ${uploadPercent}%`
              : "Transcribing…"}
          </p>
        )}
        {row.transcriptionMessage && (
          <p role="status" className="mt-2 text-xs">
            {row.transcriptionMessage}
          </p>
        )}
        <div ref={actions} className="mt-2 flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
          {!localOnly &&
            (row.state === "transcript-ready" || row.state === "accepted") &&
            row.partition !== "unassigned" && (
              <Button
                label="Add to draft"
                ariaLabel={`Add transcript of ${name} to draft`}
                block={false}
                reach
                disabled={working || !text.trim()}
                onClick={accept}
              />
            )}
          {!localOnly && row.partition === "unassigned" && onAssociate && (
            <Button
              label="Add to my account…"
              block={false}
              reach
              disabled={busy}
              onClick={onAssociate}
            />
          )}
          <Button
            label="Play"
            ariaLabel={`Play ${name}`}
            tone="ghost"
            block={false}
            reach
            disabled={working || row.chunkCount === 0}
            onClick={play}
          />
          <Button
            label="Discard…"
            ariaLabel={`Discard ${name}`}
            tone="quiet"
            block={false}
            reach
            disabled={working}
            onClick={() => setConfirm(true)}
          />
        </div>
        {row.chunkCount === 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            Audio is no longer available on this device. Your transcript is kept.
          </p>
        )}
        {url && (
          <audio
            controls
            autoPlay
            src={url}
            aria-label={`Playback of ${name}`}
            className="mt-2 w-full"
          />
        )}
        {confirm && (
          <div role="group" aria-label={`Delete ${name}`} className="mt-2">
            <p className="text-xs">Delete the recording and its transcript from this device?</p>
            <div className="mt-2 flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
              <Button
                label="Delete"
                ariaLabel={`Delete ${name}`}
                tone="danger"
                block={false}
                reach
                disabled={busy}
                onClick={() => void run(onDiscard)}
              />
              <div ref={keep}>
                <Button
                  label="Keep"
                  tone="ghost"
                  block={false}
                  reach
                  disabled={busy}
                  onClick={() => {
                    setConfirm(false);
                    setTimeout(
                      () =>
                        actions.current
                          ?.querySelector<HTMLElement>('[aria-label^="Discard recording"]')
                          ?.focus(),
                      0,
                    );
                  }}
                />
              </div>
            </div>
          </div>
        )}
        {!localOnly && (offline || !provider) && (
          <p className="mt-2 text-xs text-muted-foreground">
            {offline
              ? "Transcribe · needs the host"
              : retry && discovered
                ? RETRY_PROVIDER_UNAVAILABLE
                : SAVED_AUDIO_UNAVAILABLE}
          </p>
        )}
        {saveError && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {saveError}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {error}
          </p>
        )}
      </RecordingRow>
    </div>
  );
}
