/**
 * What makes a pending approval the request a card drew (#5560): the tool, its
 * kind, the host's revision and its input as a JSON value, whatever order the
 * input's fields arrive in. The chat's reply path and the Actions pane both
 * answer through this one check (`sameApprovalRequest`,
 * packages/ui-react/src/lib/tool-approval.ts).
 */
import { describe, expect, test } from "bun:test";
import type { ToolCall } from "../src/stores/chat-store.js";
import { sameApprovalRequest, sameJsonValue } from "../src/lib/tool-approval.js";

const voyage = {
  operation: "gmail.modify",
  payload: { message_ids: ["18abc123"], add_label_ids: ["Label_12"], remove_label_ids: ["INBOX"] },
  tainted: false,
};
/** `voyage` written out by hand with every object's fields in another order: a JSON round trip would keep the order (#5579). */
const reordered = {
  tainted: false,
  payload: { remove_label_ids: ["INBOX"], add_label_ids: ["Label_12"], message_ids: ["18abc123"] },
  operation: "gmail.modify",
};
const request = (over: Partial<ToolCall> = {}): ToolCall => ({
  id: "google-card",
  name: "brain_google_gmail_modify",
  approvalKind: "google",
  approvalRevision: "ithaca-rev-1",
  input: voyage,
  inputJson: "",
  status: "pending_approval",
  ...over,
});

describe("sameJsonValue", () => {
  test("an object's fields compare in any order, at every depth", () => {
    expect(sameJsonValue(voyage, reordered), "JSON_FIELD_ORDER_IGNORED").toBe(true);
  });

  test("a field whose value is undefined counts as absent, as it does once sent", () => {
    expect(
      sameJsonValue({ ...voyage, note: undefined }, voyage),
      "JSON_UNDEFINED_FIELD_ABSENT",
    ).toBe(true);
    expect(sameJsonValue({ ...voyage, note: null }, voyage), "JSON_NULL_FIELD_PRESENT").toBe(false);
  });

  test("a changed value, a reordered list, a missing field or another type is another value", () => {
    expect(
      sameJsonValue(voyage, {
        ...voyage,
        payload: { ...voyage.payload, message_ids: ["18abc999"] },
      }),
      "JSON_VALUE_CHANGE",
    ).toBe(false);
    expect(
      sameJsonValue(["Penelope", "Telemachus"], ["Telemachus", "Penelope"]),
      "JSON_LIST_ORDER_KEPT",
    ).toBe(false);
    expect(sameJsonValue({ a: 1, b: 2 }, { a: 1, c: 2 }), "JSON_OTHER_FIELD").toBe(false);
    expect(sameJsonValue({ a: 1 }, { a: 1, b: 2 }), "JSON_EXTRA_FIELD").toBe(false);
    expect(sameJsonValue({ 0: "oar" }, ["oar"]), "JSON_OBJECT_IS_NOT_LIST").toBe(false);
    expect(sameJsonValue("1", 1), "JSON_STRING_IS_NOT_NUMBER").toBe(false);
  });

  test("nesting far deeper than the call stack compares without overflowing it", () => {
    const deep = (depth: number) => {
      let value: unknown = "Ithaca";
      for (let i = 0; i < depth; i++) value = { inner: value };
      return value;
    };
    expect(sameJsonValue(deep(200_000), deep(200_000)), "JSON_DEEP_SAME").toBe(true);
    expect(sameJsonValue(deep(200_000), deep(199_999)), "JSON_DEEP_DIFFERENT").toBe(false);
  });
});

describe("sameApprovalRequest", () => {
  test("a request raised again with the same content, in another field order, is the same request", () => {
    expect(JSON.stringify(reordered), "REORDERED_FIELD_ORDER_DIFFERS").not.toBe(
      JSON.stringify(voyage),
    );
    expect(
      sameApprovalRequest(request({ input: reordered }), request()),
      "REQUEST_SAME_CONTENT",
    ).toBe(true);
  });

  test.each([
    ["its revision", { approvalRevision: "ithaca-rev-2" }],
    ["its tool", { name: "brain_google_gmail_draft" }],
    ["its kind", { approvalKind: "tool" as const }],
    ["its input", { input: { ...voyage, operation: "gmail.trash" } }],
  ])("a change of %s alone makes another request", (_field, over) => {
    expect(sameApprovalRequest(request(over), request()), "REQUEST_FIELD_CHANGE").toBe(false);
  });
});
