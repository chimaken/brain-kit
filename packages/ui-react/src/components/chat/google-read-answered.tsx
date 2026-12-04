/**
 * Google read requests the host answered without a card, and the chat's read
 * grants (#5215; #4207's records and routes, the 2026-12-02 session-grant
 * ruling).
 *
 * While a session grant holds, or once a search has run, the host answers
 * Google's read requests with Allow once and records each answer. Google's
 * elicitation guide still wants every request shown, so each record is one
 * line in the transcript, or one entry in the line for a run of them from
 * one call, at the end of the turn it belongs to. The records are
 * session-only display data: they live beside the transcript's messages,
 * never in one, so nothing this client sends the host can carry Google's
 * dialog.
 *
 * The chat's live grants are listed beside its network grants, and each
 * grant ends from its list row or from a line it answered: one press, one
 * call to the host's end route.
 */
import { useEffect, useMemo } from "react";
import { GoogleReadAnsweredLine, GoogleReadGrantList, type GoogleReadGrant, type GoogleReadGrantState } from "@schlessera/brain-ui-kit";
import type { GoogleReadAnswered } from "@schlessera/brain-ui-sdk/tool-contracts";
import { useBrainUiRoot } from "../../root-context.js";
import type { BrainUiRoot } from "../../root.js";
import { activeChat, useChatStore, type GoogleReadGrantRow } from "../../stores/chat-store.js";
import { gmailDate } from "./renderers/gmail-mapping.js";

/** A run of answered records drawn as one line: consecutive, one turn, one tool, answered the same way. */
interface GoogleReadAnsweredGroup {
  turnId: string;
  answeredBy: GoogleReadAnswered["answeredBy"];
  answers: GoogleReadAnswered[];
}

const sameAnswerer = (a: GoogleReadAnswered["answeredBy"], b: GoogleReadAnswered["answeredBy"]) =>
  a.kind === "search" ? b.kind === "search" : b.kind === "grant" && a.id === b.id;

/**
 * The lines a chat's records draw, in the records' order. Each record is in
 * exactly one group. A group is a run of consecutive records from one turn
 * for one tool and operation, answered by the same grant or by a search: the
 * reads one call caused. The records carry no call id, so two calls in one
 * turn that read the same way back to back share a line, still one entry each.
 */
function groupGoogleReadAnswers(answers: readonly GoogleReadAnswered[]): GoogleReadAnsweredGroup[] {
  const groups: GoogleReadAnsweredGroup[] = [];
  for (const answer of answers) {
    const last = groups.at(-1);
    const previous = last?.answers.at(-1);
    if (last && previous && previous.turnId === answer.turnId && previous.tool === answer.tool
      && previous.operation === answer.operation && sameAnswerer(previous.answeredBy, answer.answeredBy)) {
      last.answers.push(answer);
    } else {
      groups.push({ turnId: answer.turnId, answeredBy: answer.answeredBy, answers: [answer] });
    }
  }
  return groups;
}

/**
 * Ends one grant, once: a press while that end is on its way, or after it
 * was answered, sends nothing. A failed send leaves the grant live and the
 * control there to press again.
 */
async function endGoogleReadGrant(root: BrainUiRoot, sessionId: string, grantId: string): Promise<void> {
  const chat = root.stores.chat;
  const view = chat.getState().googleReadGrants[sessionId];
  if (view?.ending.includes(grantId) || view?.ended.some((row) => row.id === grantId)) return;
  chat.getState().markGoogleReadGrant(sessionId, grantId, "ending");
  try {
    // `ended: false` is a grant that had already lapsed: ended all the same.
    await root.api.endGoogleReadGrant(sessionId, grantId);
  } catch {
    chat.getState().markGoogleReadGrant(sessionId, grantId, "live");
    return;
  }
  chat.getState().markGoogleReadGrant(sessionId, grantId, "ended");
  refreshGoogleReadGrants(root, sessionId);
}

function refreshGoogleReadGrants(root: BrainUiRoot, sessionId: string, cancelled: () => boolean = () => false): void {
  void root.api.listGoogleReadGrants(sessionId).then(
    (res) => { if (!cancelled() && Array.isArray(res?.grants)) root.stores.chat.getState().setGoogleReadGrants(sessionId, res.grants); },
    // Not the Google owner, an older host, or storage down: no list, and no line offers an end.
    () => {},
  );
}

/**
 * Where a grant stands for its lines: an end on its way or answered from this
 * screen, live in the host's last list, or not known (not listed: lapsed,
 * ended elsewhere, or newer than the list). Only a live grant offers an end.
 */
function useGrantState(sessionId: string, answeredBy: GoogleReadAnswered["answeredBy"]): GoogleReadGrantState | null {
  const grantId = answeredBy.kind === "grant" ? answeredBy.id : null;
  return useChatStore((s) => {
    if (grantId === null) return null;
    const view = s.googleReadGrants[sessionId];
    if (!view) return "unknown";
    if (view.ending.includes(grantId)) return "ending";
    if (view.ended.some((row) => row.id === grantId)) return "ended";
    return view.grants?.some((g) => g.id === grantId) ? "live" : "unknown";
  });
}

function AnsweredGroup({ group }: { group: GoogleReadAnsweredGroup }) {
  const root = useBrainUiRoot();
  const first = group.answers[0]!;
  const grant = useGrantState(first.sessionId, group.answeredBy);
  const entries = useMemo(() => group.answers.map((a) => ({ id: a.id, request: a.approval, choice: a.choice })), [group.answers]);
  const grantId = group.answeredBy.kind === "grant" ? group.answeredBy.id : null;
  return (
    <div data-google-read-answered-group={first.id}>
      <GoogleReadAnsweredLine
        entries={entries}
        answeredBy={grant === null ? { kind: "search" } : { kind: "grant", grant }}
        onEndGrant={grantId === null ? undefined : () => { void endGoogleReadGrant(root, first.sessionId, grantId); }}
      />
    </div>
  );
}

function AnsweredGroups({ groups, turnId }: { groups: GoogleReadAnsweredGroup[]; turnId?: string }) {
  if (groups.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 pt-2" data-google-read-answered-turn={turnId ?? ""}>
      {groups.map((group) => <AnsweredGroup key={group.answers[0]!.id} group={group} />)}
    </div>
  );
}

const NO_ANSWERS: GoogleReadAnswered[] = [];

/** The open chat's records for one turn, as lines, drawn by that turn's last message. */
export function GoogleReadAnsweredTurn({ turnId }: { turnId: string | undefined }) {
  const answers = useChatStore((s) => activeChat(s).googleReadAnswers ?? NO_ANSWERS);
  const groups = useMemo(() => (turnId ? groupGoogleReadAnswers(answers).filter((g) => g.turnId === turnId) : []), [answers, turnId]);
  return <AnsweredGroups groups={groups} turnId={turnId} />;
}

/**
 * The open chat's records whose turn has no message in the transcript yet (a
 * read answered before the turn's first output), after the transcript: every
 * record is drawn, and once.
 */
export function GoogleReadAnsweredOrphans() {
  const answers = useChatStore((s) => activeChat(s).googleReadAnswers ?? NO_ANSWERS);
  const messages = useChatStore((s) => activeChat(s).messages);
  const groups = useMemo(() => {
    if (answers.length === 0) return [];
    const turns = new Set(messages.flatMap((m) => (m.role === "assistant" && (m.turnId ?? m.streamTurnId) ? [m.turnId ?? m.streamTurnId] : [])));
    return groupGoogleReadAnswers(answers).filter((g) => !turns.has(g.turnId));
  }, [answers, messages]);
  return <AnsweredGroups groups={groups} />;
}

/** A host time, formatted in the reader's zone: the kit never computes a time. */
const when = (ms: number) => gmailDate(new Date(ms).toISOString(), { time: true })!;

function kitGrant(row: GoogleReadGrantRow, state: GoogleReadGrant["state"]): GoogleReadGrant {
  return { id: row.id, operation: row.operation, grantedAt: when(row.grantedAt), expiresAt: when(row.expiresAt), answeredCount: row.answeredCount, limit: row.limit, state };
}

/**
 * The open chat's Google read grants, beside its network grants: the host's
 * live list, read again when a record arrives, a turn starts or ends, and
 * after an end; with the grants this screen ended kept as ended rows. Drawn
 * only when there is a row: a chat with no grants shows nothing here.
 */
export function GoogleReadGrantsPanel() {
  const root = useBrainUiRoot();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const view = useChatStore((s) => (s.activeSessionId ? s.googleReadGrants[s.activeSessionId] : undefined));
  const records = useChatStore((s) => activeChat(s).googleReadAnswers?.length ?? 0);
  const running = useChatStore((s) => activeChat(s).isStreaming);
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    refreshGoogleReadGrants(root, sessionId, () => cancelled);
    return () => { cancelled = true; };
  }, [root, sessionId, records, running]);
  const rows = useMemo(() => {
    if (!view) return [];
    const live = (view.grants ?? []).map((g) => kitGrant(g, view.ending.includes(g.id) ? "ending" : "live"));
    const ended = view.ended.flatMap((r) => (r.operation === null ? [] : [kitGrant({ ...r, operation: r.operation }, "ended")]));
    return [...live, ...ended];
  }, [view]);
  if (!sessionId || rows.length === 0) return null;
  return (
    <div className="py-2" data-google-read-grants-panel="">
      <GoogleReadGrantList grants={rows} onEnd={(id) => { void endGoogleReadGrant(root, sessionId, id); }} />
    </div>
  );
}
