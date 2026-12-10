// Settings › Google wired to the owner-only routes (#4218): the container
// for the kit's GoogleSettingsSection, GooglePolicyControls,
// GoogleTrainingConfirmations and GoogleDisconnectFlow, with the remembered
// approvals (#4212) inside it. The double is the root's `request`, the one
// transport every API call goes through; every test asserts the requests it
// caused, method, path and body, in order. Same containment contract as
// google-standing.test.tsx: the DOM module first, `afterAll(unregister)`, and
// queries off `render()`.
import { registerGoogleStandingDom, unregisterGoogleStandingDom } from "./google-standing-dom.js";

registerGoogleStandingDom();

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { GOOGLE_SETTINGS_CLASS_MODES } from "@schlessera/brain-ui-kit";
import type {
  GoogleDisconnectPreviewRead,
  GoogleDisconnectResultRead,
  GoogleSettingsRead,
} from "@schlessera/brain-ui-sdk/protocol";
import { GOOGLE_CLASS_MODES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { GoogleSection } from "../../src/components/settings/google-section.js";
import { checkHiddenLabel, checkSendTo } from "../../src/lib/google-settings.js";

const ODYSSEUS = "odysseus@example.com";
const NOW = new Date(2026, 6, 12, 18, 30).getTime();
const READ = "https://www.googleapis.com/auth/gmail.readonly";
const WRITE = "https://www.googleapis.com/auth/gmail.modify";
const HASH = "a".repeat(64);
const OPERATIONS = [
  ["gmail.search", "read"],
  ["gmail.thread.get", "read"],
  ["gmail.message.get", "read"],
  ["gmail.draft.get", "read"],
  ["gmail.labels.list", "read"],
  ["gmail.modify", "reversible"],
  ["gmail.draft.save", "reversible"],
  ["gmail.trash", "irreversible"],
  ["gmail.draft.send", "irreversible"],
] as const;

function status(over: Partial<GoogleSettingsRead["account"]> = {}): GoogleSettingsRead {
  return {
    account: {
      state: "available",
      reason: null,
      detail: null,
      email: ODYSSEUS,
      connectedAt: new Date(2026, 6, 6, 7, 30).toISOString(),
      scopes: [
        { scope: READ, granted: true, needed: true },
        { scope: "openid", granted: true, needed: true },
        { scope: "email", granted: true, needed: true },
        { scope: WRITE, granted: true, needed: true },
      ],
      write: true,
      policyWrites: true,
      revocation: null,
      disconnect: null,
      ...over,
    },
    endpoints: [
      {
        service: "gmail",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        state: "unchecked",
        reason: null,
        checkedAt: null,
      },
    ],
    checking: false,
    policy: {
      path: "context/policies/governance.md",
      hash: HASH,
      valid: true,
      enabled: true,
      account: ODYSSEUS,
      services: ["gmail"],
      modes: { read: "allow", reversible: "ask", irreversible: "ask" },
      operations: OPERATIONS.map(([id, base]) => ({
        id,
        base,
        override: id === "gmail.trash" ? ("deny" as const) : null,
      })),
      sendTo: ["self", "*@example.com"],
      hiddenLabels: ["Label_7"],
    },
    voice: { account: ODYSSEUS, providers: ["gpt-live", "gemini-live"] },
  };
}
const RESTRICTED = status({
  state: "unavailable",
  reason: "revoked",
  detail: "Google refused to refresh the connected account's access.",
  revocation: {
    cause: "refresh_refused",
    at: new Date(2026, 6, 11, 9, 14).toISOString(),
    kept: true,
  },
});
const CLAUDE = {
  kind: "model" as const,
  backend: "claude",
  origin: "https://api.anthropic.com",
  billing: "subscription" as const,
  vendor: "anthropic",
};
const CONFIRMATIONS = [
  {
    id: "conf-claude",
    recipient: CLAUDE,
    account: ODYSSEUS,
    confirmedAt: new Date(2026, 6, 9, 8, 5).getTime(),
  },
];
const GPT_CONFIRMATION = {
  id: "conf-gpt",
  recipient: { kind: "voice" as const, provider: "gpt-live" as const },
  account: ODYSSEUS,
  confirmedAt: NOW,
};
const review = (state: string, extra: Record<string, unknown> = {}) => ({
  requestId: "google-1",
  turnId: "settings-google-1",
  path: "context/policies/governance.md",
  state,
  rationale: "Settings: set Google reads to Allow.",
  baseHash: HASH,
  proposedHash: "b".repeat(64),
  frontmatterDiff: "+     reversible: allow",
  bodyChanged: false,
  bodyDiff: "",
  sections: ["google.modes.reversible"],
  message: state === "updated" ? "Policy updated." : "Policy unchanged.",
  warnings: [],
  ...extra,
});
const PROPOSAL = {
  turn_id: "settings-google-1",
  request_id: "google-1",
  review: review("pending"),
};
const PREVIEW: GoogleDisconnectPreviewRead = {
  credential: { state: "available", reason: null, account: ODYSSEUS, revocation: null },
  chats: [
    {
      sessionId: "chat-loom",
      title: "Reply to Penelope about the loom",
      markedAt: new Date(2026, 6, 10, 17, 40).toISOString(),
    },
    {
      sessionId: "chat-suitors",
      title: "Sort the suitors' letters",
      markedAt: new Date(2026, 6, 11, 9, 14).toISOString(),
    },
    {
      sessionId: "chat-untitled",
      title: null,
      markedAt: new Date(2026, 6, 11, 9, 20).toISOString(),
    },
  ],
  unfinished: [],
  purges: ["google_home", "google_read_grants"],
  unreachable: ["provider_copies", "backups", "exports", "note_history"],
};
const RESULT: GoogleDisconnectResultRead = {
  status: "complete",
  account: ODYSSEUS,
  revocation: { state: "revoked", reason: null, manualStep: null },
  token: "removed",
  intent: "kept",
  home: { removed: ["token.enc"], failed: [] },
  stores: [{ store: "google_read_grants", outcome: "purged" }],
  chats: {
    deleted: ["chat-loom", "chat-untitled"],
    kept: [{ sessionId: "chat-suitors", holdsGoogleData: true }],
    failed: [],
  },
  unreachable: ["provider_copies", "backups", "exports", "note_history"],
};

interface Sent {
  path: string;
  method: string;
  body: unknown;
}
type Answer = { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;
const roots: BrainUiRoot[] = [];
let sent: Sent[] = [];
let answers: Map<string, Array<() => Answer>>;
let clock: ReturnType<typeof spyOn> | undefined;

/** The routes' default answers; a test queues its own with `answer`, each used once, before these. */
function defaults(request: Sent): Answer {
  const key = `${request.method} ${request.path}`;
  if (key === "GET /api/google/status") return { body: status() };
  if (key === "GET /api/google/training-confirmations")
    return { body: { confirmations: CONFIRMATIONS } };
  if (key === "GET /api/google/approvals") return { body: { approvals: [] } };
  if (key === "GET /api/google/disconnect") return { body: PREVIEW };
  return { status: 500, body: { error: `unexpected ${key}` } };
}
function answer(key: string, ...queued: Array<() => Answer>) {
  answers.set(key, [...(answers.get(key) ?? []), ...queued]);
}
/** An answer the test releases itself. */
function held() {
  const gate = Promise.withResolvers<{ status?: number; body: unknown }>();
  return {
    answer: () => gate.promise,
    release: (body: unknown, status = 200) => gate.resolve({ status, body }),
  };
}

beforeEach(() => {
  clock = spyOn(Date, "now").mockReturnValue(NOW);
  answers = new Map();
  sent = [];
});
afterEach(async () => {
  await act(async () => {
    cleanup();
    for (const root of roots.splice(0)) root.dispose();
  });
  clock?.mockRestore();
});
afterAll(async () => {
  await unregisterGoogleStandingDom();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((done) => setTimeout(done, 0));
  });

function mount() {
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const request: Sent = {
        path: new URL(String(url), "http://localhost/").pathname,
        method: init?.method ?? "GET",
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      };
      sent.push(request);
      const key = `${request.method} ${request.path}`;
      const queued = answers.get(key)?.shift();
      const { status = 200, body } = await (queued ? queued() : defaults(request));
      return Response.json(body, { status });
    },
  });
  roots.push(root);
  const view = render(
    <BrainUiProvider root={root}>
      <GoogleSection active layout="inline" />
    </BrainUiProvider>,
  );
  const $ = <T extends HTMLElement = HTMLElement>(
    selector: string,
    scope: ParentNode = view.container,
  ) => {
    const found = scope.querySelector<T>(selector);
    if (!found) throw new Error(`nothing matches ${selector}`);
    return found;
  };
  const named = (name: string, scope: ParentNode = view.container): HTMLElement => {
    const found = [
      ...scope.querySelectorAll<HTMLElement>(
        "button, [role='button'], [role='radio'], [role='switch'], input",
      ),
    ].find((el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name);
    if (!found) throw new Error(`no control named ${name}`);
    return found;
  };
  const click = async (el: HTMLElement) => {
    await act(async () => el.click());
    await flush();
  };
  return { root, view, $, named, click };
}
/** Every request after the section's first reads, as [method, path] or [method, path, body]. */
const after = (count: number) =>
  sent
    .slice(count)
    .map((r) => (r.body === undefined ? [r.method, r.path] : [r.method, r.path, r.body]));
const FIRST_READS = [
  ["GET", "/api/google/status"],
  ["GET", "/api/google/training-confirmations"],
];

describe("the section's read", () => {
  test("draws the account, its grant, the endpoints and the policy from the status read", async () => {
    const s = mount();
    await flush();
    expect(sent.map((r) => [r.method, r.path]).slice(0, 2), "GOOGLE_SECTION_FIRST_READS").toEqual(
      FIRST_READS,
    );
    expect(s.$("[data-google-account-email]").textContent, "GOOGLE_SECTION_FROM_STATUS").toBe(
      ODYSSEUS,
    );
    expect(
      [...s.view.container.querySelectorAll("[data-google-scope]")].map((li) =>
        li.getAttribute("data-google-scope"),
      ),
    ).toEqual(["granted", "granted", "granted", "granted"]);
    expect(s.$("[data-google-write]").getAttribute("data-google-write")).toBe("granted");
    expect(s.$("[data-google-endpoint-state]").textContent).toBe("Not checked yet");
    expect(s.$("[data-google-entries='send_to']").textContent).toContain("*@example.com");
    expect(
      s.$("[data-google-approvals-section]"),
      "the remembered approvals sit inside the section",
    ).toBeTruthy();
    expect(s.$("[data-google-settings] [data-google-approvals-section]")).toBeTruthy();
  });

  test("restricted: the cause, only the purge, and nothing that would contact Google", async () => {
    answer("GET /api/google/status", () => ({ body: RESTRICTED }));
    const s = mount();
    await flush();
    expect(s.view.container.textContent, "GOOGLE_SECTION_RESTRICTED_CAUSE").toContain(
      "Google refused to renew Brain's access: it was revoked at Google.",
    );
    const controls = [
      ...s.view.container.querySelectorAll("[data-google-settings] [role='button']"),
    ].map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim());
    expect(controls, "GOOGLE_SECTION_RESTRICTED_ONLY_PURGE").toEqual(["Purge and disconnect…"]);
  });

  test("restricted: the remembered approvals stay listed, and each can be revoked on its own (review F6)", async () => {
    answer("GET /api/google/status", () => ({ body: RESTRICTED }));
    answer("GET /api/google/approvals", () => ({
      body: {
        approvals: [
          {
            id: "appr-archive",
            principal_id: "owner-odysseus",
            brain_id: "brain-ithaca",
            account_identity: ODYSSEUS,
            operation: "gmail.modify",
            entity: "archive",
            approved_at: new Date(2026, 6, 11, 9, 0).getTime(),
          },
        ],
      },
    }));
    answer("POST /api/google/approvals/revoke", () => ({ body: { revoked: true } }));
    const s = mount();
    await flush();
    const revoke = s.view.container.querySelector<HTMLElement>(
      "[data-google-settings] [data-google-approvals-section] [role='button'][aria-label^='Revoke ']",
    );
    expect(revoke, "GOOGLE_SECTION_RESTRICTED_APPROVALS_LISTED").toBeTruthy();
    expect(
      [
        ...s.view.container.querySelectorAll(
          "[data-google-settings] :is(h2, h3, [role='heading'])",
        ),
      ].map((h) => `${h.getAttribute("aria-level") ?? h.tagName.slice(1)} ${h.textContent}`),
      "GOOGLE_SECTION_RESTRICTED_OUTLINE",
    ).toEqual(["2 Google", "3 Google's MCP endpoints", "3 Remembered Gmail approvals"]);
    expect(
      sent.map((r) => [r.method, r.path]),
      "GOOGLE_SECTION_RESTRICTED_APPROVALS_LISTED",
    ).toContainEqual(["GET", "/api/google/approvals"]);
    const before = sent.length;
    await s.click(revoke!);
    expect(after(before), "GOOGLE_SECTION_RESTRICTED_APPROVAL_REVOKED").toEqual([
      ["POST", "/api/google/approvals/revoke", { id: "appr-archive" }],
    ]);
    expect(
      s.view.container.querySelector("[aria-label^='Revoke ']"),
      "GOOGLE_SECTION_RESTRICTED_APPROVAL_REVOKED",
    ).toBeNull();
    // Nothing that would contact Google appears beside them: no endpoint check, no policy controls.
    expect(s.view.container.textContent).not.toContain("Check again");
    expect(s.view.container.querySelector("[data-google-entries]")).toBeNull();
  });

  test("a server without the routes, or a principal who is not the owner, sees no section", async () => {
    for (const code of [403, 404]) {
      answer("GET /api/google/status", () => ({ status: code, body: { error: "no" } }));
      const s = mount();
      await flush();
      expect(
        s.view.container.querySelector("[data-google-settings]"),
        `GOOGLE_SECTION_HIDDEN_${code}`,
      ).toBeNull();
      cleanup();
    }
    // A 401 is the root's sign-in: nothing of the owner's is drawn.
    answer("GET /api/google/status", () => ({ status: 401, body: { error: "no" } }));
    const s = mount();
    await flush();
    expect(
      s.view.container.querySelector("[data-google-account-email]"),
      "GOOGLE_SECTION_401_DRAWS_NOTHING",
    ).toBeNull();
  });

  test("Check again lists the endpoints once and draws the answer", async () => {
    const check = held();
    answer("POST /api/google/endpoints/check", check.answer);
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(s.named("Check again"));
    await s.click(s.named("Checking…"));
    expect(after(before), "GOOGLE_SECTION_CHECK_ONCE").toEqual([
      ["POST", "/api/google/endpoints/check", {}],
    ]);
    check.release({
      endpoints: [
        {
          service: "gmail",
          url: "https://gmailmcp.googleapis.com/mcp/v1",
          state: "refused",
          reason: "http_403",
          checkedAt: new Date(NOW).toISOString(),
        },
      ],
    });
    await flush();
    expect(s.$("[data-google-endpoint-state]").textContent, "GOOGLE_SECTION_CHECK_DRAWN").toBe(
      "Refused Brain's request · checked 18:30",
    );
  });
});

describe("policy controls", () => {
  test("a mode proposes the complete modes object for review, and nothing else; Approve and write is the only write", async () => {
    answer("POST /api/google/policy", () => ({ body: PROPOSAL }));
    answer("POST /api/google/policy/settings-google-1/google-1", () => ({
      body: review("updated"),
    }));
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(s.named("Allow", s.$("[data-google-class='reversible'] [role='radiogroup']")));
    expect(after(before), "GOOGLE_POLICY_MODES_PROPOSAL").toEqual([
      [
        "POST",
        "/api/google/policy",
        {
          edit: { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
          baseHash: HASH,
        },
      ],
    ]);
    expect(s.$("[data-google-review]").textContent).toContain(
      "Settings: set Google reads to Allow.",
    );
    const proposed = sent.length;
    await s.click(s.named("Approve and write"));
    expect(after(proposed), "GOOGLE_POLICY_ONLY_THE_REVIEW_WRITES").toEqual([
      ["POST", "/api/google/policy/settings-google-1/google-1", { approve: true }],
      ["GET", "/api/google/status"],
    ]);
    expect(s.view.container.querySelector("[data-google-review]")).toBeNull();
  });

  test("each other control proposes the complete new value of its own key", async () => {
    const s = mount();
    await flush();
    const proposals = () =>
      sent.filter((r) => r.method === "POST" && r.path === "/api/google/policy").map((r) => r.body);
    // Each proposal is refused, so the controls answer again at once and the next one can propose.
    const refuse = () => ({
      status: 409,
      body: { error: "The policy already says this.", code: "unchanged" },
    });
    answer("POST /api/google/policy", refuse, refuse, refuse, refuse);
    await s.click(s.$("[data-google-operations-toggle]"));
    await s.click(s.named("Allow", s.$("[data-google-operation='gmail.draft.save']")));
    const input = s.$<HTMLInputElement>("[data-google-entries='send_to'] input");
    await act(async () => {
      input.value = " penelope@example.com ";
    });
    await s.click(s.named("Add recipient"));
    await s.click(s.named("Unhide Label_7"));
    await s.click(s.named("Remove *@example.com"));
    expect(proposals(), "GOOGLE_POLICY_EACH_KEY_COMPLETE").toEqual([
      {
        edit: { operations: { "gmail.trash": "deny", "gmail.draft.save": "allow" } },
        baseHash: HASH,
      },
      { edit: { send_to: ["self", "*@example.com", "penelope@example.com"] }, baseHash: HASH },
      { edit: { hidden_labels: [] }, baseHash: HASH },
      { edit: { send_to: ["self"] }, baseHash: HASH },
    ]);
    expect(
      sent.filter((r) => r.method === "POST" && r.path !== "/api/google/policy"),
      "GOOGLE_POLICY_NO_DIRECT_WRITE",
    ).toEqual([]);
  });

  test("a list entry the policy schema refuses is refused in place and proposes nothing", async () => {
    const s = mount();
    await flush();
    const before = sent.length;
    const input = s.$<HTMLInputElement>("[data-google-entries='hidden_labels'] input");
    await act(async () => {
      input.value = "Suitors";
    });
    await s.click(s.named("Hide label"));
    expect(
      s.$("[data-google-entries='hidden_labels'] [data-google-refusal]").textContent,
      "GOOGLE_POLICY_LABEL_REFUSED",
    ).toBe("Use a Gmail label id, such as INBOX or Label_123, never a label name.");
    expect(after(before)).toEqual([]);
  });

  test("the container's checks are the policy schema's rules and bounds", () => {
    expect(checkSendTo("self", []), "GOOGLE_CHECK_SEND_TO").toBeNull();
    expect(checkSendTo("*@example.com", [])).toBeNull();
    expect(checkSendTo("Penelope <penelope@example.com>", []), "GOOGLE_CHECK_SEND_TO_REFUSES").toBe(
      "Use self, *@domain for exactly one domain, or one plain address with no display name.",
    );
    expect(checkSendTo("*@*.example.com", [])).not.toBeNull();
    expect(checkSendTo("telemachus@example.com", Array(256).fill("self"))).toBe(
      "The list holds at most 256 entries.",
    );
    expect(checkHiddenLabel("Label_12", []), "GOOGLE_CHECK_HIDDEN_LABEL").toBeNull();
    expect(checkHiddenLabel("INBOX", [])).toBeNull();
    expect(checkHiddenLabel("Suitors", [])).not.toBeNull();
    expect(checkHiddenLabel("Label_1", Array(256).fill("INBOX"))).toBe(
      "The list holds at most 256 labels.",
    );
  });

  test("the kit's class modes are the policy schema's", () => {
    expect(GOOGLE_SETTINGS_CLASS_MODES, "GOOGLE_SETTINGS_CLASS_MODES_PINNED").toEqual(
      GOOGLE_CLASS_MODES as unknown as typeof GOOGLE_SETTINGS_CLASS_MODES,
    );
  });

  test("a proposal's promise settles with its request: fulfilled with the review, rejected on a refusal", async () => {
    const proposal = held();
    answer("POST /api/google/policy", proposal.answer);
    const s = mount();
    await flush();
    await s.click(s.named("Deny", s.$("[data-google-class='read'] [role='radiogroup']")));
    expect(
      s
        .named("Ask", s.$("[data-google-class='reversible'] [role='radiogroup']"))
        .getAttribute("aria-disabled"),
      "GOOGLE_POLICY_HELD_UNTIL_SETTLED",
    ).toBe("true");
    proposal.release({ error: "Answer the open policy reviews first.", code: "busy" }, 409);
    await flush();
    expect(
      s
        .named("Ask", s.$("[data-google-class='reversible'] [role='radiogroup']"))
        .getAttribute("aria-disabled"),
      "GOOGLE_POLICY_REFUSAL_RELEASES",
    ).not.toBe("true");
    expect(s.view.container.textContent).toContain(
      "Unchanged: Answer the open policy reviews first.",
    );
  });
});

describe("training confirmations", () => {
  test("giving a voice confirmation names the policy's account, holds until it settles, and reads the list again", async () => {
    const give = held();
    answer("POST /api/google/training-confirmations/confirm", give.answer);
    answer("GET /api/google/training-confirmations", () => ({
      body: { confirmations: CONFIRMATIONS },
    }));
    answer("GET /api/google/training-confirmations", () => ({
      body: { confirmations: [...CONFIRMATIONS, GPT_CONFIRMATION] },
    }));
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(s.named(`Confirm GPT-Live for ${ODYSSEUS}…`));
    await s.click(s.named("Confirm: GPT-Live does not train on my data"));
    expect(
      s.$("[data-google-training-confirmations]").textContent,
      "GOOGLE_TRAINING_HELD_WHILE_GIVING",
    ).toContain("Confirming…");
    await s.click(s.named("Confirm: GPT-Live does not train on my data"));
    expect(after(before), "GOOGLE_TRAINING_VOICE_PAYLOAD").toEqual([
      [
        "POST",
        "/api/google/training-confirmations/confirm",
        { recipient: { kind: "voice", provider: "gpt-live" }, account: ODYSSEUS },
      ],
    ]);
    give.release({ confirmation: GPT_CONFIRMATION });
    await flush();
    expect(after(before).slice(1), "GOOGLE_TRAINING_GIVE_REREADS").toEqual([
      ["GET", "/api/google/training-confirmations"],
    ]);
    expect(
      s.named(`Withdraw the confirmation for GPT-Live (Voice) and ${ODYSSEUS}`),
      "the new confirmation is listed",
    ).toBeTruthy();
  });

  test("withdrawing sends exactly that id, reads the list again, and a refusal is drawn", async () => {
    answer("POST /api/google/training-confirmations/withdraw", () => ({
      body: { withdrawn: true },
    }));
    answer("GET /api/google/training-confirmations", () => ({
      body: { confirmations: CONFIRMATIONS },
    }));
    answer("GET /api/google/training-confirmations", () => ({ body: { confirmations: [] } }));
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(
      s.named(`Withdraw the confirmation for Anthropic (Claude · subscription) and ${ODYSSEUS}`),
    );
    expect(after(before), "GOOGLE_TRAINING_WITHDRAW_REREADS").toEqual([
      ["POST", "/api/google/training-confirmations/withdraw", { id: "conf-claude" }],
      ["GET", "/api/google/training-confirmations"],
    ]);
    expect(
      s.view.container.querySelector("[data-google-training-confirmations] [role='alert']"),
    ).toBeNull();
  });

  test("a refused voice confirmation is drawn, and the control answers again", async () => {
    answer("POST /api/google/training-confirmations/confirm", () => ({
      status: 409,
      body: {
        error: "Google revoked Brain's access to this account. Nothing was recorded.",
        code: "google_restricted",
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named(`Confirm GPT-Live for ${ODYSSEUS}…`));
    await s.click(s.named("Confirm: GPT-Live does not train on my data"));
    expect(s.view.container.textContent, "GOOGLE_TRAINING_REFUSAL_DRAWN").toContain(
      "Couldn't confirm: Google revoked Brain's access to this account. Nothing was recorded.",
    );
  });
});

describe("disconnect", () => {
  const keep = (s: ReturnType<typeof mount>, title: string) => s.named(`Keep “${title}”`);

  test("sends exactly the reviewed and kept chats, and draws the answer", async () => {
    answer("POST /api/google/disconnect", () => ({ body: RESULT }));
    const s = mount();
    await flush();
    await s.click(s.named(`Disconnect ${ODYSSEUS}…`));
    expect(s.view.container.textContent).toContain("Untitled chat");
    await s.click(keep(s, "Sort the suitors' letters"));
    await s.click(s.named("Continue"));
    const before = sent.length;
    await s.click(s.named("Disconnect and delete 2 chats"));
    expect(after(before).slice(0, 1), "GOOGLE_DISCONNECT_REVIEWED_AND_KEPT").toEqual([
      [
        "POST",
        "/api/google/disconnect",
        { reviewed: ["chat-loom", "chat-suitors", "chat-untitled"], keep: ["chat-suitors"] },
      ],
    ]);
    expect(
      s.view.container.querySelector("[data-google-disconnect='done']"),
      "GOOGLE_DISCONNECT_ANSWER_DRAWN",
    ).toBeTruthy();
    expect(s.view.container.textContent).toContain("still hold");
  });

  test("a chat marked since the preview (409) reads the preview again and reviews the new list", async () => {
    answer("POST /api/google/disconnect", () => ({
      status: 409,
      body: {
        error: "GOOGLE_DISCONNECT_STALE",
        reason: "stale",
        message:
          "A chat received Google data since the preview. Review the list again; nothing was changed.",
      },
    }));
    answer("GET /api/google/disconnect", () => ({ body: PREVIEW }));
    answer("GET /api/google/disconnect", () => ({
      body: {
        ...PREVIEW,
        chats: [
          ...PREVIEW.chats,
          {
            sessionId: "chat-raft",
            title: "Build the raft",
            markedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named(`Disconnect ${ODYSSEUS}…`));
    await s.click(s.named("Continue"));
    const before = sent.length;
    await s.click(s.named("Disconnect and delete 3 chats"));
    expect(after(before), "GOOGLE_DISCONNECT_409_REREADS").toEqual([
      [
        "POST",
        "/api/google/disconnect",
        { reviewed: ["chat-loom", "chat-suitors", "chat-untitled"], keep: [] },
      ],
      ["GET", "/api/google/disconnect"],
    ]);
    expect(keep(s, "Build the raft"), "GOOGLE_DISCONNECT_NEW_REVIEW").toBeTruthy();
    expect(s.view.container.querySelector("[data-google-disconnect='done']")).toBeNull();
  });

  test("restricted: the purge opens the same flow, and sends nothing to Google itself", async () => {
    answer("GET /api/google/status", () => ({ body: RESTRICTED }));
    answer("GET /api/google/disconnect", () => ({
      body: {
        ...PREVIEW,
        credential: {
          ...PREVIEW.credential,
          state: "unavailable",
          reason: "revoked",
          revocation: RESTRICTED.account.revocation,
        },
      },
    }));
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(s.named("Purge and disconnect…"));
    expect(after(before), "GOOGLE_DISCONNECT_PURGE_PREVIEWS").toEqual([
      ["GET", "/api/google/disconnect"],
    ]);
    expect(s.$("[data-google-disconnect]").getAttribute("data-google-disconnect")).toBe("review");
  });
});
