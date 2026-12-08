import { expect, test } from "bun:test";
import { probe } from "./helpers/command-effect-probe";
const allow = [{ command: "^git push origin ", remotes: ["github.com/odysseus/*"], index: 0 }];
test("Claude: declining visible push executes no fake git", async () => {
  const result = await probe({
    command: "git push origin main",
    decision: { behavior: "deny", message: "Declined." },
  });
  expect(result.executed, "CLAUDE_OUTWARD_PUSH_DECLINED").toBe(false);
  expect(result.requests[0]?.kind).toBe("command");
  expect(result.events.find((e) => e.kind === "outward_action")).toMatchObject({
    payload: { action: "git_push", decision: "declined" },
  });
});
test("Claude: a matching command AND actual origin destination executes without a card", async () => {
  const result = await probe({ command: "git push origin main", outwardAllow: allow });
  expect(result.bytes).toBe("push origin main\n");
  expect(result.requests).toEqual([]);
  expect(result.events.find((e) => e.kind === "outward_action")).toMatchObject({
    payload: { target: "github.com/odysseus/voyage.git", decision: "policy_allowed" },
  });
});
test("Claude: a matching allow cannot waive force push confirmation", async () => {
  const result = await probe({
    command: "git push origin --force main",
    outwardAllow: allow,
    decision: { behavior: "deny", message: "Declined." },
  });
  expect(result.executed, "CLAUDE_OUTWARD_FORCE_ALWAYS_ASKS").toBe(false);
  expect(result.requests).toHaveLength(1);
  expect(result.events.find((event) => event.kind === "outward_action")).toMatchObject({
    payload: { historyRewrite: true, decision: "declined" },
  });
});
for (const command of [
  "gh issue comment 12 --body Homeward",
  "curl -X POST https://ithaca.example/api",
  "wget --post-data=Homeward https://ithaca.example/api",
])
  test(`Claude: visible write ${command.split(" ")[0]} asks`, async () => {
    const result = await probe({ command, decision: { behavior: "deny", message: "Declined." } });
    expect(result.executed, "CLAUDE_OUTWARD_WRITE_DECLINED").toBe(false);
    expect(result.requests[0]?.kind).toBe("command");
    expect(result.events.find((event) => event.kind === "outward_action")).toMatchObject({
      payload: { decision: "declined" },
    });
  });
for (const command of ["gh issue view 12", "curl https://ithaca.example/api"])
  test(`Claude: classified read ${command.split(" ")[0]} needs no outward card`, async () => {
    const result = await probe({ command });
    expect(result.executed).toBe(true);
    expect(result.requests).toEqual([]);
    expect(result.events.find((e) => e.kind === "outward_classification")).toMatchObject({
      classification: { kind: "read" },
      decision: "allow",
    });
  });
test("Claude: true voice refuses outward even a matching policy allow", async () => {
  const result = await probe({
    command: "git push origin main",
    outwardAllow: allow,
    voice: true,
    noGrantSurface: true,
  });
  expect(result.executed, "CLAUDE_VOICE_OUTWARD_REFUSED").toBe(false);
  expect(result.requests).toEqual([]);
  expect(result.events.find((e) => e.kind === "outward_action")).toMatchObject({
    payload: { decision: "refused" },
  });
});

for (const callback of [false, true]) {
  test(`Claude ${callback ? "callback" : "hook"}: edited outward input needs its own exact confirmation`, async () => {
    const result = await probe({
      callback,
      command: "git push origin main",
      decision: { behavior: "allow", updatedInput: { command: "git push origin --force main" } },
    });
    expect(result.executed, "CLAUDE_OUTWARD_EDIT_NOT_SHOWN").toBe(false);
    expect(result.events.find((event) => event.kind === "outward_action")).toMatchObject({
      payload: { historyRewrite: true, decision: "refused" },
    });
  });
  test(`Claude ${callback ? "callback" : "hook"}: retries each need a fresh outward approval`, async () => {
    const result = await probe({ callback, command: "git push origin main", repeats: 2 });
    expect(result.bytes).toBe("push origin main\npush origin main\n");
    expect(result.requests.filter((request) => request.kind === "command")).toHaveLength(2);
  });
  test(`Claude ${callback ? "callback" : "hook"}: cancellation during outward approval executes nothing`, async () => {
    const result = await probe({
      callback,
      command: "git push origin main",
      cancelOnApproval: true,
    });
    expect(result.executed, "CLAUDE_OUTWARD_CANCELLED").toBe(false);
  });
}
test("Claude: a session that ingested untrusted input asks even when outward.allow matches", async () => {
  const taint = { eventId: 7, source: "web_fetch" };
  const declined = await probe({
    command: "git push origin main",
    outwardAllow: allow,
    taint,
    decision: { behavior: "deny", message: "Declined." },
  });
  expect(declined.executed, "CLAUDE_TAINTED_OUTWARD_ASKS").toBe(false);
  expect(declined.requests).toHaveLength(1);
  expect(declined.requests[0]?.description).toContain(
    "This session ingested untrusted input, so outward.allow does not apply.",
  );
  expect(declined.events.find((e) => e.kind === "outward_action")).toMatchObject({
    payload: { tainted: true, decision: "declined", rule: null },
  });
  const approved = await probe({ command: "git push origin main", outwardAllow: allow, taint });
  expect(approved.bytes).toBe("push origin main\n");
  expect(approved.events.find((e) => e.kind === "outward_action")).toMatchObject({
    payload: { tainted: true, decision: "approved" },
  });
});
test("Claude: taint recorded between the hook's policy allowance and canUseTool still gets the outward card", async () => {
  const result = await probe({
    command: "git push origin main",
    outwardAllow: allow,
    taintBetween: { eventId: 7, source: "web_fetch" },
    decision: { behavior: "deny", message: "Declined." },
  });
  expect(
    result.requests.map((request) => request.kind),
    "CLAUDE_TAINT_AFTER_HOOK_ASKS",
  ).toContain("command");
  expect(result.executed).toBe(false);
});
