// The installed Claude CLI's serialisation of the shipped tool surface under
// `createClaudeSdkTurn`'s production defaults: the five core reads load eagerly, remaining core brain tools stay deferred,
// the complete stable bridge roster (including unavailable tools) loads eagerly with
// their schemas, and the emitted skill listing reaches the request. Package
// tests check only the MCP `_meta` stamp; this is the half where the CLI
// honours it. Split verbatim from the turn-surface measurement test (#1386),
// whose token-group arithmetic stays in experiments/turn-surface-capture.test.ts.
// Keyless: the capture runs against a loopback fixture model.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { captureSurface } from "../scripts/measure/capture-turn-surface";
import { deferredToolNames } from "../scripts/measure/turn-surface-token-groups";
import { installTestHome } from "../scripts/test-home";

// The host's prompt-context store is separate from the scripted CLI's home.
// Own it per test, including repetitions after the preload's cleanup (#4244).
let testHome: ReturnType<typeof installTestHome> | undefined;
beforeEach(() => {
  testHome = installTestHome();
});
afterEach(() => {
  testHome?.dispose();
  testHome = undefined;
});

test("actual installed CLI request preserves eager core reads, deferred remaining core tools, eager bridge and emitted skills", async () => {
  const capture = await captureSurface();
  expect(capture.request.model).toBe("claude-sonnet-5-5");
  expect(capture.cliVersion).toBe(capture.runtime.claudeCode);
  // #4306: the maintainer requires the five common reads inline. This
  // in-process capture explicitly enables search; production keeps it off
  // until the non-blocking startup qualification in #4325 passes.
  expect(
    capture.request.tools
      .filter((tool) => tool.name.startsWith("mcp__brain__"))
      .map((tool) => tool.name)
      .sort(),
  ).toEqual([
    "mcp__brain__brain_context",
    "mcp__brain__brain_list",
    "mcp__brain__brain_read",
    "mcp__brain__brain_read_many",
    "mcp__brain__brain_search",
  ]);
  expect(
    deferredToolNames(capture.request)
      .filter((name) => name.startsWith("mcp__brain__"))
      .sort(),
  ).toEqual([
    "mcp__brain__brain_add",
    // The core server's fixed Apify tools (#3162): deferred like every core tool, and refused in a worker,
    // which holds neither the token nor the ledger; the turn's own Apify tools are the eager bridge ones.
    // Every session disallows them, like the in-worker compute tools (#3788). This capture serves core
    // in-process, where the CLI still lists a disallowed tool; over the `.mcp.json` stdio server it drops them.
    "mcp__brain__brain_apify_abort",
    "mcp__brain__brain_apify_approvals",
    "mcp__brain__brain_apify_availability",
    "mcp__brain__brain_apify_discover",
    "mcp__brain__brain_apify_inspect",
    "mcp__brain__brain_apify_prepare",
    "mcp__brain__brain_apify_results",
    "mcp__brain__brain_apify_revoke",
    "mcp__brain__brain_apify_run",
    "mcp__brain__brain_apify_status",
    "mcp__brain__brain_archive",
    "mcp__brain__brain_compute_cancel",
    "mcp__brain__brain_compute_collect",
    "mcp__brain__brain_compute_health",
    "mcp__brain__brain_compute_plan",
    "mcp__brain__brain_compute_run",
    "mcp__brain__brain_compute_status",
    "mcp__brain__brain_graph",
    "mcp__brain__brain_update",
  ]);
  // 24 before the six external compute bridge tools (#3108), the ten fixed Apify bridge tools (#3162), read_attachment (#3154)
  // the four host GitHub tools, two reads (#3797) and two writes (#3798), request_image_markup (#3975), immutable reference_read (#3613),
  // and the six host Gmail tools (#4207).
  expect(
    capture.request.tools.filter((tool) => tool.name.startsWith("mcp__brain-ui__")),
  ).toHaveLength(53);
  for (const name of [
    "inbox_list",
    "inbox_get",
    "inbox_add",
    "resolve_action",
    "complete_share",
    "turn_temp",
    "reference_source",
    "reference_worktree",
    "reference_read",
    "brain_compute_health",
    "brain_compute_plan",
    "brain_compute_run",
    "brain_compute_status",
    "brain_compute_cancel",
    "brain_compute_collect",
    "brain_apify_availability",
    "brain_apify_approvals",
    "brain_apify_revoke",
    "brain_apify_discover",
    "brain_apify_inspect",
    "brain_apify_prepare",
    "brain_apify_run",
    "brain_apify_status",
    "brain_apify_results",
    "brain_apify_abort",
    "read_attachment",
    "brain_github_issue_read",
    "brain_github_issue_search",
    "brain_github_issue_create",
    "brain_github_issue_comment",
    "request_image_markup",
    "brain_google_gmail_search",
    "brain_google_gmail_read",
    "brain_google_gmail_modify",
    "brain_google_gmail_trash",
    "brain_google_gmail_draft",
    "brain_google_gmail_send",
  ]) {
    const tool = capture.request.tools.find((tool) => tool.name === `mcp__brain-ui__${name}`);
    expect(tool?.input_schema).toBeDefined();
    expect(tool?.defer_loading).not.toBe(true);
  }
  expect(capture.request.tools.map((tool) => tool.name)).toContain("Skill");
  expect(capture.request.tools.map((tool) => tool.name)).toContain("Read");
  const text = JSON.stringify(capture.request.messages);
  expect(capture.fixtureSkills).toHaveLength(3);
  for (const skill of capture.fixtureSkills)
    expect(text).toContain(`${skill.name}: ${skill.description}`);
});
