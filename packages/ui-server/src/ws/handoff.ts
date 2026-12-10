/**
 * Session handoff (#61, docs/decisions/session-handoff.md).
 *
 * A conversation never changes backend. Continuing it elsewhere creates a
 * NEW session on the chosen backend, seeded with a summary the user reviewed
 * and the brain files they kept as references. Three pieces live here:
 *
 * - **Preparation** (`handoff_prepare`): one model run on the SOURCE
 *   session's own backend that drafts the summary. It is nonpersistent and
 *   toolless, attributed to the source session in Activity as a
 *   `handoff preparation` run, and its cost joins the source's total without
 *   counting a turn.
 * - **Creation** (`chat_message.handoff`): the host checks the source and
 *   every reference under the current principal, refuses a destination on
 *   the source's own backend, then starts the destination through ordinary
 *   routing with the reviewed text as its first user message.
 * - **Idempotency** (`handoff_status`): the client-minted `handoffId` is the
 *   key. A repeated key returns the destination it already created, or
 *   `pending` while that creation is in flight, and never a second session.
 *
 * Nothing transfers: no native history, no approvals or remembered grants,
 * no running work. The destination's turns follow its own profile's policy.
 * Google provenance does transfer (#5547): the summary may quote Google
 * results the source holds, so the destination is marked with the source's
 * accounts when its link is recorded, and its first turn is admitted for them
 * before inference. What it inherits is read once, as the handoff starts, and
 * a retried link write records that, never the source's rows by then (#5612
 * part A2's review F3). A source that holds Google results is not summarized:
 * the summary run has no relay, so no recipient can be named for them. A
 * source that is itself a destination whose link no write recorded is
 * neither summarized nor handed off until one does (`refuseUnlinkedHandoff`).
 */
import { stat } from "node:fs/promises";
import {
  composeHandoffText,
  HANDOFF_MAX_CHARS,
  HANDOFF_MAX_REFERENCES,
  type ClientChatMessage,
  type ClientHandoffPrepare,
  type SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BackendBridge, ServerMessage } from "@schlessera/brain-ui-sdk/server";
import { isBrowseablePath, safeResolve } from "../files/walker.js";
import { createTurnRecorder, type TurnRecorder } from "../activity/recorder.js";
import { GOOGLE_CHAT_RUN_ERROR_REASON } from "../activity/google-spans.js";
import type { WSContext } from "./clients.js";
import type { ConnectionState } from "./dispatch.js";
import type { WsHost } from "./host.js";
import { handleChatMessage, resolveRunBilling } from "./run-session.js";
import { requireWorkerHostRecorded } from "../agent/worker-host.js";
import { handoffProvenance, refuseUnlinkedHandoff, writeHandoffLink } from "./handoff-links.js";
import type { HandoffLink } from "./turns.js";

/** The Activity name of the summary run on the source session. */
const HANDOFF_PREPARATION_RUN_NAME = "handoff preparation";
/** Upper bound on one preparation run, independent of the turn timeout. */
const HANDOFF_PREPARATION_TIMEOUT_MS = 120_000;
/** Most transcript characters handed to the summarizer, newest kept. */
const HANDOFF_TRANSCRIPT_BUDGET_CHARS = 40_000;

const SUMMARY_SYSTEM_PROMPT = [
  "You are writing a handoff: a summary of a conversation so that a different assistant can continue it in a new chat.",
  "The new assistant will see ONLY your summary, so state the goal, the decisions and facts established, open questions and the next step.",
  "Write plain text in the conversation's language. No preamble, no headings about yourself, no tool use.",
  `Stay under ${HANDOFF_MAX_CHARS} characters. Reply with the summary only.`,
].join(" ");

type ReferenceState = "readable" | "missing" | "unreadable";

/**
 * Whether the destination may be offered each referenced brain file. The
 * same check the file browser applies: contained in the brain, an existing
 * file, and not tooling (dot paths, databases, lockfiles).
 */
async function checkHandoffReferences(
  brainPath: string | undefined,
  references: readonly string[],
): Promise<Array<{ path: string; state: ReferenceState }>> {
  const out: Array<{ path: string; state: ReferenceState }> = [];
  for (const path of references) {
    if (!brainPath || !isBrowseablePath(path)) {
      out.push({ path, state: "unreadable" });
      continue;
    }
    try {
      const abs = await safeResolve(path, brainPath);
      const info = await stat(abs);
      out.push({ path, state: info.isFile() ? "readable" : "unreadable" });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      out.push({ path, state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable" });
    }
  }
  return out;
}

function refuse(
  host: WsHost,
  ws: WSContext,
  msg: Pick<ClientChatMessage, "requestId">,
  message: string,
): void {
  host.sendMessage(ws, {
    type: "error",
    code: "HANDOFF_REJECTED",
    message,
    ...(msg.requestId ? { requestId: msg.requestId } : {}),
  });
}

/**
 * Create a handoff destination, or return the one this key already made.
 * The in-flight entry is claimed synchronously, before the first await, so
 * two copies of one request (a retry racing a slow first attempt) cannot
 * both pass the duplicate check.
 */
export async function startHandoff(
  host: WsHost,
  ws: WSContext,
  msg: ClientChatMessage & { handoff: NonNullable<ClientChatMessage["handoff"]> },
  connection: ConnectionState,
): Promise<void> {
  const { handoff } = msg;
  const { coordinator, catalog } = host;
  if (msg.sessionId)
    return refuse(host, ws, msg, "A handoff starts a new chat; it can't continue an existing one.");
  if (
    msg.attachments?.length ||
    msg.files?.length ||
    msg.attachmentRefs?.length ||
    msg.localExchanges?.length
  ) {
    return refuse(host, ws, msg, "A handoff carries only its reviewed text and references.");
  }
  if (!msg.text.trim())
    return refuse(host, ws, msg, "The handoff is empty. Write what the new chat should know.");
  if (msg.text.length > HANDOFF_MAX_CHARS)
    return refuse(host, ws, msg, `Shorten the handoff to ${HANDOFF_MAX_CHARS} characters.`);
  if (!catalog.recordHandoff || !catalog.findHandoff)
    return refuse(host, ws, msg, "This server can't record handoffs.");

  let existing: string | null;
  try {
    existing = catalog.findHandoff(handoff.handoffId);
  } catch {
    return refuse(
      host,
      ws,
      msg,
      "The server couldn't check this handoff. Check again before retrying.",
    );
  }
  if (existing) {
    host.sendMessage(ws, {
      type: "handoff_receipt",
      handoffId: handoff.handoffId,
      state: "created",
      sessionId: existing,
    });
    return;
  }
  if (coordinator.handoffs.has(handoff.handoffId)) {
    const pending = coordinator.handoffs.get(handoff.handoffId)!;
    host.sendMessage(ws, {
      type: "handoff_receipt",
      handoffId: handoff.handoffId,
      state: pending.sessionId ? "created" : "pending",
      ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
    });
    return;
  }
  const entry: { sessionId?: string } = {};
  coordinator.registerHandoff(handoff.handoffId, entry);
  let handedOver = false;
  let recorded = false;
  let settled = false;
  const release = () => {
    // Fail closed: a destination that exists but whose link could not be
    // stored keeps its key here, so a retry still finds it rather than
    // starting a second one. It lasts as long as the process does.
    if (entry.sessionId && !recorded) return;
    coordinator.releaseHandoff(handoff.handoffId, entry);
  };
  try {
    const sourceBackendId = catalog.getStoredBackendId(handoff.sourceSessionId);
    if (!sourceBackendId)
      return refuse(host, ws, msg, "The source chat isn't known to this server.");
    // A source whose own link no write recorded holds Google data no mark says yet (#5612 part A2's review F2).
    const unlinked = await refuseUnlinkedHandoff(host, handoff.sourceSessionId);
    if (unlinked) return refuse(host, ws, msg, unlinked.message);
    const providers = await host.registry.listAllProviders();
    const destination = msg.providerId
      ? providers.find((profile) => profile.id === msg.providerId)
      : undefined;
    const backend = destination
      ? await host.registry.getBackendForProfile(destination.id)
      : undefined;
    if (!destination || !backend) return refuse(host, ws, msg, "Choose an available profile.");
    const references = [...new Set(handoff.references)].slice(0, HANDOFF_MAX_REFERENCES);
    const checked = await checkHandoffReferences(host.brainPath, references);
    const blocked = checked.filter((reference) => reference.state !== "readable");
    if (blocked.length) {
      return refuse(
        host,
        ws,
        msg,
        `Not readable by ${backend.id}: ${blocked.map((reference) => reference.path).join(", ")}. Remove it and try again.`,
      );
    }
    // Where the source stood, so its forward marker keeps its place as the
    // source continues. Unreadable history is not a reason to refuse.
    let sourceTurns: number | null = null;
    try {
      const sourceBackend = await host.registry.getBackendForSession(sourceBackendId);
      const history = await sourceBackend.getHistory(handoff.sourceSessionId);
      await host.historySettled();
      sourceTurns = host
        .prepareHistory(handoff.sourceSessionId, history)
        .filter((message) => message.role === "user").length;
    } catch {
      /* the marker goes at the end */
    }
    if (!connection.authorization.valid) return;
    // What the destination inherits, read now: every write of its link records this, never the source's rows later.
    const inherited = handoffProvenance(host, handoff.sourceSessionId);
    handedOver = true;
    await handleChatMessage(host, ws, {
      authorization: connection.authorization,
      text: composeHandoffText(msg.text, references),
      attachments: [],
      providerId: destination.id,
      // The destination is a new conversation: it takes the requested speed (#4310).
      ...(msg.outputSpeed ? { outputSpeed: msg.outputSpeed } : {}),
      source: "handoff",
      ...(msg.client ? { client: msg.client } : {}),
      ...(msg.requestId ? { requestId: msg.requestId } : {}),
      ...(msg.draftId ? { draftId: msg.draftId } : {}),
      ...(msg.thinkingLevel !== undefined ? { thinkingLevel: msg.thinkingLevel } : {}),
      handoffHooks: {
        sourceSessionId: handoff.sourceSessionId,
        onNamed: (sessionId) => {
          entry.sessionId = sessionId;
          // The key stays held until the link commits (#2850): until then a
          // retry finds this destination here rather than in the catalog.
          // The destination's later turns wait for the link and the source's
          // Google marks it carries, and are refused while no write has
          // recorded them, each retrying it first (#5612 item 16,
          // `refuseUnlinkedHandoff`).
          const onRecorded = () => {
            recorded = true;
            if (settled) release();
          };
          const written = {
            handoffId: handoff.handoffId,
            sourceSessionId: handoff.sourceSessionId,
            sourceTurns,
            inherited,
          };
          const link: HandoffLink = {
            ...written,
            onRecorded,
            recorded: writeHandoffLink(host, sessionId, written),
          };
          coordinator.holdHandoffLink(sessionId, link);
          void link.recorded.then((stored) => {
            if (stored) {
              // A retry may hold this destination by now: any write of this handoff records the same link.
              const held = coordinator.handoffLinks.get(sessionId);
              if (held?.handoffId === handoff.handoffId)
                coordinator.releaseHandoffLink(sessionId, held);
              onRecorded();
              return;
            }
            host.log.emit({
              severityText: "WARN",
              body: "handoff link not recorded; the destination's turns are refused until a retry records it",
              attributes: { "session.id": sessionId, "handoff.id": handoff.handoffId },
            });
          });
        },
        onSettled: () => {
          settled = true;
          release();
        },
      },
    });
  } catch (err) {
    if (!handedOver)
      refuse(
        host,
        ws,
        msg,
        err instanceof Error ? err.message : "The new chat couldn't be started.",
      );
    else
      host.log.emit({
        severityText: "ERROR",
        body: "handoff creation failed",
        attributes: {
          "handoff.id": handoff.handoffId,
          error: err instanceof Error ? err.message : String(err),
        },
      });
  } finally {
    if (!handedOver) release();
  }
}

/** Answer what became of a handoff key, without creating anything. */
export function handoffStatus(host: WsHost, ws: WSContext, handoffId: string): void {
  let sessionId: string | null = null;
  try {
    sessionId = host.catalog.findHandoff?.(handoffId) ?? null;
  } catch {
    /* unreadable: fall through to the in-memory answer */
  }
  const pending = host.coordinator.handoffs.get(handoffId);
  sessionId ??= pending?.sessionId ?? null;
  host.sendMessage(ws, {
    type: "handoff_receipt",
    handoffId,
    state: sessionId ? "created" : pending ? "pending" : "none",
    ...(sessionId ? { sessionId } : {}),
  });
}

/**
 * The replayed history up to, not including, its (turns + 1)th user message:
 * the snapshot boundary, counted the way a live view and a replay agree.
 */
export function throughTurns(
  messages: readonly SessionHistoryMessage[],
  turns: number,
): SessionHistoryMessage[] {
  let seen = 0;
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]!.role === "user" && ++seen > turns) return messages.slice(0, index);
  }
  return [...messages];
}

/** The prompt the summarizer reads: the snapshot as a plain transcript, newest kept. */
function handoffTranscript(
  messages: readonly SessionHistoryMessage[],
  budget = HANDOFF_TRANSCRIPT_BUDGET_CHARS,
): string {
  const lines: string[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    const content = message.content.trim();
    if (!content) continue;
    const line = `${message.role === "user" ? "User" : "Assistant"}: ${content}`;
    if (used + line.length > budget) {
      if (lines.length === 0) lines.unshift(line.slice(line.length - budget));
      break;
    }
    lines.unshift(line);
    used += line.length + 2;
  }
  return lines.join("\n\n");
}

/**
 * Abort every preparation a closing connection started; nobody can read
 * their result. The slot stays occupied until `prepareHandoff` has seen the
 * backend unwind, so reconnecting cannot stack runs past the cap.
 */
export function abortHandoffPreparations(host: WsHost, owner: unknown): void {
  for (const preparation of host.coordinator.handoffPreparations.values()) {
    if (preparation.owner === owner) preparation.abort.abort();
  }
}

export function cancelHandoffPreparation(host: WsHost, handoffId: string, owner: unknown): void {
  const preparation = host.coordinator.handoffPreparations.get(handoffId);
  if (preparation && preparation.owner === owner) preparation.abort.abort();
}

/**
 * Draft a handoff summary with one run on the source session's backend.
 * Never throws; the requesting connection always gets one `handoff_draft`.
 */
export async function prepareHandoff(
  host: WsHost,
  ws: WSContext,
  msg: ClientHandoffPrepare,
  connection: ConnectionState,
): Promise<void> {
  const { coordinator, catalog } = host;
  let failureReason: string | undefined;
  const answer = (
    frame: Omit<Extract<ServerMessage, { type: "handoff_draft" }>, "type" | "handoffId">,
  ) => {
    if (frame.state === "failed") failureReason = frame.message;
    if (!connection.closed)
      host.sendMessage(ws, { type: "handoff_draft", handoffId: msg.handoffId, ...frame });
  };
  if (coordinator.handoffPreparations.has(msg.handoffId)) {
    return answer({
      state: "failed",
      message: "A summary for this handoff is already being drafted.",
    });
  }
  const sourceBackendId = catalog.getStoredBackendId(msg.sourceSessionId);
  if (!sourceBackendId)
    return answer({ state: "failed", message: "This chat isn't known to this server." });
  if (coordinator.activeRuns() >= host.maxConcurrentSessions()) {
    return answer({ state: "failed", message: "The server is busy, so no summary was drafted." });
  }
  const abort = new AbortController();
  coordinator.registerHandoffPreparation(msg.handoffId, { abort, owner: connection });
  const releaseAuthorization = connection.authorization.retain();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, HANDOFF_PREPARATION_TIMEOUT_MS);
  let recorder: TurnRecorder | undefined;
  /** What the run's Activity records in place of the reason its client is told, when that is the backend's own text. */
  let recordedReason: string | undefined;
  let outcome: "success" | "error" | "cancelled" | "timeout" = "error";
  try {
    const backend = await host.registry.getBackendForSession(sourceBackendId);
    if (backend.capabilities.autonomous !== true) {
      return answer({
        state: "failed",
        message: `${backend.id} can't draft a summary on this server.`,
      });
    }
    await requireWorkerHostRecorded(
      host.brainPath ?? process.cwd(),
      "ordinary",
      host.activity?.runtime,
      { identitySentinelDirectory: host.identitySentinelDirectory },
    );
    // A source that is a destination whose link no write recorded holds Google data no mark says yet (#5612 part
    // A2's review F2): the link is retried, and the summary refused while it still is not recorded.
    const unlinked = await refuseUnlinkedHandoff(host, msg.sourceSessionId, abort.signal);
    if (unlinked) return answer({ state: "failed", message: unlinked.message });
    // The summary run has no proven recipient, so the policy hides every
    // provider folder from it. A chat not born with them hidden may hold what
    // an earlier turn read there (#2726): refused before its history is read.
    if (await host.governedTurns?.unprovenHistory(msg.sourceSessionId)) {
      return answer({
        state: "failed",
        message:
          "This chat can't be summarized: the governance policy's provider rules hide folders from the summary run, " +
          "and the server can't show that this chat kept them hidden from every turn. Start a new conversation instead; this one is kept unchanged.",
      });
    }
    const runId = crypto.randomUUID();
    // The summary run is not on a turn's inference relay, so no model provider can be named for the Google results
    // the chat holds (#5547): the host's one check refuses it before its history is read, and records why.
    const googleRefused = async () =>
      !!host.googleHistory &&
      !!(await host.googleHistory.admit(
        {
          turnId: runId,
          principalId: connection.authorization.principalId,
          sessionId: () => msg.sourceSessionId,
          posture: "interactive",
          signal: abort.signal,
          policy: () => null,
          routing: async () => "recipient_unproven" as const,
          tainted: () => true,
          trainingRecipient: () => null,
        },
        [msg.sourceSessionId],
      ));
    const GOOGLE_REFUSED =
      "This chat holds Google results, and the summary run's model provider can't be named, so the owner's " +
      "confirmation that it does not train on their data can't apply to it. Write the handoff summary yourself; this chat is kept unchanged.";
    if (await googleRefused()) return answer({ state: "failed", message: GOOGLE_REFUSED });
    let history: SessionHistoryMessage[];
    try {
      const replayed = await backend.getHistory(msg.sourceSessionId);
      await host.historySettled();
      history = host.prepareHistory(msg.sourceSessionId, replayed);
    } catch {
      return answer({ state: "failed", message: "Couldn't load this chat's history." });
    }
    const transcript = handoffTranscript(throughTurns(history, msg.turns));
    if (!transcript)
      return answer({
        state: "failed",
        message: "There is nothing in this chat to summarize yet.",
      });
    // The summary run is not on a turn's inference relay, so no recipient is
    // proven for it; a chat that showed provider folders keeps them (#2695).
    const shown = [
      ...new Set(
        ((await host.governedTurns?.exposures([msg.sourceSessionId])) ?? []).map(
          (exposure) => exposure.recipient,
        ),
      ),
    ].sort();
    if (shown.length)
      return answer({
        state: "failed",
        message: `This chat showed folders that the governance policy reserves for ${shown.join(", ")}, so it can't be summarized on a route that can't be proven to reach the same provider. Write the handoff summary yourself.`,
      });
    const profileId = catalog.getStoredProviderId(msg.sourceSessionId) ?? undefined;
    const billing = await resolveRunBilling(host.registry, backend.id, profileId);
    // Again, once the transcript is captured and immediately before the run starts (#5547 review F2): a source turn
    // still running may have received its first Google result while the history was read. Nothing is awaited
    // between this and the run.
    if (await googleRefused()) return answer({ state: "failed", message: GOOGLE_REFUSED });
    recorder = host.activity
      ? createTurnRecorder(
          {
            store: host.activity.store,
            ...(host.activity.runtime ? { runtime: host.activity.runtime } : {}),
            ...(host.activity.governance ? { governance: host.activity.governance } : {}),
            onWrite: () => host.activity!.stream.pump(),
            log: host.log,
            // The source chat's Google mark, read as every turn's recorder reads it (#5537, #5612 item 7).
            ...(host.activity.governanceDb ? { governanceDb: host.activity.governanceDb } : {}),
            ...(host.activity.governanceWrites
              ? { governanceWrites: host.activity.governanceWrites }
              : {}),
          },
          {
            turnId: runId,
            sessionId: msg.sourceSessionId,
            principalId: connection.authorization.principalId,
            name: HANDOFF_PREPARATION_RUN_NAME,
            ...billing,
          },
        )
      : undefined;
    let text = "";
    let costUsd: number | undefined;
    let failed: string | undefined;
    const bridge: BackendBridge = {
      emit: (frame) => {
        if (frame.type === "session_info") return; // nonpersistent: never a session
        recorder?.observeFrame(frame);
        if (frame.type === "text_delta") text += frame.text;
        if (frame.type === "result") {
          if (typeof frame.costUsd === "number") costUsd = frame.costUsd;
          if (frame.outcome === "error" || (frame.outcome === undefined && frame.isError))
            failed = frame.failure?.message ?? "The summary run failed.";
        }
        if (frame.type === "error") failed = frame.message;
      },
      activity: (event) => recorder?.observeActivity(event),
      // Toolless by construction; anything that asks is refused, never parked.
      checkpointPermission: () => {},
      requestPermission: async () => ({
        behavior: "deny",
        message: "A handoff summary uses no tools.",
      }),
      askUser: async () => {
        throw new Error("A handoff summary asks no questions.");
      },
    };
    // The last await (the Google check after billing) is behind us: revocation,
    // expiry or a stop that landed during it must keep the model from starting at all.
    host.expireAuthorizationContexts();
    if (!connection.authorization.valid) {
      outcome = "cancelled";
      return;
    }
    if (abort.signal.aborted) {
      outcome = "cancelled";
      return answer({ state: "cancelled" });
    }
    try {
      await backend.startTurn({
        prompt: `Summarize this conversation for the handoff.\n\n<conversation>\n${transcript}\n</conversation>`,
        ...(profileId ? { profileId } : {}),
        signal: abort.signal,
        bridge,
        autonomous: {
          origin: "autonomous",
          persistence: "none",
          allowedTools: [],
          systemPromptAppend: SUMMARY_SYSTEM_PROMPT,
        },
        enforceAllowedTools: true,
        noGrantSurface: true,
      });
    } catch (err) {
      failed ??= err instanceof Error ? err.message : String(err);
    }
    if (costUsd !== undefined) catalog.addSessionCost?.(msg.sourceSessionId, costUsd);
    if (abort.signal.aborted) {
      outcome = timedOut ? "timeout" : "cancelled";
      return answer(
        timedOut
          ? {
              state: "failed",
              runId,
              message: "The summary took too long.",
              ...(costUsd !== undefined ? { costUsd } : {}),
            }
          : { state: "cancelled", runId, ...(costUsd !== undefined ? { costUsd } : {}) },
      );
    }
    const summary = text.trim().slice(0, HANDOFF_MAX_CHARS);
    if (failed || !summary) {
      outcome = "error";
      // `failed` is the backend's own text, which can repeat what the model read: a source chat that holds Google
      // data keeps the host's fixed reason in Activity, never that text (#5537's rule, #5612 item 7). Its client is
      // still told what the backend said.
      if (failed !== undefined && recorder?.holdsGoogleData())
        recordedReason = GOOGLE_CHAT_RUN_ERROR_REASON;
      return answer({
        state: "failed",
        runId,
        message: failed ?? "The summary came back empty.",
        ...(costUsd !== undefined ? { costUsd } : {}),
      });
    }
    outcome = "success";
    return answer({
      state: "ready",
      text: summary,
      runId,
      ...(costUsd !== undefined ? { costUsd } : {}),
    });
  } catch (err) {
    answer({
      state: "failed",
      message: err instanceof Error ? err.message : "The summary couldn't be drafted.",
    });
  } finally {
    clearTimeout(timer);
    recorder?.finish(outcome, recordedReason ?? failureReason);
    releaseAuthorization();
    coordinator.releaseHandoffPreparation(msg.handoffId, abort);
  }
}
