/**
 * The owner's Undo as consent (#4217): the two answers the undo gives Google
 * on the owner's behalf, as units. Google's confirmation of a write is
 * answered Allow once only for the undo's own request in flight, with the
 * same tool and arguments, once; Google's approval of a read only for a
 * precondition read of the undo's own target, once each, while the undo reads
 * its precondition. Everything else is declined. The same answers against the
 * fake MCP server are in `google-undo.test.ts`.
 *
 * Keyless and offline.
 */
import { expect, test } from "bun:test";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";
import type { GoogleError } from "@schlessera/brain-common/internal/google-operations";
import type { GoogleCallAudit } from "../src/google/host.js";
import type { GoogleReadApprovalAudit } from "../src/google/read-approvals.js";
import { answerUndoRead, googleUndoConfirmations, googleUndoReads, openUndoReads } from "../src/google/undo.js";
import { HALL, LOOM } from "../../common/tests/support/google-mcp-mailbox.js";

test("the undo confirms only the request in flight, with its own tool and input, once, and only while it is live", () => {
  const own = { tool: "update_message_labels" as const, arguments: { messageId: HALL, addLabelIds: ["INBOX"] } };
  const choices = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];
  const confirmations = (current: () => { index: number; request: typeof own } | null = () => ({ index: 0, request: own })) => {
    const audit: NonNullable<GoogleCallAudit["confirmations"]> = [];
    let live: GoogleError | null = null;
    return { audit, hooks: googleUndoConfirmations({ current, live: () => live, audit }), fail: (error: GoogleError | null) => { live = error; } };
  };
  const declined = { reason: "undo_confirmation_declined" };
  for (const [name, request] of [
    ["another message", { tool: own.tool, arguments: { messageId: LOOM, addLabelIds: ["INBOX"] } }],
    ["another label", { tool: own.tool, arguments: { messageId: HALL, addLabelIds: ["Label_12"] } }],
    ["a label removed besides", { tool: own.tool, arguments: { messageId: HALL, addLabelIds: ["INBOX"], removeLabelIds: ["UNREAD"] } }],
    // The same arguments under another tool: still not the undo's request.
    ["another tool", { tool: "trash_message" as const, arguments: own.arguments }],
  ] as const) {
    const c = confirmations();
    expect(c.hooks.confirm({ ...request, choices }), `UNDO_CONFIRM_OTHER_INPUT_DECLINED ${name}`).toMatchObject(declined);
    expect(c.hooks.answer(), `UNDO_CONFIRM_NOTHING_PENDING ${name}`).toMatchObject({ reason: "missing_confirmation" });
    expect(c.audit, `UNDO_CONFIRM_OTHER_INPUT_AUDITED ${name}`).toEqual([{ tool: request.tool, choices, answeredBy: "none", choice: null, reason: "not_undo_request" }]);
  }
  // Its own request, key order aside, is confirmed once; asked again for the same request, it is declined.
  const c = confirmations();
  expect(c.hooks.confirm({ tool: own.tool, arguments: { addLabelIds: ["INBOX"], messageId: HALL }, choices }), "UNDO_CONFIRM_OWN_ALLOWED").toBeNull();
  expect(c.audit[0], "UNDO_CONFIRM_NOT_YET_SENT").toMatchObject({ answeredBy: "none", choice: null });
  expect(c.hooks.answer(), "UNDO_CONFIRM_ANSWER_SENT").toBeNull();
  expect(c.audit[0], "UNDO_CONFIRM_ANSWER_RECORDED").toEqual({ tool: own.tool, choices, answeredBy: "undo", choice: "ALLOW_ONCE", reason: null });
  expect(c.hooks.confirm({ ...own, choices }), "UNDO_CONFIRM_ONCE").toMatchObject(declined);
  // No request in flight: nothing to confirm.
  expect(confirmations(() => null).hooks.confirm({ ...own, choices }), "UNDO_CONFIRM_NONE_IN_FLIGHT").toMatchObject(declined);
  // The live checks, before the decision and again before the answer leaves.
  const stale: GoogleError = { code: "policy_denied", reason: "policy_changed", message: "The Google policy changed." };
  const d = confirmations();
  d.fail(stale);
  expect(d.hooks.confirm({ ...own, choices }), "UNDO_CONFIRM_LIVE_CHECKED").toEqual(stale);
  const e = confirmations();
  expect(e.hooks.confirm({ ...own, choices })).toBeNull();
  e.fail(stale);
  expect(e.hooks.answer(), "UNDO_CONFIRM_ANSWER_WITHHELD").toEqual(stale);
  expect(e.audit, "UNDO_CONFIRM_WITHHELD_AUDITED").toEqual([{ tool: own.tool, choices, answeredBy: "none", choice: null, reason: "policy_changed" }]);
});

test("the undo's read approval answers only its own targets' precondition reads, once each, while it is open and live", () => {
  const read = (operation: McpApproval["operation"], tool: McpApproval["tool"], args: Record<string, unknown>, choices = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"]):
    McpApproval => ({ operation, tool, arguments: args, choices });
  const own = read("gmail.message.get", "get_message", { messageId: HALL, messageFormat: "MINIMAL" });
  let live: GoogleError | null = null;
  const reads = googleUndoReads();
  const audit: GoogleReadApprovalAudit[] = [];
  expect(answerUndoRead(reads, own, audit), "UNDO_READ_CLOSED_DECLINED").toBeNull();
  openUndoReads(reads, { kind: "gmail.modify", changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }] }, () => live);
  for (const [name, request] of [
    ["another message", read("gmail.message.get", "get_message", { messageId: LOOM, messageFormat: "MINIMAL" })],
    ["its full content", read("gmail.message.get", "get_message", { messageId: HALL, messageFormat: "FULL_CONTENT" })],
    ["its thread, not named by its read", read("gmail.thread.get", "get_thread", { threadId: HALL, messageFormat: "MINIMAL" })],
    ["a search", read("gmail.search", "search_threads", { query: "from:penelope", pageSize: 10, view: "THREAD_VIEW_MINIMAL" })],
  ] as const) expect(answerUndoRead(reads, request, audit), `UNDO_READ_OTHER_DECLINED ${name}`).toBeNull();
  expect(answerUndoRead(reads, read("gmail.message.get", "get_message", own.arguments, ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"]), audit), "UNDO_READ_NEEDS_ALLOW_ONCE").toBeNull();
  live = { code: "policy_denied", reason: "policy_changed", message: "The Google policy changed." };
  expect(answerUndoRead(reads, own, audit), "UNDO_READ_LIVE_CHECKED").toBeNull();
  live = null;
  expect(answerUndoRead(reads, own, audit), "UNDO_READ_OWN_ALLOWED").toBe("ALLOW_ONCE");
  expect(answerUndoRead(reads, own, audit), "UNDO_READ_ONCE").toBeNull();
  expect(audit.map(entry => [entry.answeredBy, entry.choice, entry.reason]), "UNDO_READ_ANSWERS_AUDITED").toEqual([["none", null, "undo_reads_closed"],
    ...Array.from({ length: 4 }, () => ["none", null, "not_undo_target"]), ["none", null, "allow_once_not_offered"], ["none", null, "policy_changed"],
    ["undo", "ALLOW_ONCE", null], ["none", null, "not_undo_target"]]);
});
