import { CodeChanges } from "./code-changes.js";
import { ScopeCapCard, scopeReceiptText, scopeNumber } from "./scope-cap-card.js";
import {
  Button,
  DiffBlock,
  Disclosure,
  GoogleJournalCalls,
  googleOperationWords,
  IconButton,
  Overlay,
} from "@schlessera/brain-ui-kit";
import type {
  JournalOutwardAction,
  TurnJournalChange,
  TurnJournalDetails,
  TurnJournalSummary,
} from "@schlessera/brain-ui-sdk/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { JournalCoverage } from "./journal-coverage.js";
import { turnJournalChangeCount } from "./turn-journal-count.js";
import { useBrainUiRoot } from "../../root-context.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useTurnRevert } from "./use-turn-revert.js";
import { computeDiffRows, diffText } from "../../lib/diff.js";
import { ApifyTurnCost, ApifyTurnNotice, useApifyTurn } from "./apify-turn-cost.js";
import { usd } from "../../lib/apify.js";

/** One initially collapsed receipt for a host turn, including known no-change turns. */
export function TurnJournal({
  turnId,
  summary,
  live = false,
}: {
  turnId?: string;
  summary?: TurnJournalSummary;
  live?: boolean;
}) {
  const root = useBrainUiRoot();
  const sessionId = useChatStore((state) => state.activeSessionId);
  const [cardScope, setCardScope] = useState({ turnId, sessionId });
  if (cardScope.turnId !== turnId) {
    setCardScope({ turnId, sessionId });
  }
  const cardSession = cardScope.turnId === turnId ? cardScope.sessionId : sessionId;
  const [open, setOpen] = useState(false);
  const [factsOpen, setFactsOpen] = useState(false),
    factsId = useId();
  const [retainedDetails, setDetails] = useState<TurnJournalDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<TurnJournalChange | null>(null);
  const [preview, setPreview] = useState<{
    inline: boolean;
    before?: string;
    after?: string;
    reason?: string;
  } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [otherSequence, setOtherSequence] = useState<number | null>(null);
  const wrapper = useRef<HTMLDivElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    trigger = useRef<HTMLElement | null>(null),
    liveRegion = useRef<HTMLSpanElement>(null);
  const state = summary?.state ?? "unrecorded";
  const readable =
    !!sessionId && !!turnId && state !== "unknown" && state !== "unrecorded" && state !== "expired";
  const [prevTurnKey, setPrevTurnKey] = useState({ sessionId, turnId });
  if (prevTurnKey.sessionId !== sessionId || prevTurnKey.turnId !== turnId) {
    setPrevTurnKey({ sessionId, turnId });
    setDetails(null);
    setSelected(null);
    setPreview(null);
    setPreviewError(null);
    setOpen(false);
    setFactsOpen(false);
  }
  if (!readable && selected !== null) {
    setSelected(null);
  }
  const [prevLoadKey, setPrevLoadKey] = useState({
    root,
    sessionId,
    turnId,
    open,
    readable,
    observedAt: summary?.observedAt,
    changedFiles: summary?.changedFiles,
    keptFiles: summary?.keptFiles,
    state,
  });
  if (
    prevLoadKey.root !== root ||
    prevLoadKey.sessionId !== sessionId ||
    prevLoadKey.turnId !== turnId ||
    prevLoadKey.open !== open ||
    prevLoadKey.readable !== readable ||
    prevLoadKey.observedAt !== summary?.observedAt ||
    !Object.is(prevLoadKey.changedFiles, summary?.changedFiles) ||
    !Object.is(prevLoadKey.keptFiles, summary?.keptFiles) ||
    prevLoadKey.state !== state
  ) {
    setPrevLoadKey({
      root,
      sessionId,
      turnId,
      open,
      readable,
      observedAt: summary?.observedAt,
      changedFiles: summary?.changedFiles,
      keptFiles: summary?.keptFiles,
      state,
    });
    setError(null);
  }
  const [prevPreviewKey, setPrevPreviewKey] = useState({
    root,
    sessionId,
    turnId,
    selected,
    readable,
  });
  if (
    prevPreviewKey.root !== root ||
    prevPreviewKey.sessionId !== sessionId ||
    prevPreviewKey.turnId !== turnId ||
    prevPreviewKey.selected !== selected ||
    prevPreviewKey.readable !== readable
  ) {
    setPrevPreviewKey({ root, sessionId, turnId, selected, readable });
    setPreview(null);
    setPreviewError(null);
  }
  const details =
    readable && retainedDetails?.sessionId === sessionId && retainedDetails.turnId === turnId
      ? retainedDetails
      : null;
  const revert = useTurnRevert(
    sessionId,
    turnId,
    readable && state !== "recording" && summary?.actor !== "voice",
    open,
    () =>
      trigger.current?.isConnected
        ? trigger.current
        : (wrapper.current?.querySelector<HTMLElement>("summary,button") ?? null),
  );
  useEffect(() => {
    if (!open || !readable) return;
    const controller = new AbortController();
    root.api
      .turnJournal(sessionId!, turnId!, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setDetails(value);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("Couldn't load retained changes. Close and reopen to try again.");
      });
    return () => controller.abort();
  }, [
    root,
    sessionId,
    turnId,
    open,
    readable,
    summary?.observedAt,
    summary?.changedFiles,
    summary?.keptFiles,
    state,
  ]);
  useEffect(() => {
    if (!selected || !sessionId || !turnId || !readable) return;
    const controller = new AbortController();
    root.api
      .turnJournalPreview(sessionId, turnId, selected.sequence, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setPreview(value);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setPreviewError(
            "This retained version is unavailable. Close the reader and reopen to try again.",
          );
      });
    return () => controller.abort();
  }, [root, sessionId, turnId, selected, readable]);
  const changes = turnJournalChangeCount(summary);
  const steering =
    summary?.steeringFiles == null ? "Steering unknown" : `${summary.steeringFiles} steering`;
  const cost =
    summary?.costUsd == null
      ? "Cost unknown"
      : `${summary.costIsEstimate ? "Estimated " : ""}$${summary.costUsd.toFixed(4)}`;
  const budget = summary?.budget;
  const apify = useApifyTurn(budget, sessionId, turnId);
  // Apify stays its own figure beside inference, never folded into one exact sum (#3163).
  const apifyLabel =
    apify.share.state === "unknown"
      ? " + Apify unknown"
      : apify.share.state === "known" && apify.share.apifyUsd > 0
        ? ` + Apify estimate ${usd(apify.share.apifyUsd)}`
        : "";
  const budgetLabel = budget?.scopes.some((item) => item.blocked)
    ? "Budget reached"
    : budget?.scopes.some((item) => item.warning)
      ? "Budget warning"
      : budget
        ? "Inference limits"
        : summary?.scope
          ? "Scope limits recorded"
          : "Limits unknown";
  const label = `${changes} · ${steering} · ${cost}${apifyLabel} · ${budgetLabel}${state === "recording" ? " · Recording" : state === "partial" ? " · Incomplete" : state === "expired" ? " · Details expired" : state === "unrecorded" || state === "unknown" ? " · Unrecorded" : ""}`;
  // Equal text does not update the live region; authoritative cost/state
  // changes do. Never retain another session's or expired turn's status.
  const announcement =
    live && turnId && cardSession === sessionId && ["complete", "partial"].includes(state)
      ? `Turn journal: ${changes} · ${cost}. ${state === "partial" ? "Incomplete." : ""}`
      : "";
  useEffect(() => {
    const node = liveRegion.current;
    if (node && node.textContent !== announcement) node.textContent = announcement;
  }, [live, announcement]);
  // Each change lands in one group: metadata-only index entries, then ignored paths, then other entries.
  const kept = (change: TurnJournalChange) =>
    !change.before?.metadataOnly &&
    !change.after?.metadataOnly &&
    !change.before?.ignored &&
    !change.after?.ignored &&
    (change.before?.kind ?? change.after?.kind) !== "other";
  const groups = details
    ? ([
        [
          "Steering",
          details.changes.filter((change) => change.class === "steering" && kept(change)),
        ],
        ["Policy", details.changes.filter((change) => change.class === "policy" && kept(change))],
        [
          "Content",
          details.changes.filter(
            (change) => change.class === "content" && !change.scope && kept(change),
          ),
        ],
        [
          "Workspaces",
          details.changes.filter(
            (change) => change.class === "content" && !!change.scope && kept(change),
          ),
        ],
        [
          "Search index · metadata only",
          details.changes.filter(
            (change) => change.before?.metadataOnly || change.after?.metadataOnly,
          ),
        ],
        [
          "Ignored paths · bytes not kept",
          details.changes.filter(
            (change) =>
              !change.before?.metadataOnly &&
              !change.after?.metadataOnly &&
              (change.before?.ignored || change.after?.ignored),
          ),
        ],
        [
          "Other entries · bytes not kept",
          details.changes.filter(
            (change) =>
              !change.before?.metadataOnly &&
              !change.after?.metadataOnly &&
              !change.before?.ignored &&
              !change.after?.ignored &&
              (change.before?.kind ?? change.after?.kind) === "other",
          ),
        ],
      ] as const)
    : [];
  const selectedConflict = selected?.conflict;
  const selectedObservation = selectedConflict?.versions.find(
    (ref) => ref.sequence === selected?.sequence,
  );
  const otherObservations =
    selectedConflict?.versions.filter((ref) => ref.sequence !== selectedObservation?.sequence) ??
    [];
  const otherObservation =
    otherObservations.find((ref) => ref.sequence === otherSequence) ?? otherObservations[0];
  const lastPause = summary?.scope?.receipts.findLast((receipt) => receipt.state === "paused");
  return (
    <div ref={wrapper} className="mt-3 min-w-0" data-turn-journal={turnId ?? "unrecorded"}>
      {live && <span ref={liveRegion} className="sr-only" role="status" aria-live="polite" />}
      {turnId &&
        cardSession &&
        summary?.scope?.receipts.map((receipt) =>
          receipt.state === "paused" && summary.actor === "voice" ? null : (
            <ScopeCapCard
              key={receipt.eventId}
              receipt={receipt}
              turnId={turnId}
              sessionId={cardSession}
              blockedBy={
                receipt.state === "paused" && receipt.eventId !== lastPause?.eventId
                  ? lastPause
                  : undefined
              }
            />
          ),
        )}
      <ApifyTurnNotice state={apify} />
      <Disclosure
        label={label}
        badge={
          summary?.configurationCoverage === "incomplete"
            ? { icon: "unproven", label: "configuration coverage incomplete" }
            : undefined
        }
        open={open}
        onOpenChange={setOpen}
      >
        <div
          className="grid gap-3 text-sm min-w-0"
          style={{ gridTemplateColumns: "minmax(0, 1fr)", overflowWrap: "anywhere" }}
        >
          <div className="flex items-start justify-between gap-2">
            <p>
              {state === "expired"
                ? "Retained details expired. Raw versions and review actions are unavailable."
                : state === "unknown" || state === "unrecorded"
                  ? "No retained journal is available for this turn. Change counts and costs are unknown."
                  : "Only versions observed while this turn was running are retained. Writes overwritten between observations cannot be recovered."}
            </p>
            <IconButton
              icon="fyi"
              size="sm"
              tone="mute"
              name="Turn facts"
              expanded={factsOpen}
              controls={factsId}
              style={{ flex: "none" }}
              onClick={() => setFactsOpen((value) => !value)}
            />
          </div>
          {factsOpen && (
            <div id={factsId} className="grid gap-3 min-w-0">
              {summary?.profile && (
                <p>
                  {summary.actor === "user" ? "Original worker profile" : "Profile"}:{" "}
                  {summary.profile}.{" "}
                  {summary.actor === "voice"
                    ? "Voice turn."
                    : summary.actor === "user"
                      ? "User history operation."
                      : "Interactive turn."}
                </p>
              )}
              <p>Model: {summary?.model ?? "unknown"}.</p>
              {budget ? (
                <div className="grid gap-2" data-inference-budget>
                  <p>
                    Completed-response list-price usage:{" "}
                    {budget.listPriceCostUsd === null
                      ? "unknown"
                      : `${budget.listPriceIsEstimate ? "estimated " : ""}$${budget.listPriceCostUsd.toFixed(4)}`}
                    . This is not a subscription invoice or the effective cost above.
                  </p>
                  <p>{budget.coverage}.</p>
                  {budget.scopes.map((item) => (
                    <p key={item.scope}>
                      {item.scope === "day"
                        ? "UTC day"
                        : item.scope === "session"
                          ? "Conversation lifetime"
                          : "Turn"}
                      :{" "}
                      {item.costUsd === null
                        ? "price unknown"
                        : `$${item.costUsd.toFixed(4)} observed lower bound`}
                      ;{" "}
                      {item.tokens === null
                        ? "tokens unknown"
                        : `${item.tokens.toLocaleString()} tokens`}
                      . Warn ${item.warnUsd}; stop ${item.blockUsd}.
                      {item.warnTokens !== undefined
                        ? ` Unpriced token warning: ${item.warnTokens.toLocaleString()}.`
                        : ""}{" "}
                      Unpriced token stop: {item.blockTokens.toLocaleString()}.
                      {item.apifyUsd !== undefined
                        ? ` Includes up to ${usd(item.apifyUsd)} admitted Apify liability.`
                        : ""}
                      {item.legacyRuns
                        ? " Includes legacy Activity totals; their recorded transcript attribution may be cumulative."
                        : ""}
                      {item.warning ? " Warning threshold reached." : ""}
                      {item.blocked ? " Stop threshold reached." : ""}
                      {item.resetAt ? ` Resets ${new Date(item.resetAt).toISOString()}.` : ""}
                    </p>
                  ))}
                  <p>
                    Measured {new Date(budget.observedAt).toISOString()}. Retained measurements are
                    historical, not the current balance.
                  </p>
                </div>
              ) : (
                <p>Inference limits: unknown.</p>
              )}
              <ApifyTurnCost state={apify} />
              {summary?.scope ? (
                <section className="grid gap-2">
                  <h3>Scope limits</h3>
                  <p>
                    {summary.scope.calls} tool calls · {Number(summary.scope.minutes.toFixed(3))}{" "}
                    min · {summary.scope.changedPaths ?? "Unknown"} distinct changed paths ·{" "}
                    {summary.scope.observedBytes ?? "Unknown"} observed bytes.
                  </p>
                  <p>
                    Ceilings: {summary.scope.limits.tool_calls} calls ·{" "}
                    {summary.scope.limits.minutes} min · {summary.scope.limits.files_changed} paths
                    · {summary.scope.limits.turn_bytes} bytes. Independent hard timeout:{" "}
                    {summary.scope.hardTimeoutMs / 60_000} min. Host resource and storage limits
                    also remain binding.
                  </p>
                  <ul className="grid gap-2">
                    {summary.scope.receipts.map((receipt) => (
                      <li key={receipt.eventId} className="break-words">
                        {scopeReceiptText(receipt)}. Cap:{" "}
                        {scopeNumber(receipt.dimension, receipt.cap)}; observed overshoot:{" "}
                        {receipt.measurement === "unknown"
                          ? "unknown"
                          : scopeNumber(receipt.dimension, receipt.overshoot)}
                        .
                      </li>
                    ))}
                  </ul>
                  <p>
                    Coverage:{" "}
                    {summary.scope.coverage === "partial"
                      ? "Incomplete observation; missing counts are unknown."
                      : "Observed versions in brain, scratch and workspaces; writes overwritten between observations are not captured."}{" "}
                    Distinct paths and bytes may include overlapping writers. Free-space floor:
                    max(5%, 2 GiB), Stop only.
                  </p>
                </section>
              ) : (
                <p>Scope limits: unknown.</p>
              )}
            </div>
          )}
          {summary?.sharedAttribution && (
            <p>
              Overlapping turns shared this writable window. These observations do not identify an
              exclusive writer.
            </p>
          )}
          {state === "partial" && (
            <p>
              Observation stopped before every detail could be retained. Partial work remains; this
              journal cannot fully reverse the turn.
            </p>
          )}
          {budget?.scopes.some((item) => item.blocked) ? (
            <p>Budget stop reached. Details in Turn facts.</p>
          ) : budget?.scopes.some((item) => item.warning) ? (
            <p>Budget warning: a warning threshold was reached. Details in Turn facts.</p>
          ) : null}
          {readable && !details && !error && <p>Loading retained changes…</p>}
          {error && <p role="status">{error}</p>}
          {details && <h3 className="font-medium">What changed</h3>}
          {revert.controls}
          {details?.codeChanges?.map((receipt) => (
            <CodeChanges
              key={receipt.checkout}
              canRevert={
                details.summary.actor === "interactive" || details.summary.actor === "user"
              }
              receipt={receipt}
              sessionId={sessionId!}
              turnId={turnId!}
            />
          ))}
          {details &&
            !details.codeChanges?.length &&
            groups.slice(0, 4).every(([, entries]) => !entries.length) && (
              <p>No retained content, steering, policy or workspace changes.</p>
            )}
          {groups.map(
            ([name, entries]) =>
              entries.length > 0 && (
                <section key={name} className="min-w-0">
                  <h3 className="font-medium">{name}</h3>
                  {name.startsWith("Search index") && (
                    <p>
                      The search index is rebuilt from your notes, so only its size and timestamps
                      were recorded. Its bytes were not kept; it cannot be reviewed or restored, and
                      history revert leaves it for the next rebuild.
                    </p>
                  )}
                  {name.startsWith("Ignored paths") && (
                    <p>
                      These paths match the brain's ignore rules, so only size and timestamps were
                      observed and no bytes were kept. Equal sizes do not mean equal content. The
                      journal does not identify which process wrote them.
                    </p>
                  )}
                  {name.startsWith("Other entries") && (
                    <p>Not a regular file or symlink. Its contents were not kept.</p>
                  )}
                  <ul className="grid gap-2 any-pointer-coarse:gap-y-4 mt-2">
                    {entries.map((change) => (
                      <li
                        key={`${change.sequence}-${change.path}`}
                        data-journal-change={change.path}
                        className="flex flex-wrap items-center justify-between gap-2 min-w-0"
                      >
                        <span className="break-all min-w-0">
                          {change.path}
                          {change.conflict && (
                            <span className="block text-muted-foreground">
                              Conflict: distinct versions observed in a shared window.
                            </span>
                          )}
                          {change.tainted === true && change.taintSourceEventId && (
                            <span className="block text-muted-foreground">
                              Review recommended: recorded untrusted input (source event{" "}
                              {change.taintSourceEventId}).
                            </span>
                          )}{" "}
                          <span className="text-muted-foreground">
                            {change.before?.bytes ?? 0} → {change.after?.bytes ?? 0} bytes
                            {change.before?.ignored || change.after?.ignored ? " · ignored" : ""}
                            {change.actor === "user" ? " · Approved by you" : ""}
                          </span>
                        </span>
                        {!change.before?.metadataOnly &&
                          !change.after?.metadataOnly &&
                          (change.before?.hash ||
                            change.after?.hash ||
                            change.before?.kind === "symlink" ||
                            change.after?.kind === "symlink") && (
                            <span data-journal-review={change.sequence}>
                              <Button
                                label="Review"
                                ariaLabel={`Review ${change.path}`}
                                size="sm"
                                block={false}
                                reach
                                onClick={() => {
                                  trigger.current =
                                    wrapper.current?.querySelector<HTMLElement>(
                                      `[data-journal-review="${change.sequence}"] [role="button"]`,
                                    ) ?? null;
                                  setSelected(change);
                                }}
                              />
                            </span>
                          )}
                      </li>
                    ))}
                  </ul>
                </section>
              ),
          )}
          {!!details?.missing.some(
            (item) => item.reason !== "configuration_inputs_not_fully_identified",
          ) && (
            <section className="grid gap-2 min-w-0">
              <h3 className="font-medium">Retained versions unavailable</h3>
              <p>These observed versions cannot be reviewed or restored.</p>
              {details.missing
                .filter((item) => item.reason !== "configuration_inputs_not_fully_identified")
                .map((item, index) => (
                  <p key={`${item.path}-${index}`} className="break-all">
                    {item.path} ·{" "}
                    {(
                      {
                        interrupted_observation: "Observation was interrupted",
                        journal_capacity: "Journal storage was full",
                        journal_unavailable: "Journal storage was unavailable",
                        revert_not_observed: "The revert was not observed",
                      } as Record<string, string>
                    )[item.reason] ?? item.reason}
                  </p>
                ))}
            </section>
          )}
          <JournalCoverage
            key={`${sessionId}/${turnId}`}
            coverage={summary?.configurationCoverage}
            missing={details?.missing}
          />
          {details?.googleActions && (
            <GoogleJournalCalls
              calls={details.googleActions}
              truncated={details.googleActionsTruncated}
            />
          )}
          {!!details?.outwardActions?.length && (
            <section className="min-w-0">
              <h3 className="font-medium">Outward actions</h3>
              <p className="mt-2">
                These receipts record approval, not external completion. External actions are
                irreversible here; restoring local files cannot undo them.
              </p>
              <ul className="grid gap-2 mt-2">
                {details.outwardActions.map((action) => (
                  <li key={action.id} className="break-all min-w-0">
                    <OutwardActionWords action={action} /> ·{" "}
                    {
                      {
                        policy_allowed: "Allowed by policy",
                        approved: "Approved",
                        declined: "Declined",
                        refused: "Refused",
                      }[action.decision]
                    }
                    <OutwardTarget action={action} />
                    {action.historyRewrite ? " · Remote history rewrite" : ""}
                  </li>
                ))}
              </ul>
              {details.outwardActionsTruncated && (
                <p className="mt-2">
                  Showing the first 1,000 outward receipts. More remain in the retained governance
                  records.
                </p>
              )}
            </section>
          )}
        </div>
      </Disclosure>
      <Overlay
        open={!!selected && readable}
        variant="dialog"
        size="xl"
        label="Retained change"
        initialFocus={heading}
        returnFocus={() =>
          trigger.current?.isConnected
            ? trigger.current
            : (wrapper.current?.querySelector<HTMLElement>("summary,button") ?? null)
        }
        onClose={() => setSelected(null)}
      >
        <div className="grid gap-4 min-w-0 p-4">
          <h2 ref={heading} tabIndex={-1} className="font-medium break-all">
            {selected?.path}
          </h2>
          <p className="text-sm text-muted-foreground">
            Observed raw version · {selected?.before?.bytes ?? 0} → {selected?.after?.bytes ?? 0}{" "}
            bytes
          </p>
          {selected?.tainted === true && selected.taintSourceEventId && (
            <p className="text-sm">
              Review recommended: this steering observation follows recorded untrusted input (source
              event {selected.taintSourceEventId}).
            </p>
          )}
          {selected && selectedConflict && (
            <section className="grid gap-3 min-w-0" aria-label="Observed conflict versions">
              <p className="text-sm">
                Distinct versions were observed while turns overlapped. These links do not identify
                an exclusive writer. Versions overwritten between observations cannot be recovered.
              </p>
              <div className="flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
                {selectedConflict.versions.map((ref) => (
                  <Button
                    key={ref.sequence}
                    label={`Review observation ${ref.sequence}`}
                    tone="quiet"
                    block={false}
                    reach
                    onClick={() => {
                      const change = details?.changes.find(
                        (change) =>
                          change.path === selected.path && change.sequence === ref.sequence,
                      );
                      if (change) setSelected(change);
                    }}
                  />
                ))}
              </div>
              {selectedObservation && revert.canResolve && (
                <div className="grid gap-3">
                  <p className="text-sm">
                    Selected: retained after observation {selectedObservation.sequence}. Current
                    file must still match reviewed observation {selectedConflict.latest.sequence};
                    later changes are skipped.
                  </p>
                  <Button
                    label={`Keep observation ${selectedObservation.sequence}`}
                    reach
                    disabled={revert.resolutionPending}
                    onClick={() =>
                      revert.resolve(
                        selected.path,
                        "keep_version",
                        selectedObservation,
                        selectedConflict.latest,
                      )
                    }
                  />
                  {otherObservation && (
                    <>
                      <label className="grid gap-2 text-sm">
                        Other observed version
                        <select
                          aria-label="Other observed version"
                          className="min-h-11 min-w-0 rounded border bg-background px-3 text-foreground"
                          value={otherObservation.sequence}
                          onChange={(event) => setOtherSequence(Number(event.target.value))}
                        >
                          {otherObservations.map((ref) => (
                            <option key={ref.sequence} value={ref.sequence}>
                              After observation {ref.sequence}
                            </option>
                          ))}
                        </select>
                      </label>
                      <Button
                        label={`Keep both observations ${selectedObservation.sequence} and ${otherObservation.sequence}`}
                        reach
                        disabled={revert.resolutionPending}
                        onClick={() =>
                          revert.resolve(
                            selected.path,
                            "keep_both",
                            selectedObservation,
                            selectedConflict.latest,
                            otherObservation,
                          )
                        }
                      />
                    </>
                  )}
                </div>
              )}
            </section>
          )}
          {!preview && !previewError && <p>Loading retained version…</p>}
          {previewError && <p role="status">{previewError}</p>}
          {preview?.inline ? (
            <div className="max-h-[60vh] overflow-auto min-w-0">
              <DiffBlock
                tinted
                variant="inset"
                text={diffText(computeDiffRows(preview.before ?? "", preview.after ?? ""))}
              />
            </div>
          ) : (
            preview && (
              <p>
                Inline diff unavailable ({preview.reason}). Raw versions remain available below.
              </p>
            )
          )}
          {!previewError && selected && sessionId && turnId && (
            <div className="flex flex-wrap gap-3 text-sm">
              {(["before", "after"] as const).map(
                (side) =>
                  selected[side]?.hash && (
                    <a
                      key={side}
                      className="inline-flex min-h-11 items-center underline"
                      href={`${root.apiBase()}/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/journal/${selected.sequence}/${side}`}
                      download
                    >
                      Download {side} ({selected[side]?.bytes} bytes)
                    </a>
                  ),
              )}
            </div>
          )}
          {selected && revert.action(selected.path)}
          <Button label="Close" reach onClick={() => setSelected(null)} />
        </div>
      </Overlay>
      {revert.announcement}
      {revert.dialog}
    </div>
  );
}

const OUTWARD_WORDS: Record<JournalOutwardAction["action"], string> = {
  git_push: "Git push",
  gh_write: "GitHub write",
  mcp_tool: "Outward tool",
  http_write: "HTTP write",
  outward_host_connect: "Outward connection",
  compute_run: "External compute job",
  google_write: "Google write",
};

/** A Google receipt names its operation in the reversible list's words; older receipts keep "Google write". */
function OutwardActionWords({ action }: { action: JournalOutwardAction }) {
  if (!action.google) return <>{OUTWARD_WORDS[action.action]}</>;
  const words = googleOperationWords(action.google.operation);
  return (
    <>
      {words.text}
      {words.mono !== undefined && (
        <>
          {" "}
          <span className="bk-google-mono-id" data-google-operation-id="">
            {words.mono}
          </span>
        </>
      )}
    </>
  );
}

/**
 * A Google target is drawn as in the reversible list: left out when it equals
 * the operation id, which says nothing new, and otherwise a draft id in the
 * kit's mono, kept whole when it fits the line.
 */
function OutwardTarget({ action }: { action: JournalOutwardAction }) {
  if (!action.google || action.target === null)
    return <>{` · ${action.target ?? "Destination unresolved"}`}</>;
  if (action.target === action.google.operation) return null;
  return (
    <>
      {" "}
      ·{" "}
      <span className="bk-google-mono-id" data-google-journal-target="">
        {action.target}
      </span>
    </>
  );
}
