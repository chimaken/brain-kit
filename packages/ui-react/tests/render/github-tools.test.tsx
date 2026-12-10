// The host GitHub tools' results as the ui-kit GitHub components (#3795):
// every spelling on every backend, the fallback, honest absent states, direct
// links only after #3797's validator, untrusted bodies end to end, and the
// write views W1–W4. Props-only, keyless, mounted in happy-dom.
import { registerGithubToolsDom, unregisterGithubToolsDom } from "./github-tools-dom.js";

registerGithubToolsDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render as mount, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { visibleToolName, type ToolCallView } from "@schlessera/brain-ui-sdk/client";
import type { ApprovalDisplay } from "@schlessera/brain-ui-sdk/protocol";
import { GITHUB_TOOL_NAMES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { resetToolRenderers, resolveToolRenderer } from "../../../ui-sdk/src/client/renderers.js";
import { registerBuiltinRenderers } from "../../src/components/chat/renderers/index.js";
import { ToolPermissionCard } from "../../src/components/chat/tool-permission-card.js";
import { createBrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import type { GithubPullRequest } from "@schlessera/brain-ui-sdk/tool-contracts";
import { reviewerRows } from "../../src/components/chat/renderers/github-mapping.js";
import { reportDetailAnswer } from "../../src/components/chat/tool-cards/github-cards.js";
import type { GithubDetailResult } from "../../src/lib/github-details.js";
import {
  HOSTILE_BODY,
  author,
  comment,
  envelope,
  issue,
  pull,
  refusal,
  search,
  user,
} from "../github-fixtures.js";

const roots: ReturnType<typeof createBrainUiRoot>[] = [];
const requested: string[] = [];
afterEach(async () => {
  await act(async () => {
    cleanup();
    for (const root of roots.splice(0)) root.dispose();
  });
  requested.length = 0;
  answer = () => new Response("{}", { status: 404 });
});
afterAll(async () => {
  await act(async () => cleanup());
  resetToolRenderers();
  await unregisterGithubToolsDom();
});

/** What the next detail-route call answers; the default is a 404 with no body. */
let answer: (url: string) => Response | Promise<Response> = () =>
  new Response("{}", { status: 404 });

function render(ui: ReactElement) {
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      requested.push(String(url));
      return answer(String(url));
    },
  });
  roots.push(root);
  // A session, so avatars and detail pages are possible: a test that finds
  // neither has proved the card did not ask, not that it could not.
  root.stores.chat.setState({ activeSessionId: "session-odysseus" });
  return mount(<BrainUiProvider root={root}>{ui}</BrainUiProvider>);
}

type Tool = keyof typeof GITHUB_TOOL_NAMES;
const spellings = (tool: Tool) =>
  [
    [visibleToolName(GITHUB_TOOL_NAMES[tool], "claude"), "claude"],
    [visibleToolName(GITHUB_TOOL_NAMES[tool], "pi"), "pi"],
    [`mcp__brain_ui__${GITHUB_TOOL_NAMES[tool]}`, "claude"],
  ] as const;

function call(name: string, output: unknown, over: Partial<ToolCallView> = {}): ToolCallView {
  return {
    id: "g1",
    name,
    input: {},
    ...(output === undefined
      ? {}
      : { output: typeof output === "string" ? output : JSON.stringify(output) }),
    isError: false,
    ...over,
  };
}

function output(tool: Tool, result: unknown, backend: "claude" | "pi" = "pi") {
  registerBuiltinRenderers();
  const name = visibleToolName(GITHUB_TOOL_NAMES[tool], backend);
  const renderer = resolveToolRenderer(call(name, undefined), backend)!;
  const Output = renderer.Output!;
  return render(<Output tool={call(name, result)} />);
}

describe("binding", () => {
  test("every tool resolves under every spelling, on both backends, to its GitHub renderer", () => {
    registerBuiltinRenderers();
    const labels: Record<Tool, string> = {
      read: "GitHub",
      search: "GitHub search",
      create: "GitHub issue",
      comment: "GitHub comment",
    };
    for (const tool of Object.keys(GITHUB_TOOL_NAMES) as Tool[]) {
      for (const [name, backend] of spellings(tool)) {
        expect(
          resolveToolRenderer(call(name, undefined), backend)?.label,
          `${name} on ${backend}`,
        ).toBe(labels[tool]);
      }
    }
  });

  test("each read result renders its dedicated component on both backends", () => {
    for (const backend of ["claude", "pi"] as const) {
      expect(
        output("read", envelope("read", issue()), backend).container.querySelector(
          "[data-github-issue]",
        ),
        `issue on ${backend}`,
      ).not.toBeNull();
      expect(
        output("read", envelope("read", pull()), backend).container.querySelector(
          "[data-github-pr]",
        ),
        `PR on ${backend}`,
      ).not.toBeNull();
      expect(
        output("search", envelope("search", search()), backend).container.querySelector(
          "[data-github-results]",
        ),
        `search on ${backend}`,
      ).not.toBeNull();
    }
  });

  test("output that is not a result envelope falls back to its own words", () => {
    const { container } = output("read", "GitHub tool host failed: socket closed");
    expect(container.querySelector("[data-github-issue], [data-github-pr]")).toBeNull();
    expect(container.textContent).toContain("socket closed");
  });

  test("a refusal is drawn in its own words", () => {
    const { container } = output(
      "read",
      refusal(
        "read",
        "unavailable",
        "no_credential",
        "This host has no GitHub credential for these tools.",
      ),
    );
    expect(container.textContent).toContain("This host has no GitHub credential");
  });

  test("the summary names the object, and nothing for an unparsed result", () => {
    registerBuiltinRenderers();
    const name = visibleToolName(GITHUB_TOOL_NAMES.read, "pi");
    const renderer = resolveToolRenderer(call(name, undefined), "pi")!;
    expect(renderer.summary?.(call(name, envelope("read", pull())))).toBe("ithaca/hall #412");
    expect(renderer.summary?.(call(name, "not json"))).toBeNull();
  });
});

describe("absent is absent", () => {
  test("no checks read 'None reported', never passing or zero", () => {
    const fact = output("read", envelope("read", pull({ checks: null }))).container.querySelector(
      "[data-github-fact='checks']",
    )!;
    expect(fact.textContent).toBe("Checks—None reported");
  });

  test("no review reported reads 'Not reported'", () => {
    const pr = pull({
      review_decisions: [],
      reviews: { items: [], total_count: null, has_more: true },
    });
    expect(
      output("read", envelope("read", pr)).container.querySelector("[data-github-fact='reviews']")!
        .textContent,
    ).toBe("Reviews—Not reported");
  });

  test("a deleted author reads as @ghost and asks for no avatar, while a named one does", () => {
    const { container } = output("read", envelope("read", issue({ author: author(null, null) })));
    expect(container.textContent).toContain("@ghost");
    const ghost = container.querySelector("[data-avatar-state='ghost']")!;
    expect(ghost.querySelector("img"), "no avatar request for a deleted account").toBeNull();
    const sources = [...container.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    expect(sources, "the comment author's avatar comes from the brain's route").toContain(
      "http://localhost/api/sessions/session-odysseus/github/avatars/philoetius?size=64",
    );
    expect(sources.some((src) => src?.includes("null") || src?.includes("ghost"))).toBe(false);
  });
});

describe("direct links pass #3797's validator or render nowhere", () => {
  const links = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLAnchorElement>("a[data-github-link]")].map((a) =>
      a.getAttribute("href"),
    );

  test("valid canonical, comment, review, commit and search URLs each render as a direct link", () => {
    const pr = output("read", envelope("read", pull()));
    expect(links(pr.container)).toEqual(
      expect.arrayContaining([
        "https://github.com/ithaca/hall/pull/412",
        "https://github.com/ithaca/hall/pull/412#issuecomment-7001",
        "https://github.com/ithaca/hall/pull/412#pullrequestreview-9001",
      ]),
    );
    fireEvent.click(pr.getByRole("tab", { name: /Commits/ }));
    expect(links(pr.container)).toContain(
      "https://github.com/ithaca/hall/commit/b81c0d4a8f3e2d1c0b9a8f7e6d5c4b3a29180716",
    );
    const found = output("search", envelope("search", search()));
    expect(links(found.container)).toContain(
      "https://github.com/ithaca/hall/issues?q=repo%3Aithaca%2Fhall+bow+is%3Aopen",
    );
  });

  for (const [label, swap] of [
    [
      "another host",
      (u: string) => u.replace("https://github.com/", "https://github.com.evil.example/"),
    ],
    ["another owner and repository", (u: string) => u.replace("/ithaca/hall/", "/circe/aeaea/")],
    ["another number", (u: string) => u.replace("/pull/412", "/pull/413")],
    ["http", (u: string) => u.replace("https:", "http:")],
  ] as const) {
    test(`a URL on ${label} renders no direct link in its slot, and nothing else changes`, () => {
      const base = pull();
      const swapped = pull({
        html_url: swap(base.html_url),
        comments: {
          ...base.comments,
          items: base.comments.items.map((c) => ({ ...c, html_url: swap(c.html_url) })),
        },
        reviews: {
          ...base.reviews,
          items: base.reviews.items.map((r) => ({ ...r, html_url: swap(r.html_url) })),
        },
        commits: {
          ...base.commits,
          items: base.commits.items.map((c) => ({
            ...c,
            html_url: swap(c.html_url.replace("/commit/", "/pull/412/commits/")),
          })),
        },
      });
      const pr = output("read", envelope("read", swapped));
      expect(links(pr.container), "no direct link in any slot").toEqual([]);
      const reference = output("read", envelope("read", base));
      const words = (el: HTMLElement) => (el.textContent ?? "").replaceAll("GitHub ↗", "");
      expect(words(pr.container), "the rest of the component is unchanged").toBe(
        words(reference.container),
      );
      const searchUrl = search().search_url;
      if (swap(searchUrl) !== searchUrl) {
        // A search URL has no number, so the number swap leaves it valid.
        const found = output(
          "search",
          envelope(
            "search",
            search({
              search_url: swap(searchUrl),
              items: search().items.map((i) => ({ ...i, html_url: swap(i.html_url) })),
            }),
          ),
        );
        expect(links(found.container), "no search or result link").toEqual([]);
      }
      fireEvent.click(within(pr.container).getByRole("tab", { name: /Commits/ }));
      expect(links(pr.container), "no commit link").toEqual([]);
    });
  }

  test("a search row whose URL names another issue number renders no link for that row", async () => {
    const item = search().items[0]!;
    const found = output(
      "search",
      envelope(
        "search",
        search({ items: [{ ...item, html_url: "https://github.com/ithaca/hall/issues/410" }] }),
      ),
    );
    await act(async () =>
      fireEvent.click(within(found.container).getByRole("button", { name: /Bow string frays/ })),
    );
    expect(links(found.container).filter((h) => h?.includes("/issues/4"))).toEqual([]);
    const valid = output("search", envelope("search", search()));
    await act(async () =>
      fireEvent.click(within(valid.container).getByRole("button", { name: /Bow string frays/ })),
    );
    expect(links(valid.container), "the same row with its own URL links").toContain(
      "https://github.com/ithaca/hall/issues/409",
    );
  });

  test("a search URL for another query or repository renders no search link", () => {
    for (const searchUrl of [
      "https://github.com/ithaca/hall/issues?q=other",
      "https://github.com/circe/aeaea/issues?q=repo%3Aithaca%2Fhall+bow+is%3Aopen",
      null,
    ]) {
      const found = output("search", envelope("search", search({ search_url: searchUrl })));
      expect(links(found.container).filter((h) => h?.includes("?q="))).toEqual([]);
    }
  });
});

describe("untrusted text, end to end through a tool result", () => {
  test("HTML, script and images stay text; javascript: is inert; the code block shows; https asks first", () => {
    const pwned = globalThis as { __pwned?: boolean };
    pwned.__pwned = false;
    const { container } = output(
      "read",
      envelope("read", issue({ body: HOSTILE_BODY, body_length: HOSTILE_BODY.length })),
    );
    const body = container.querySelector("[data-github-issue] [data-untrusted-text]")!;
    expect(
      body.querySelector("script, img, iframe, object, embed"),
      "no interpreted HTML or content image",
    ).toBeNull();
    expect(body.textContent).toContain("<script>");
    expect(body.querySelector("[data-untrusted-image]")).not.toBeNull();
    expect(body.querySelector("[data-untrusted-link-reason='scheme']")?.textContent).toBe(
      "(not a web link)",
    );
    const blocks = [...body.querySelectorAll("pre")].map((pre) => pre.textContent);
    expect(
      blocks.some((text) => text?.includes("bow --draw 40kg")),
      "the fenced code block shows",
    ).toBe(true);
    expect(
      blocks.some((text) => text?.startsWith("<script>")),
      "the HTML is a literal block",
    ).toBe(true);
    const asks = body.querySelector<HTMLButtonElement>("button[data-untrusted-link]")!;
    expect(asks.getAttribute("aria-label")).toBe(
      "the steward's report, outside link to ithaca-steward.example, asks first",
    );
    expect(body.querySelector("a")).toBeNull();
    expect(pwned.__pwned).toBe(false);
  });
});

describe("write views W1–W4", () => {
  function approval(
    tool: "create" | "comment",
    input: Record<string, unknown>,
    approvalDisplay?: ApprovalDisplay,
  ) {
    registerBuiltinRenderers();
    const name = visibleToolName(GITHUB_TOOL_NAMES[tool], "claude");
    const renderer = resolveToolRenderer(call(name, undefined), "claude")!;
    const Input = renderer.Input!;
    const tool_ = {
      ...call(name, undefined, { input, status: "pending_approval" }),
      ...(approvalDisplay ? { approvalDisplay } : {}),
    } as ToolCallView;
    return render(<Input tool={tool_} />);
  }

  test("W1: the issue approval shows exactly what will be posted, not posted, with no link", () => {
    const { container, getByRole } = approval("create", {
      repository: "ithaca/hall",
      title: "Cellar key log is not signed after dusk",
      body: "Two **signatures** per opening.",
      labels: ["stores"],
    });
    expect(container.textContent).toContain("Not posted");
    expect(container.textContent).toContain("Cellar key log is not signed after dusk");
    expect(container.querySelector("a")).toBeNull();
    fireEvent.click(getByRole("tab", { name: "Exact text" }));
    expect(container.querySelector("[data-github-exact]")?.textContent).toBe(
      "Two **signatures** per opening.",
    );
  });

  test("W2: a posted issue is the real object, with its validated link", () => {
    const { container } = output(
      "create",
      envelope("create", {
        kind: "issue_created",
        repository: "ithaca/hall",
        number: 401,
        title: "Cellar key log is not signed after dusk",
        labels: ["stores"],
        created_at: "2026-07-12T09:00:00Z",
        html_url: "https://github.com/ithaca/hall/issues/401",
      }),
    );
    expect(container.textContent).toContain("Posted by you via Brain");
    expect(container.querySelector("a[data-github-link]")?.getAttribute("href")).toBe(
      "https://github.com/ithaca/hall/issues/401",
    );
  });

  test("W3: declined, changed after approval, and outcome unknown", () => {
    expect(
      output(
        "create",
        refusal("create", "approval_declined", "declined", "You chose not to post."),
      ).container.querySelector("[data-github-write='declined']"),
    ).not.toBeNull();
    expect(
      output(
        "create",
        refusal("create", "approval_declined", "edited", "Edited after approval."),
      ).container.querySelector("[data-github-write='changed']"),
    ).not.toBeNull();
    expect(
      output(
        "comment",
        refusal(
          "comment",
          "upstream_error",
          "network",
          "GitHub did not answer; the write may still have been made.",
        ),
      ).container.querySelector("[data-github-write='unknown']"),
    ).not.toBeNull();
    // Any other refusal is the host's own words.
    expect(
      output(
        "create",
        refusal(
          "create",
          "policy_denied",
          "repository_not_allowed",
          "ithaca/hall is not open to GitHub writes.",
        ),
      ).container.textContent,
    ).toContain("not open to GitHub writes");
  });

  test("W4: the comment approval shows the target and the draft, not posted", () => {
    const { container } = approval("comment", {
      repository: "ithaca/hall",
      number: 388,
      body: "Filed #401 for the key log.",
    });
    expect(container.textContent).toContain("Not posted");
    expect(container.textContent).toContain("ithaca/hall #388");
    expect(container.textContent).toContain("Filed #401 for the key log.");
    expect(container.textContent, "the approval names a number, not its kind").not.toMatch(
      /Issue ·|PR ·/,
    );
    // With no host facts at all, both neutral states (#4154).
    expect(container.textContent, "W4_NO_FACTS_HOST_ACCOUNT").toContain(
      "The host's GitHub account",
    );
    expect(container.textContent, "W4_NO_FACTS_NEVER_GHOST").not.toContain("@ghost");
    expect(container.querySelector("a"), "W4_NO_FACTS_NO_LINK").toBeNull();
  });

  describe("W4 names only what the host verified (#4154)", () => {
    const input = { repository: "ithaca/hall", number: 388, body: "Filed #401 for the key log." };
    const poster = { login: "ithaca-brain", is_bot: false };
    const targets = {
      issue: { kind: "issue", html_url: "https://github.com/ithaca/hall/issues/388" },
      pr: { kind: "pull_request", html_url: "https://github.com/ithaca/hall/pull/388" },
      unknown: null,
    } as const;
    for (const known of [true, false]) {
      for (const [label, target] of Object.entries(targets)) {
        test(`${known ? "a verified" : "an unknown"} poster on ${label === "unknown" ? "an unverified target" : `a verified ${label}`}`, () => {
          const { container, getByRole } = approval("comment", input, {
            github: { poster: known ? poster : null, target },
          });
          const comment = getByRole("article");
          expect(comment.getAttribute("aria-label"), `W4_POSTER ${known} ${label}`).toBe(
            known
              ? "Comment not posted by @ithaca-brain"
              : "Comment not posted by the host's GitHub account",
          );
          expect(container.textContent, `W4_NEVER_GHOST ${known} ${label}`).not.toContain("@ghost");
          expect(comment.querySelector("img"), "the poster asks for no avatar").toBeNull();
          const ref = container.querySelector("[data-github-target] [data-github-ref]")!;
          const links = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
          if (target) {
            const word = target.kind === "pull_request" ? "PR" : "Issue";
            expect(ref.textContent, `W4_KIND ${known} ${label}`).toBe(`${word} · ithaca/hall #388`);
            expect(links, `W4_TARGET_LINK ${known} ${label}`).toEqual([target.html_url]);
          } else {
            expect(ref.textContent, `W4_UNKNOWN_KIND ${known} ${label}`).toBe("ithaca/hall #388");
            expect(links, `W4_UNKNOWN_KIND_NO_LINK ${known}`).toEqual([]);
          }
          expect(container.textContent).toContain("Not posted");
          expect(container.textContent, `W4_DRAFT_PROVENANCE ${known} ${label}`).toContain(
            "Brain's draft · not posted",
          );
          expect(container.textContent).toContain("Filed #401 for the key log.");
        });
      }
    }

    test("a target link that does not point at this repository and number renders nowhere, and the kind stays", () => {
      for (const html_url of [
        "https://github.com/ithaca/hall/issues/389",
        "https://github.com/circe/aiaia/issues/388",
        "https://github.com.evil.example/ithaca/hall/issues/388",
      ]) {
        const { container, unmount } = approval("comment", input, {
          github: { poster, target: { kind: "issue", html_url } },
        });
        expect(container.querySelector("a"), `W4_TARGET_LINK_VALIDATED ${html_url}`).toBeNull();
        expect(container.querySelector("[data-github-ref]")!.textContent).toBe(
          "Issue · ithaca/hall #388",
        );
        unmount();
      }
    });

    test("the model's input never supplies the facts: a poster or kind in it is ignored", () => {
      const { container } = approval("comment", {
        ...input,
        poster: "penelope",
        kind: "pull_request",
      } as Record<string, unknown>);
      expect(container.textContent).not.toContain("penelope");
      expect(container.textContent, "W4_INPUT_NOT_FACTS").not.toMatch(/Issue ·|PR ·/);
    });

    test("the whole draft shows, past the posted comments' 10,000-character bound", () => {
      const body = `${"The tally of the wine store. ".repeat(400)}The last line.`;
      // The clamp is layout (the kit's story proves it in a browser); what is rendered is the whole draft.
      const { container } = approval(
        "comment",
        { ...input, body },
        { github: { poster, target: targets.issue } },
      );
      expect(container.textContent, "W4_EXACT_BODY").toContain("The last line.");
      expect(container.textContent).not.toContain("Truncated");
    });
  });

  test("a posted comment names its target's kind from its validated URL, and claims neither without one", () => {
    const posted = (number: number, html_url: string) =>
      output(
        "comment",
        envelope("comment", {
          kind: "comment_created",
          repository: "ithaca/hall",
          number,
          comment_id: 7002,
          created_at: "2026-07-12T09:00:00Z",
          html_url,
        }),
      );
    expect(
      posted(412, "https://github.com/ithaca/hall/pull/412#issuecomment-7002").container
        .textContent,
    ).toContain("PR · ithaca/hall #412");
    expect(
      posted(388, "https://github.com/ithaca/hall/issues/388#issuecomment-7002").container
        .textContent,
    ).toContain("Issue · ithaca/hall #388");
    const unchecked = posted(
      412,
      "https://github.com/ithaca/hall/pull/499#issuecomment-7002",
    ).container;
    expect(unchecked.textContent).toContain("ithaca/hall #412");
    expect(unchecked.textContent).not.toMatch(/Issue ·|PR ·/);
  });

  test("a write's original row shows no preview: only its approval row does", () => {
    registerBuiltinRenderers();
    const name = visibleToolName(GITHUB_TOOL_NAMES.create, "pi");
    const Input = resolveToolRenderer(call(name, undefined), "pi")!.Input!;
    const { container } = render(
      <Input
        tool={call(name, undefined, {
          input: { repository: "ithaca/hall", title: "x" },
          status: "complete",
        })}
      />,
    );
    expect(container.textContent).toBe("");
  });
});

describe("no fetch until the reader acts", () => {
  test("rendering a PR requests no detail page", () => {
    output("read", envelope("read", pull()));
    expect(
      requested.filter((url) => url.includes("/github/") && !url.includes("/avatars/")),
    ).toEqual([]);
  });
});

describe("on-demand sections keep their own state", () => {
  test("a section loaded on one tab does not leak into the next tab's section", async () => {
    answer = (url) =>
      url.endsWith("/files")
        ? page("files", [
            {
              filename: "armoury/bow.md",
              previous_filename: null,
              status: "modified",
              additions: 12,
              deletions: 3,
              changes: 15,
            },
          ])
        : page("checks", [
            {
              source: "check_run",
              name: "axe-line",
              state: "passed",
              conclusion: "success",
              started_at: null,
              completed_at: null,
            },
          ]);
    const view = output("read", envelope("read", pull()));
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
    await act(async () => {});
    expect(view.container.textContent).toContain("armoury/bow.md");
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Checks/ })));
    await act(async () => {});
    const visible = [...view.container.querySelectorAll("[role='tabpanel'] > div")].find(
      (d) => !(d as HTMLElement).hidden,
    )!;
    expect(visible.textContent, "the Checks section shows checks").toContain("axe-line");
    expect(visible.textContent, "and none of the Files rows").not.toContain("armoury/bow.md");
  });
});

const page = (
  part: string,
  items: unknown[],
  next: string | null = null,
  total: number | null = null,
) =>
  Response.json({
    kind: "detail_page",
    repository: "ithaca/hall",
    number: part === "comments" ? 388 : 412,
    part,
    items,
    total_count: total,
    next_cursor: next,
    fetched_at: "2026-07-12T09:00:00Z",
  });

describe("on-demand detail", () => {
  test("earlier comments leave out the ones the result already shows, and their new authors get no avatar", async () => {
    const shown = issue().comments.items[0]!;
    answer = () =>
      page("comments", [
        { ...shown },
        {
          ...shown,
          id: 5001,
          author: author("antinous", "NONE"),
          body: "Nobody is draining anything.",
          body_length: 28,
          html_url: "https://github.com/ithaca/hall/issues/388#issuecomment-5001",
        },
      ]);
    const view = output("read", envelope("read", issue()));
    await act(async () =>
      fireEvent.click(view.getByRole("button", { name: /Load 16 earlier comments/ })),
    );
    await act(async () => {});
    expect(
      view.container.textContent?.split(shown.body!).length,
      "the shown comment appears once",
    ).toBe(2);
    expect(view.container.textContent).toContain("Nobody is draining anything.");
    const loaded = [...view.container.querySelectorAll("[data-github-comment]")].find((c) =>
      c.textContent?.includes("@antinous"),
    )!;
    expect(
      loaded.querySelector("img"),
      "an author only loaded detail names gets initials",
    ).toBeNull();
  });

  test("all commits leave out the ones the result already shows", async () => {
    const first = pull().commits.items[0]!;
    answer = () =>
      page("commits", [
        first,
        {
          ...first,
          sha: "5e02aa7a8f3e2d1c0b9a8f7e6d5c4b3a29180716",
          message: "Swap gut string for sinew",
          html_url:
            "https://github.com/ithaca/hall/commit/5e02aa7a8f3e2d1c0b9a8f7e6d5c4b3a29180716",
        },
      ]);
    const view = output("read", envelope("read", pull()));
    fireEvent.click(view.getByRole("tab", { name: /Commits/ }));
    await act(async () => fireEvent.click(view.getByRole("button", { name: /Show all commits/ })));
    await act(async () => {});
    expect(
      view.container.querySelectorAll("[data-github-commit]").length,
      "the result's commit, then the one new commit",
    ).toBe(2);
    expect(view.container.textContent).toContain("Swap gut string for sinew");
  });

  test("'Load more' counts the comments on screen, the result's included, not the page's duplicates", async () => {
    const shown = [6001, 6002, 6003].map((id, i) =>
      comment(id, "philoetius", `Watch report ${i + 1}.`, 3 - i),
    );
    answer = () =>
      page(
        "comments",
        [shown[0], shown[1], { ...comment(5001, "antinous", "Nobody is draining anything.", 5) }],
        "c2",
        17,
      );
    const view = output(
      "read",
      envelope("read", issue({ comments: { items: shown, total_count: 17, has_more: true } })),
    );
    await act(async () =>
      fireEvent.click(view.getByRole("button", { name: /Load 14 earlier comments/ })),
    );
    await act(async () => {});
    expect(
      view.container.querySelectorAll("[data-github-comment]").length,
      "three from the result, one new",
    ).toBe(4);
    expect(within(view.container).getByRole("button", { name: /Load more/ }).textContent).toContain(
      "4 of 17 shown",
    );
  });

  test("a commits page made only of commits already shown is followed to the next, so the press shows new ones", async () => {
    const first = pull().commits.items[0]!;
    const fresh = {
      ...first,
      sha: "5e02aa7a8f3e2d1c0b9a8f7e6d5c4b3a29180716",
      message: "Swap gut string for sinew",
      html_url: "https://github.com/ithaca/hall/commit/5e02aa7a8f3e2d1c0b9a8f7e6d5c4b3a29180716",
    };
    answer = (url) =>
      url.includes("cursor=c2") ? page("commits", [fresh]) : page("commits", [first], "c2");
    const view = output("read", envelope("read", pull()));
    fireEvent.click(view.getByRole("tab", { name: /Commits/ }));
    await act(async () => fireEvent.click(view.getByRole("button", { name: /Show all commits/ })));
    await act(async () => {});
    await act(async () => {});
    expect(
      requested.filter((u) => u.endsWith("/commits") || u.includes("/commits?")).length,
      "the duplicate page, then the next",
    ).toBe(2);
    expect(view.container.querySelectorAll("[data-github-commit]").length).toBe(2);
    expect(view.container.textContent).toContain("Swap gut string for sinew");
  });

  for (const [reason, message] of [
    [null, "The GitHub read failed."],
    ["malformed", "GitHub answered with something unreadable."],
    ["redirect", "GitHub redirected the read."],
  ] as const) {
    test(`an upstream_error/${reason} reads in the host's words with Try again, never S4's 'GitHub didn't answer'`, async () => {
      answer = () =>
        Response.json(
          { error: { code: "upstream_error", reason, message, reset_at: null } },
          { status: 502 },
        );
      const view = output("read", envelope("read", pull()));
      await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
      await act(async () => {});
      expect(view.container.textContent).toContain(message);
      expect(view.container.textContent).not.toContain("didn't answer");
      expect(within(view.container).getByRole("button", { name: /Try again/ })).toBeTruthy();
    });
  }

  test("GitHub not answering is S4 with Try again, and a host refusal keeps a Try again of its own", async () => {
    answer = () =>
      Response.json(
        {
          error: {
            code: "upstream_error",
            reason: "timeout",
            message: "GitHub did not answer in time.",
            reset_at: null,
          },
        },
        { status: 504 },
      );
    const view = output("read", envelope("read", pull()));
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
    await act(async () => {});
    expect(
      [...view.container.querySelectorAll("[data-github-detail]")].map((n) =>
        n.getAttribute("data-github-detail"),
      ),
    ).toContain("error");
    answer = () =>
      Response.json(
        {
          error: {
            code: "forbidden",
            reason: "not_owner",
            message: "Only this chat's owner can load its GitHub details.",
            reset_at: null,
          },
        },
        { status: 403 },
      );
    await act(async () =>
      fireEvent.click(within(view.container).getByRole("button", { name: /Try again/ })),
    );
    await act(async () => {});
    expect(view.container.textContent).toContain("Only this chat's owner");
    answer = () =>
      page("files", [
        {
          filename: "armoury/bow.md",
          previous_filename: null,
          status: "modified",
          additions: 12,
          deletions: 3,
          changes: 15,
        },
      ]);
    await act(async () =>
      fireEvent.click(within(view.container).getByRole("button", { name: /Try again/ })),
    );
    await act(async () => {});
    expect(view.container.textContent, "the refusal's Try again recovers the section").toContain(
      "armoury/bow.md",
    );
    expect(requested.filter((u) => u.endsWith("/files")).length).toBe(3);
  });

  test("a retry starts clean: an earlier failure's status does not survive it", async () => {
    answer = () =>
      Response.json(
        {
          error: {
            code: "upstream_error",
            reason: "http_502",
            message: "GitHub answered 502.",
            reset_at: null,
          },
        },
        { status: 502 },
      );
    const view = output("read", envelope("read", pull()));
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
    await act(async () => {});
    expect(view.container.textContent).toContain("GitHub answered 502");
    answer = () =>
      Response.json(
        {
          error: {
            code: "upstream_error",
            reason: "network",
            message: "GitHub did not answer.",
            reset_at: null,
          },
        },
        { status: 502 },
      );
    await act(async () =>
      fireEvent.click(within(view.container).getByRole("button", { name: /Try again/ })),
    );
    await act(async () => {});
    expect(view.container.textContent).toContain("didn't answer");
    expect(view.container.textContent).not.toContain("GitHub answered 502");
  });

  test("the host's own failures never read as GitHub's: an unreadable 504, and no session at all", async () => {
    answer = () => new Response("<html>gateway</html>", { status: 504 });
    const view = output("read", envelope("read", pull()));
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
    await act(async () => {});
    expect(view.container.textContent).toContain("The host could not load this (HTTP 504).");
    expect(view.container.textContent).not.toContain("GitHub answered");

    registerBuiltinRenderers();
    const name = visibleToolName(GITHUB_TOOL_NAMES.read, "pi");
    const Output = resolveToolRenderer(call(name, undefined), "pi")!.Output!;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => (requested.push(String(url)), answer(String(url))),
    });
    roots.push(root);
    const before = requested.length;
    const lone = mount(
      <BrainUiProvider root={root}>
        <Output tool={call(name, envelope("read", pull()))} />
      </BrainUiProvider>,
    );
    await act(async () =>
      fireEvent.click(within(lone.container).getByRole("tab", { name: /Files/ })),
    );
    await act(async () => {});
    expect(requested.length, "nothing is sent without a session").toBe(before);
    expect(lone.container.textContent).toContain("Open this chat again");
    expect(lone.container.textContent).not.toContain("didn't answer");
  });

  test("Files load on the tab's first open, and keep what they loaded when the reader comes back", async () => {
    answer = () =>
      page("files", [
        {
          filename: "armoury/bow.md",
          previous_filename: null,
          status: "modified",
          additions: 12,
          deletions: 3,
          changes: 15,
        },
      ]);
    const view = output("read", envelope("read", pull()));
    expect(
      requested.filter((u) => u.endsWith("/files")),
      "nothing before the tab opens",
    ).toEqual([]);
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
    await act(async () => {});
    expect(requested.filter((u) => u.endsWith("/files"))).toEqual([
      "/api/sessions/session-odysseus/github/ithaca/hall/412/files",
    ]);
    expect(view.container.textContent).toContain("armoury/bow.md");
    fireEvent.click(view.getByRole("tab", { name: /Conversation/ }));
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
    expect(
      requested.filter((u) => u.endsWith("/files")),
      "coming back does not fetch again",
    ).toHaveLength(1);
  });

  // GitHub's own refusals read as the kit's S4–S7 states.
  for (const [status, error, state, text] of [
    [
      503,
      { code: "unavailable", reason: "no_credential", message: "No credential." },
      "no-credential",
      "no GitHub access set up",
    ],
    [
      404,
      { code: "not_found", reason: "github", message: "Gone." },
      "gone",
      "no longer shows this pull request",
    ],
    [
      403,
      { code: "forbidden", reason: null, message: "Not visible." },
      "gone",
      "no longer shows this pull request",
    ],
    [
      502,
      { code: "upstream_error", reason: "http_502", message: "GitHub answered 502." },
      "error",
      "GitHub answered 502",
    ],
    [
      429,
      { code: "rate_limited", reason: "github", message: "Limited." },
      "rate-limited",
      "request limit is used up",
    ],
  ] as const) {
    test(`a ${status} ${error.code}/${error.reason} from GitHub reads as ${state}`, async () => {
      answer = () => Response.json({ error: { ...error, reset_at: null } }, { status });
      const view = output("read", envelope("read", pull()));
      await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
      await act(async () => {});
      expect(
        [...view.container.querySelectorAll("[data-github-detail]")].map((n) =>
          n.getAttribute("data-github-detail"),
        ),
      ).toContain(state);
      expect(view.container.textContent).toContain(text);
    });
  }

  // The host's own refusals, and a rejected credential, read in the host's words: never "GitHub no longer shows" or "GitHub didn't answer".
  for (const [status, body, text] of [
    [
      403,
      {
        error: {
          code: "forbidden",
          reason: "not_owner",
          message: "Only this chat's owner can load its GitHub details.",
          reset_at: null,
        },
      },
      "Only this chat's owner",
    ],
    [
      404,
      {
        error: {
          code: "not_found",
          reason: "not_in_session",
          message: "This pull request is not part of this chat.",
          reset_at: null,
        },
      },
      "not part of this chat",
    ],
    [
      404,
      {
        error: {
          code: "not_found",
          reason: "not_pull_request",
          message: "That is an issue, not a pull request.",
          reset_at: null,
        },
      },
      "not a pull request",
    ],
    [
      503,
      {
        error: {
          code: "unavailable",
          reason: "credential_rejected",
          message: "GitHub rejected the host's GitHub tools credential.",
          reset_at: null,
        },
      },
      "rejected the host's GitHub tools credential",
    ],
    // This root never signed in: a 401 ends no sign-in, so it is an error status like any other (#5467).
    [401, {}, "The host could not load this (HTTP 401)."],
  ] as const) {
    test(`a ${status} ${"error" in body ? `${body.error.code}/${body.error.reason}` : "with no body"} reads in the host's words`, async () => {
      answer = () => Response.json(body, { status });
      const view = output("read", envelope("read", pull()));
      await act(async () => fireEvent.click(view.getByRole("tab", { name: /Files/ })));
      await act(async () => {});
      expect(view.container.textContent).toContain(text);
      expect(view.container.textContent).not.toContain("no longer shows this pull request");
      expect(view.container.textContent).not.toContain("didn't answer");
    });
  }

  test("checks with no runs but commit statuses load the statuses, never 'no checks'", async () => {
    answer = (url) =>
      url.includes("cursor=statuses")
        ? page("checks", [
            {
              source: "status",
              name: "steward/tally",
              state: "passed",
              conclusion: null,
              started_at: null,
              completed_at: null,
            },
          ])
        : page("checks", [], "statuses:1");
    const view = output("read", envelope("read", pull()));
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Checks/ })));
    await act(async () => {});
    await act(async () => {});
    expect(view.container.textContent).toContain("steward/tally");
    expect(
      [...view.container.querySelectorAll("[data-github-detail]")].map((n) =>
        n.getAttribute("data-github-detail"),
      ),
    ).not.toContain("empty");
  });

  test("a later page refused in the host's words keeps the rows already loaded", async () => {
    const shown = issue().comments.items[0]!;
    answer = () =>
      page("comments", [{ ...comment(5001, "antinous", "Nobody is draining anything.", 5) }], "c2");
    const view = output("read", envelope("read", issue()));
    await act(async () =>
      fireEvent.click(view.getByRole("button", { name: /Load 16 earlier comments/ })),
    );
    await act(async () => {});
    expect(view.container.textContent).toContain("Nobody is draining anything.");
    answer = () =>
      Response.json(
        {
          error: {
            code: "forbidden",
            reason: "not_owner",
            message: "Only this chat's owner can load its GitHub details.",
            reset_at: null,
          },
        },
        { status: 403 },
      );
    await act(async () =>
      fireEvent.click(within(view.container).getByRole("button", { name: /Load more/ })),
    );
    await act(async () => {});
    expect(view.container.textContent).toContain("Only this chat's owner");
    expect(view.container.textContent, "the loaded row stays").toContain(
      "Nobody is draining anything.",
    );
    expect(view.container.textContent).toContain(shown.body!);
    expect(within(view.container).getByRole("button", { name: /Try again/ })).toBeTruthy();
  });

  test("a skipped check run reads as skipped, not as an absent report", async () => {
    answer = () =>
      page("checks", [
        {
          source: "check_run",
          name: "nightly-armoury",
          state: "skipped",
          conclusion: "skipped",
          started_at: null,
          completed_at: null,
        },
      ]);
    const view = output("read", envelope("read", pull()));
    await act(async () => fireEvent.click(view.getByRole("tab", { name: /Checks/ })));
    await act(async () => {});
    expect(view.container.textContent).toContain("nightly-armoury");
    expect(view.container.textContent).toContain("skipped");
    expect(view.container.textContent).not.toContain("None reported");
  });
});

describe("write outcomes say what the host knows", () => {
  test("a write cancelled before sending says so in the host's words, not 'outcome unknown'", () => {
    const { container } = output(
      "create",
      refusal(
        "create",
        "upstream_error",
        "cancelled",
        "The turn ended before the write was sent; nothing was sent.",
      ),
    );
    expect(container.querySelector("[data-github-write='unknown']")).toBeNull();
    expect(container.textContent).toContain("nothing was sent");
  });

  test("a write refused on a voice turn keeps the host's words, never 'You chose Don't post'", () => {
    const { container } = output(
      "comment",
      refusal(
        "comment",
        "approval_declined",
        "voice_posture",
        "Voice cannot approve a GitHub write. Nothing was sent; ask for it in a typed conversation.",
      ),
    );
    expect(container.querySelector("[data-github-write]")).toBeNull();
    expect(container.textContent).toContain("Voice cannot approve a GitHub write");
    const declined = output(
      "comment",
      refusal("comment", "approval_declined", "declined", "Declined."),
    );
    expect(
      declined.container.querySelector("[data-github-write='declined']"),
      "the reader's own choice still reads as declined",
    ).not.toBeNull();
  });

  test("after approval, the approval row no longer shows the draft as not posted", () => {
    registerBuiltinRenderers();
    const name = visibleToolName(GITHUB_TOOL_NAMES.create, "claude");
    const Input = resolveToolRenderer(call(name, undefined), "claude")!.Input!;
    for (const status of ["approved", "denied"] as const) {
      const { container } = render(
        <Input
          tool={call(name, undefined, {
            input: { repository: "ithaca/hall", title: "Key log" },
            status,
          })}
        />,
      );
      expect(container.textContent, status).toBe("");
    }
  });

  test("a restored approval the host already closed shows no draft, while an open one does", () => {
    registerBuiltinRenderers();
    const name = visibleToolName(GITHUB_TOOL_NAMES.comment, "claude");
    const Input = resolveToolRenderer(call(name, undefined), "claude")!.Input!;
    const input = { repository: "ithaca/hall", number: 388, body: "Filed #401 for the key log." };
    const open = render(
      <Input tool={call(name, undefined, { input, status: "pending_approval" })} />,
    );
    expect(
      open.container.textContent,
      "positive control: a waiting approval shows its draft",
    ).toContain("Filed #401");
    const closed = {
      ...call(name, undefined, { input, status: "pending_approval" }),
      restored: true,
      readOnly: { reason: "answered" },
    } as ToolCallView;
    expect(render(<Input tool={closed} />).container.textContent).toBe("");
  });

  test("a write GitHub answered with a status reads in the host's words, not 'GitHub didn't answer'", () => {
    const { container } = output(
      "create",
      refusal(
        "create",
        "upstream_error",
        "http_502",
        "GitHub answered 502; the write may not have been made.",
      ),
    );
    expect(container.querySelector("[data-github-write='unknown']")).toBeNull();
    expect(container.textContent).toContain(
      "GitHub answered 502; the write may not have been made.",
    );
    expect(container.textContent).not.toContain("didn't answer");
    const silent = output(
      "create",
      refusal(
        "create",
        "upstream_error",
        "timeout",
        "GitHub did not answer in time; the write may have been made.",
      ),
    );
    expect(
      silent.container.querySelector("[data-github-write='unknown']"),
      "no answer at all is still W3 unknown",
    ).not.toBeNull();
  });
});

describe("review states", () => {
  test("a reviewer asked again after deciding reads as review requested, not as the old decision", () => {
    const rows = reviewerRows(
      pull({ requested_reviewers: [user("eurycleia"), user("argos")] }) as GithubPullRequest,
      () => null,
    );
    expect(rows.map((r) => [r.person.login, r.state])).toEqual([
      ["eurycleia", "review-requested"],
      ["argos", "review-requested"],
    ]);
    const settled = reviewerRows(pull() as GithubPullRequest, () => null);
    expect(
      settled.map((r) => [r.person.login, r.state]),
      "without a re-request the decision stands",
    ).toEqual([
      ["eurycleia", "changes-requested"],
      ["argos", "review-requested"],
    ]);
  });

  test("an unsubmitted (pending) review reads as not reported, never as a review request", () => {
    const pr = pull({
      reviews: {
        items: [{ ...pull().reviews.items[0]!, state: "pending", body: null, body_length: 0 }],
        total_count: 1,
        has_more: false,
      },
    });
    const { container } = output("read", envelope("read", pr));
    const review = container.querySelector("[data-github-review]")!;
    expect(review.textContent).toContain("Not reported");
    expect(review.textContent).not.toContain("Requested");
  });
});

describe("the approval card", () => {
  test("a GitHub write names its repository and the design's actions, never the draft as one JSON line", () => {
    const toolCall = {
      id: "github-1",
      name: visibleToolName(GITHUB_TOOL_NAMES.create, "claude"),
      input: {
        repository: "ithaca/hall",
        title: "Cellar key log",
        body: "Two signatures per opening.",
      },
      status: "pending_approval" as const,
    };
    const { container, getByRole } = render(
      <ToolPermissionCard
        toolCall={toolCall as never}
        onApproval={() => true}
        backendId="claude"
      />,
    );
    expect(container.textContent).toContain("ithaca/hall");
    expect(container.textContent).not.toContain('{"repository"');
    expect(getByRole("button", { name: /Post issue/ })).toBeTruthy();
    expect(getByRole("button", { name: /Don't post/ })).toBeTruthy();
    expect(container.textContent).toContain("Not posted");
  });

  test("a comment names its issue", () => {
    const toolCall = {
      id: "github-2",
      name: visibleToolName(GITHUB_TOOL_NAMES.comment, "pi"),
      input: { repository: "ithaca/hall", number: 388, body: "Filed #401." },
      status: "pending_approval" as const,
    };
    const { container, getByRole } = render(
      <ToolPermissionCard toolCall={toolCall as never} onApproval={() => true} backendId="pi" />,
    );
    expect(container.textContent).toContain("ithaca/hall #388");
    expect(getByRole("button", { name: /Post comment/ })).toBeTruthy();
  });
});

describe("line comments per review (#4147)", () => {
  const base = pull().reviews.items[0]!;
  const review = (
    id: number,
    login: string,
    line_comments: number | null | undefined,
    days: number,
  ) => {
    const { line_comments: _absent, ...rest } = { ...base, line_comments: undefined };
    return {
      ...rest,
      id,
      author: author(login),
      state: "commented" as const,
      submitted_at: `2026-07-0${days}T09:00:00Z`,
      body: `Review by ${login}.`,
      body_length: 10 + login.length,
      html_url: `https://github.com/ithaca/hall/pull/412#pullrequestreview-${id}`,
      ...(line_comments === undefined ? {} : { line_comments }),
    };
  };
  const reviews = (items: ReturnType<typeof review>[], more = false) => ({
    reviews: { items, total_count: more ? null : items.length, has_more: more },
  });
  const lineComment = (id: number, reviewId: number | null, login = "eurycleia") => ({
    id,
    review_id: reviewId,
    in_reply_to_id: null,
    author: author(login),
    path: "armoury/bow.md",
    line: 3,
    created_at: "2026-07-05T09:00:00Z",
    updated_at: "2026-07-05T09:00:00Z",
    body: `Line note ${id} on review ${reviewId}.`,
    body_length: 30,
    body_truncated: false,
    html_url: `https://github.com/ithaca/hall/pull/412#discussion_r${id}`,
  });
  const reviewComments = () => requested.filter((u) => u.includes("/review-comments"));
  const article = (view: ReturnType<typeof output>, login: string) =>
    within(view.container).getByRole("article", { name: `Review by @${login}` });
  const press = async (target: HTMLElement) => {
    await act(async () => fireEvent.click(target));
    await act(async () => {});
    await act(async () => {});
  };

  test("each known positive count shows its own control; zero, unknown and a legacy review show none, and nothing loads unasked", () => {
    const view = output(
      "read",
      envelope(
        "read",
        pull(
          reviews([
            review(9101, "eurycleia", 2, 3),
            review(9102, "argos", 1, 4),
            review(9103, "mentor", 0, 5),
            review(9104, "medon", null, 6),
          ]),
        ),
      ),
    );
    expect(
      within(article(view, "eurycleia")).getByRole("button", { name: "Show 2 line comments" }),
    ).toBeTruthy();
    expect(
      within(article(view, "argos")).getByRole("button", { name: "Show 1 line comment" }),
    ).toBeTruthy();
    for (const login of ["mentor", "medon"])
      expect(
        within(article(view, login)).queryByRole("button", { name: /line comment/ }),
        `no control for ${login}`,
      ).toBeNull();
    const legacy = output("read", envelope("read", pull()));
    expect(
      within(article(legacy, "eurycleia")).queryByRole("button", { name: /Show \d+ line comment/ }),
      "a result recorded before the count shows no count control",
    ).toBeNull();
    expect(reviewComments(), "no detail request before the reader acts").toEqual([]);
  });

  test("the PR-wide section is retired when every review in a complete list has its count", () => {
    const view = output(
      "read",
      envelope(
        "read",
        pull(reviews([review(9101, "eurycleia", 2, 3), review(9103, "mentor", 0, 5)])),
      ),
    );
    expect(
      view.queryByRole("button", { name: /^Show line comments/ }),
      "LINE_COMMENTS_GLOBAL_FALLBACK_RETIRED",
    ).toBeNull();
  });

  test("a review's press loads only its own comments, under it, and another review's never appear", async () => {
    // The page names a next one: the review's two are all there are, so nothing more is read.
    answer = () =>
      page(
        "review-comments",
        [lineComment(801, 9101), lineComment(802, 9102, "argos"), lineComment(803, 9101)],
        "2",
      );
    const view = output(
      "read",
      envelope(
        "read",
        pull(reviews([review(9101, "eurycleia", 2, 3), review(9102, "argos", 1, 4)])),
      ),
    );
    await press(
      within(article(view, "eurycleia")).getByRole("button", { name: "Show 2 line comments" }),
    );
    expect(reviewComments(), "one request after the press").toHaveLength(1);
    const own = article(view, "eurycleia");
    expect(own.textContent).toContain("Line note 801 on review 9101.");
    expect(own.textContent).toContain("Line note 803 on review 9101.");
    expect(view.container.textContent, "LINE_COMMENTS_FILTERED_TO_REVIEW").not.toContain(
      "Line note 802",
    );
    expect(
      within(own).queryByRole("button", { name: /Load more/ }),
      "LINE_COMMENTS_STOP_AT_COUNT",
    ).toBeNull();
    expect(
      within(article(view, "argos")).getByRole("button", { name: "Show 1 line comment" }),
      "the other review is still idle",
    ).toBeTruthy();
  });

  test("a sparse page is followed within one press, never past its bound, and 'Load more' says what is shown", async () => {
    // Every page names a next one and holds only another review's comments.
    answer = (url) => {
      const at = Number(new URL(url, "http://x").searchParams.get("cursor") ?? "1");
      return page("review-comments", [lineComment(900 + at, 9102, "argos")], String(at + 1));
    };
    const view = output(
      "read",
      envelope(
        "read",
        pull(reviews([review(9101, "eurycleia", 2, 3), review(9102, "argos", 9, 4)])),
      ),
    );
    await press(
      within(article(view, "eurycleia")).getByRole("button", { name: "Show 2 line comments" }),
    );
    expect(reviewComments(), "LINE_COMMENTS_FOLLOW_BOUNDED").toHaveLength(4);
    const own = article(view, "eurycleia");
    expect(own.textContent).not.toContain("Line note 90");
    expect(
      within(own).getByRole("button", { name: /Load more/ }).textContent,
      "a truthful continuation, not 'none'",
    ).toContain("0 of 2 shown");
    await press(within(own).getByRole("button", { name: /Load more/ }));
    expect(reviewComments(), "the next press reads the next bounded run").toHaveLength(8);
    expect(reviewComments()[4], "it continues from where the last stopped").toContain("cursor=5");
  });

  test("a sparse run that finds the review's comments stops there", async () => {
    answer = (url) =>
      url.includes("cursor=2")
        ? page("review-comments", [lineComment(811, 9101)], "3")
        : page("review-comments", [lineComment(810, 9102, "argos")], "2");
    const view = output(
      "read",
      envelope(
        "read",
        pull(reviews([review(9101, "eurycleia", 3, 3), review(9102, "argos", 1, 4)])),
      ),
    );
    await press(
      within(article(view, "eurycleia")).getByRole("button", { name: "Show 3 line comments" }),
    );
    expect(reviewComments()).toHaveLength(2);
    const own = article(view, "eurycleia");
    expect(own.textContent).toContain("Line note 811 on review 9101.");
    expect(view.container.textContent).not.toContain("Line note 810");
    expect(within(own).getByRole("button", { name: /Load more/ }).textContent).toContain(
      "1 of 3 shown",
    );
  });

  test("a review whose comments are gone reads as empty, and one review's failure stays on that review", async () => {
    answer = () => page("review-comments", [lineComment(820, 9102, "argos")]);
    const view = output(
      "read",
      envelope(
        "read",
        pull(reviews([review(9101, "eurycleia", 2, 3), review(9102, "argos", 1, 4)])),
      ),
    );
    await press(
      within(article(view, "eurycleia")).getByRole("button", { name: "Show 2 line comments" }),
    );
    expect(article(view, "eurycleia").textContent, "LINE_COMMENTS_EMPTY_FOR_REVIEW").toContain(
      "GitHub returned no line comments for this review.",
    );
    answer = () =>
      Response.json(
        { error: { code: "rate_limited", reason: "github", message: "Limited.", reset_at: null } },
        { status: 429 },
      );
    await press(
      within(article(view, "argos")).getByRole("button", { name: "Show 1 line comment" }),
    );
    expect(article(view, "argos").textContent).toContain("request limit is used up");
    expect(
      article(view, "eurycleia").textContent,
      "the first review keeps its own state",
    ).toContain("GitHub returned no line comments for this review.");
    expect(article(view, "eurycleia").textContent).not.toContain("request limit");
    answer = () => page("review-comments", [lineComment(821, 9102, "argos")]);
    await press(within(article(view, "argos")).getByRole("button", { name: /Try again/ }));
    expect(article(view, "argos").textContent, "a retry loads that review's comments").toContain(
      "Line note 821 on review 9102.",
    );
  });

  test("line comments still load when the result carries none of the PR's reviews, or a review's count is unknown", async () => {
    answer = () =>
      page("review-comments", [lineComment(830, 9201, "argos"), lineComment(831, 9101)]);
    const none = output("read", envelope("read", pull(reviews([], true))));
    await press(none.getByRole("button", { name: "Show line comments" }));
    expect(none.container.textContent, "LINE_COMMENTS_WITHOUT_CARRIED_REVIEWS").toContain(
      "Line note 830 on review 9201.",
    );
    cleanup();
    requested.length = 0;
    const partly = output(
      "read",
      envelope(
        "read",
        pull(reviews([review(9101, "eurycleia", 1, 3), review(9102, "argos", null, 4)])),
      ),
    );
    await press(partly.getByRole("button", { name: "Show line comments of other reviews" }));
    expect(partly.container.textContent, "a review with an unknown count is reached").toContain(
      "Line note 830 on review 9201.",
    );
    expect(
      partly.container.textContent,
      "a counted review's comments stay on that review",
    ).not.toContain("Line note 831");
  });

  test("loading line comments leaves the chat store and the 'Brain read' line as they were", async () => {
    answer = () => page("review-comments", [lineComment(840, 9101)]);
    const view = output("read", envelope("read", pull(reviews([review(9101, "eurycleia", 1, 3)]))));
    const store = roots.at(-1)!.stores.chat;
    const before = JSON.stringify(store.getState());
    const brainRead = view.container.textContent?.match(/Brain read[^.]*\./)?.[0];
    await press(
      within(article(view, "eurycleia")).getByRole("button", { name: "Show 1 line comment" }),
    );
    expect(view.container.textContent).toContain("Line note 840 on review 9101.");
    expect(JSON.stringify(store.getState()), "LINE_COMMENTS_DISPLAY_ONLY").toBe(before);
    expect(view.container.textContent?.match(/Brain read[^.]*\./)?.[0]).toBe(brainRead);
  });
});

// ---------------------------------------------------------------------------
// What a failed detail page reports (#5457)
// ---------------------------------------------------------------------------

describe("a failed detail page reports its cause (#5457)", () => {
  // Each report's code and words, spelled out: a kind reported under another's code or words fails here.
  const loaded = (noun: string, words: string) => `GitHub ${noun} could not be loaded: ${words}`;
  const unreachable = (noun: string) => ({
    code: "GITHUB_DETAIL_UNREACHABLE",
    message: `The request for GitHub ${noun} got no answer.`,
  });
  const unreadable = (noun: string) => ({
    code: "GITHUB_DETAIL_UNREADABLE",
    message: `The answer to the request for GitHub ${noun} could not be read.`,
  });
  const refused = (noun: string) => ({
    code: "GITHUB_DETAIL_REFUSED",
    message: `The request for GitHub ${noun} was answered with an error.`,
  });
  const signedOut = (noun: string) => ({
    code: "GITHUB_DETAIL_SIGNED_OUT",
    message: `The request for GitHub ${noun} was answered as not signed in (HTTP 401).`,
  });
  const NOT_FOUND =
    "GitHub has no such issue or repository, or the host's credential cannot see it.";
  const FORBIDDEN = "The host's GitHub credential is not permitted to read this.";
  const NOT_OWNER = "Only this chat's owner can load its GitHub details.";

  type Shape = {
    label: string;
    reply: () => Response;
    state: string;
    report: { code: string; message: string };
  };
  /** The host's typed error, as the route sends one, reported under its own code with the host's words. */
  const typed = (
    status: number,
    code: string,
    reason: string | null,
    words: string,
    state: string,
    report: string,
  ): Shape => ({
    label: `a ${status} ${code}/${reason}`,
    reply: () =>
      Response.json({ error: { code, reason, message: words, reset_at: null } }, { status }),
    state,
    report: { code: report, message: loaded("files", words) },
  });
  /** Every failure shape of a Files page: the state it draws today, and what it reports. */
  const SHAPES = {
    gone: typed(404, "not_found", null, NOT_FOUND, "gone", "GITHUB_DETAIL_NOT_FOUND"),
    hidden: typed(403, "forbidden", null, FORBIDDEN, "gone", "GITHUB_DETAIL_FORBIDDEN"),
    goneOnGithub: typed(404, "not_found", "github", NOT_FOUND, "gone", "GITHUB_DETAIL_NOT_FOUND"),
    notInSession: typed(
      404,
      "not_found",
      "not_in_session",
      "This pull request is not part of this chat.",
      "refused",
      "GITHUB_DETAIL_NOT_FOUND",
    ),
    notOwner: typed(403, "forbidden", "not_owner", NOT_OWNER, "refused", "GITHUB_DETAIL_FORBIDDEN"),
    limited: typed(
      429,
      "rate_limited",
      "github",
      "GitHub's request limit is used up.",
      "rate-limited",
      "GITHUB_DETAIL_RATE_LIMITED",
    ),
    noCredential: typed(
      503,
      "unavailable",
      "no_credential",
      "This host has no GitHub credential for these tools.",
      "no-credential",
      "GITHUB_DETAIL_UNAVAILABLE",
    ),
    rejected: typed(
      503,
      "unavailable",
      "credential_rejected",
      "GitHub rejected the host's GitHub tools credential.",
      "refused",
      "GITHUB_DETAIL_UNAVAILABLE",
    ),
    status: typed(
      502,
      "upstream_error",
      "http_502",
      "GitHub answered 502.",
      "error",
      "GITHUB_DETAIL_UPSTREAM_ERROR",
    ),
    timeout: typed(
      504,
      "upstream_error",
      "timeout",
      "GitHub did not answer in time.",
      "error",
      "GITHUB_DETAIL_UPSTREAM_ERROR",
    ),
    invalid: typed(
      400,
      "invalid_input",
      "cursor",
      "That cursor is not one this route gave.",
      "refused",
      "GITHUB_DETAIL_INVALID_INPUT",
    ),
    silent: {
      label: "no answer at all",
      reply: () => {
        throw new TypeError("The ship is lost at sea.");
      },
      state: "refused",
      report: unreachable("files"),
    },
    unreadable: {
      label: "a 200 that is not JSON",
      reply: () => new Response("<html>", { status: 200 }),
      state: "refused",
      report: unreadable("files"),
    },
    another: {
      label: "a 200 with another part's page",
      reply: () => page("checks", []),
      state: "refused",
      report: unreadable("files"),
    },
    proxy: {
      label: "an unreadable 504 from a proxy",
      reply: () => new Response("<html>", { status: 504 }),
      state: "refused",
      report: refused("files"),
    },
    untyped: {
      label: "a 500 whose JSON is no typed error",
      reply: () => Response.json({ error: "The loom is tangled." }, { status: 500 }),
      state: "refused",
      report: refused("files"),
    },
    // No sign-in to end: an error status like any other (#5467).
    unsigned: {
      label: "a 401 with no typed error",
      reply: () => Response.json({}, { status: 401 }),
      state: "refused",
      report: refused("files"),
    },
  } satisfies Record<string, Shape>;

  const FILE = {
    filename: "armoury/bow.md",
    previous_filename: null,
    status: "modified",
    additions: 12,
    deletions: 3,
    changes: 15,
  };
  const RUN = {
    source: "check_run",
    name: "axe-line",
    state: "passed",
    conclusion: "success",
    started_at: null,
    completed_at: null,
  };

  /** Every report the root's connection store takes, in order: each `reportError` sets a new `lastError`, so a repeat is a change of its own. */
  function reportsOf(root: ReturnType<typeof createBrainUiRoot>) {
    const seen: { code: string; message: string }[] = [];
    root.stores.connection.subscribe((state, prev) => {
      if (state.lastError && state.lastError !== prev.lastError)
        seen.push({ code: state.lastError.code, message: state.lastError.message });
    });
    return seen;
  }

  /** Each read result in its own card, side by side in one root, each card in a box named by its key. */
  function cards(list: readonly (readonly [string, unknown])[]) {
    registerBuiltinRenderers();
    const name = visibleToolName(GITHUB_TOOL_NAMES.read, "pi");
    const Output = resolveToolRenderer(call(name, undefined), "pi")!.Output!;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => (requested.push(String(url)), answer(String(url))),
    });
    roots.push(root);
    root.stores.chat.setState({ activeSessionId: "session-odysseus" });
    const reports = reportsOf(root);
    const drawn = (keys: readonly string[], under: ReturnType<typeof createBrainUiRoot>) => (
      <BrainUiProvider root={under}>
        {list
          .filter(([key]) => keys.includes(key))
          .map(([key, result]) => (
            <div key={key} data-card={key}>
              <Output tool={call(name, result, { id: key })} />
            </div>
          ))}
      </BrainUiProvider>
    );
    const view = mount(
      drawn(
        list.map(([key]) => key),
        root,
      ),
    );
    /** Draw only these cards, under this root: a card left out unmounts, a card under another root moves there. */
    const show = (keys: readonly string[], under = root) =>
      act(async () => view.rerender(drawn(keys, under)));
    const box = (key: string) => view.container.querySelector<HTMLElement>(`[data-card='${key}']`)!;
    const tab = (key: string, label: RegExp) => within(box(key)).getByRole("tab", { name: label });
    const tryAgain = (key: string) => within(box(key)).getByRole("button", { name: /Try again/ });
    /** The detail states the card shows: a hidden tab's or section's are not drawn. */
    const stateOf = (key: string) =>
      [...box(key).querySelectorAll("[data-github-detail]")]
        .filter((n) => !n.closest("[hidden]"))
        .map((n) => n.getAttribute("data-github-detail"));
    return { root, view, show, box, tab, tryAgain, stateOf, reports };
  }

  const press = async (target: HTMLElement) => {
    await act(async () => fireEvent.click(target));
    await act(async () => {});
    await act(async () => {});
  };
  const files = () => requested.filter((u) => u.endsWith("/files"));

  for (const shape of Object.values(SHAPES)) {
    test(`${shape.label} draws ${shape.state} as before and reports ${shape.report.code} in its words`, async () => {
      answer = shape.reply;
      const deck = cards([["pr", envelope("read", pull())]]);
      await press(deck.tab("pr", /Files/));
      expect(deck.stateOf("pr"), "GITHUB_DETAIL_DRAWS_AS_BEFORE").toEqual([shape.state]);
      expect(deck.reports, "GITHUB_DETAIL_REPORTS_ITS_KIND").toEqual([shape.report]);
    });
  }

  test("a 401 on a root with no sign-in to end is no sign-out: the card asks no one to sign in", async () => {
    answer = SHAPES.unsigned.reply;
    const deck = cards([["pr", envelope("read", pull())]]);
    await press(deck.tab("pr", /Files/));
    expect(deck.root.authLock.state.getState().phase, "NO_SIGN_IN_ENDED").toBe("active");
    expect(deck.box("pr").textContent, "COLD_401_DETAIL_ASKS_NO_SIGN_IN").not.toContain(
      "Sign in again",
    );
    expect(deck.box("pr").textContent, "COLD_401_DETAIL_NAMES_NO_CAUSE").toContain(
      "The host could not load this (HTTP 401).",
    );
    expect(deck.reports, "COLD_401_DETAIL_REPORTS_AN_ERROR_STATUS").toEqual([refused("files")]);
  });

  test("a 401 that ends the sign-in is a sign-out: the card asks to sign in again, and reports it", async () => {
    // Only the files page answers 401: a 401 to anything the signed-in root reads first would end the sign-in before it is asked.
    answer = (url) =>
      url.endsWith("/files") ? SHAPES.unsigned.reply() : new Response("{}", { status: 404 });
    const deck = cards([["pr", envelope("read", pull())]]);
    deck.root.stores.connection.getState().setVpnStatus("connected", "odysseus-key");
    await press(deck.tab("pr", /Files/));
    expect(deck.root.authLock.state.getState().phase, "SIGN_IN_ENDED").toBe("locked");
    expect(deck.box("pr").textContent, "SIGNED_OUT_DETAIL_ASKS_FOR_SIGN_IN").toContain(
      "Sign in again to load more.",
    );
    expect(deck.reports, "SIGNED_OUT_DETAIL_REPORTS_NOT_SIGNED_IN").toEqual([signedOut("files")]);
  });

  test("a not_found and a forbidden, both drawn as gone, report different codes", async () => {
    // Two cards of one pull request ask for the same part: only the kinds keep the reports apart.
    const deck = cards([
      ["first", envelope("read", pull())],
      ["second", envelope("read", pull())],
    ]);
    answer = SHAPES.gone.reply;
    await press(deck.tab("first", /Files/));
    answer = SHAPES.hidden.reply;
    await press(deck.tab("second", /Files/));
    expect([deck.stateOf("first"), deck.stateOf("second")], "both draw as gone").toEqual([
      ["gone"],
      ["gone"],
    ]);
    expect(deck.reports, "GITHUB_DETAIL_GONE_KINDS_REPORT_APART").toEqual([
      SHAPES.gone.report,
      SHAPES.hidden.report,
    ]);
    expect(deck.reports[0]?.code, "GITHUB_DETAIL_NOT_FOUND_IS_NOT_FORBIDDEN").not.toBe(
      deck.reports[1]?.code,
    );
  });

  test("a repeated failure of one part and kind reports once, from any card that asks for that part", async () => {
    answer = SHAPES.proxy.reply;
    const deck = cards([
      ["first", envelope("read", pull())],
      ["second", envelope("read", pull())],
    ]);
    await press(deck.tab("first", /Files/));
    await press(deck.tryAgain("first"));
    // The same pull request in another card asks for the same part.
    await press(deck.tab("second", /Files/));
    expect(files().length, "each press asked").toBe(3);
    expect([deck.stateOf("first"), deck.stateOf("second")], "each draws its refusal").toEqual([
      ["refused"],
      ["refused"],
    ]);
    expect(deck.reports, "GITHUB_DETAIL_ONCE_PER_PART_AND_KIND").toEqual([SHAPES.proxy.report]);
  });

  test("the line comments of two reviews are one part: the same failure reports once, in that part's words", async () => {
    const base = pull().reviews.items[0]!;
    const review = (id: number, login: string, count: number, day: number) => ({
      ...base,
      id,
      author: author(login),
      state: "commented" as const,
      submitted_at: `2026-07-0${day}T09:00:00Z`,
      body: `Review by ${login}.`,
      body_length: 10 + login.length,
      html_url: `https://github.com/ithaca/hall/pull/412#pullrequestreview-${id}`,
      line_comments: count,
    });
    const pr = pull({
      reviews: {
        items: [review(9101, "eurycleia", 2, 3), review(9102, "argos", 1, 4)],
        total_count: 2,
        has_more: false,
      },
    });
    answer = () =>
      Response.json(
        { error: { code: "forbidden", reason: "not_owner", message: NOT_OWNER, reset_at: null } },
        { status: 403 },
      );
    const deck = cards([["pr", envelope("read", pr)]]);
    const article = (login: string) =>
      within(deck.box("pr")).getByRole("article", { name: `Review by @${login}` });
    await press(within(article("eurycleia")).getByRole("button", { name: "Show 2 line comments" }));
    await press(within(article("argos")).getByRole("button", { name: "Show 1 line comment" }));
    expect(
      requested.filter((u) => u.includes("/review-comments")).length,
      "each review asked",
    ).toBe(2);
    expect(deck.stateOf("pr"), "each review draws its refusal").toEqual(["refused", "refused"]);
    expect(deck.reports, "GITHUB_DETAIL_REVIEW_SECTIONS_ARE_ONE_PART").toEqual([
      { code: "GITHUB_DETAIL_FORBIDDEN", message: loaded("line comments", NOT_OWNER) },
    ]);
  });

  test("the same kind for another part, another object or another chat reports again", async () => {
    answer = SHAPES.proxy.reply;
    const deck = cards([
      ["pr", envelope("read", pull())],
      ["issue", envelope("read", issue())],
      ["other", envelope("read", issue({ number: 389 }))],
    ]);
    await press(deck.tab("pr", /Files/));
    await press(deck.tab("pr", /Checks/));
    await press(
      within(deck.box("issue")).getByRole("button", { name: /Load 16 earlier comments/ }),
    );
    await press(
      within(deck.box("other")).getByRole("button", { name: /Load 16 earlier comments/ }),
    );
    // Another chat: the host's refusals depend on the chat that asks.
    await act(async () => deck.root.stores.chat.setState({ activeSessionId: "session-penelope" }));
    await press(deck.tryAgain("issue"));
    expect(
      requested.filter((u) =>
        u.includes("/sessions/session-penelope/github/ithaca/hall/388/comments"),
      ).length,
      "the retry asked in the other chat",
    ).toBe(1);
    expect(deck.reports, "GITHUB_DETAIL_ANOTHER_PART_OBJECT_OR_CHAT_REPORTS").toEqual([
      refused("files"),
      refused("checks"),
      refused("comments"),
      refused("comments"),
      refused("comments"),
    ]);
  });

  test("a page of that part that loads lets it report again; a page of another part does not", async () => {
    const deck = cards([
      ["first", envelope("read", pull())],
      ["second", envelope("read", pull())],
    ]);
    answer = SHAPES.proxy.reply;
    await press(deck.tab("first", /Files/));
    answer = () => page("checks", [RUN]);
    await press(deck.tab("first", /Checks/));
    expect(deck.stateOf("first"), "the other part loaded").toEqual(["loaded"]);
    answer = SHAPES.proxy.reply;
    await press(deck.tab("second", /Files/));
    expect(deck.reports, "GITHUB_DETAIL_ANOTHER_PART_LOADING_CHANGES_NOTHING").toEqual([
      SHAPES.proxy.report,
    ]);
    answer = () => page("files", [FILE]);
    await press(deck.tab("first", /Files/));
    await press(deck.tryAgain("first"));
    expect(deck.stateOf("first"), "the retry loaded the files").toEqual(["loaded"]);
    answer = SHAPES.proxy.reply;
    await press(deck.tryAgain("second"));
    expect(deck.stateOf("second"), "the next load failed").toEqual(["refused"]);
    expect(deck.reports, "GITHUB_DETAIL_LOAD_LETS_IT_REPORT_AGAIN").toEqual([
      SHAPES.proxy.report,
      SHAPES.proxy.report,
    ]);
  });

  /** An answer the test hands over when it chooses: the card waits on it until then. */
  function held() {
    let settle: (response: Response) => void = () => {};
    const reply = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    return {
      reply: () => reply,
      settle: async (response: Response) => {
        await act(async () => settle(response));
        await act(async () => {});
        await act(async () => {});
      },
    };
  }

  test("an answer that arrives after its card is gone reports nothing and clears nothing", async () => {
    const deck = cards([
      ["first", envelope("read", pull())],
      ["second", envelope("read", pull())],
    ]);
    // A failure that arrives after its card unmounted: nothing draws it, so nothing reports it.
    const late = held();
    answer = late.reply;
    await press(deck.tab("first", /Files/));
    await deck.show(["second"]);
    await late.settle(SHAPES.proxy.reply());
    expect(deck.reports, "GITHUB_DETAIL_GONE_CARD_REPORTS_NOTHING").toEqual([]);
    // Nor did it use up the report: the same failure under a card still shown reports.
    answer = SHAPES.proxy.reply;
    await press(deck.tab("second", /Files/));
    expect(deck.reports, "the shown card's failure reports").toEqual([SHAPES.proxy.report]);
    // A page that arrives after its card unmounted lets nothing report again.
    await deck.show(["first", "second"]);
    const served = held();
    answer = served.reply;
    await press(deck.tab("first", /Files/));
    await deck.show(["second"]);
    await served.settle(page("files", [FILE]));
    answer = SHAPES.proxy.reply;
    await press(deck.tryAgain("second"));
    expect(deck.stateOf("second"), "the shown card failed again").toEqual(["refused"]);
    expect(deck.reports, "GITHUB_DETAIL_GONE_CARD_CLEARS_NOTHING").toEqual([SHAPES.proxy.report]);
  });

  test("an answer that arrives after its card moved to another root reports to neither; the card's next failure reports to its new root", async () => {
    const deck = cards([["pr", envelope("read", pull())]]);
    const other = createBrainUiRoot({
      storage: null,
      request: async (url) => (requested.push(String(url)), answer(String(url))),
    });
    roots.push(other);
    other.stores.chat.setState({ activeSessionId: "session-odysseus" });
    const otherReports = reportsOf(other);
    const late = held();
    answer = late.reply;
    await press(deck.tab("pr", /Files/));
    await deck.show(["pr"], other);
    await late.settle(SHAPES.proxy.reply());
    expect([deck.reports, otherReports], "GITHUB_DETAIL_MOVED_CARD_REPORTS_NOTHING").toEqual([
      [],
      [],
    ]);
    // The card now asks through its new root, and that root hears its next failure.
    answer = SHAPES.proxy.reply;
    await press(deck.tryAgain("pr"));
    expect(files().length, "the retry asked").toBe(2);
    expect(
      [deck.reports, otherReports],
      "GITHUB_DETAIL_MOVED_CARD_REPORTS_TO_ITS_NEW_ROOT",
    ).toEqual([[], [SHAPES.proxy.report]]);
  });

  test("one repository spelled in two cases is one object: its failure reports once, and its page lets it report again", async () => {
    const deck = cards([
      ["lower", envelope("read", pull())],
      ["upper", envelope("read", pull({ repository: "Ithaca/Hall" }))],
    ]);
    answer = SHAPES.proxy.reply;
    await press(deck.tab("lower", /Files/));
    await press(deck.tab("upper", /Files/));
    expect(files().length, "each card asked").toBe(2);
    expect(deck.reports, "GITHUB_DETAIL_REPOSITORY_CASE_IS_ONE_OBJECT").toEqual([
      SHAPES.proxy.report,
    ]);
    answer = () => page("files", [FILE]);
    await press(deck.tryAgain("upper"));
    expect(deck.stateOf("upper"), "the other spelling loaded").toEqual(["loaded"]);
    answer = SHAPES.proxy.reply;
    await press(deck.tryAgain("lower"));
    expect(deck.reports, "GITHUB_DETAIL_REPOSITORY_CASE_SHARES_THE_RESET").toEqual([
      SHAPES.proxy.report,
      SHAPES.proxy.report,
    ]);
  });

  test("a report that throws leaves the drawn state as it is and does not escape the press", async () => {
    const deck = cards([
      ["first", envelope("read", pull())],
      ["second", envelope("read", pull())],
    ]);
    const tried: string[] = [];
    deck.root.stores.connection.setState({
      reportError: (code) => {
        tried.push(code);
        throw new Error("The herald has lost his voice.");
      },
    });
    // A press returns nothing to await: a throw that escaped it would fail this test through the runner's
    // unhandled-rejection check. `reportDetailAnswer`'s own test below proves the guard by name.
    answer = SHAPES.hidden.reply;
    await press(deck.tab("first", /Files/));
    answer = SHAPES.proxy.reply;
    await press(deck.tab("second", /Files/));
    expect(tried, "GITHUB_DETAIL_REPORT_WAS_TRIED").toEqual([
      SHAPES.hidden.report.code,
      SHAPES.proxy.report.code,
    ]);
    expect(
      [deck.stateOf("first"), deck.stateOf("second")],
      "GITHUB_DETAIL_THROWING_REPORT_KEEPS_STATE",
    ).toEqual([["gone"], ["refused"]]);
    answer = () => page("files", [FILE]);
    await press(deck.tryAgain("second"));
    expect(deck.stateOf("second"), "GITHUB_DETAIL_CARD_STILL_LOADS").toEqual(["loaded"]);
  });

  test("reportDetailAnswer catches a report that throws where it is made, and counts it as made", () => {
    const root = createBrainUiRoot({
      storage: null,
      request: async () => new Response("{}", { status: 404 }),
    });
    roots.push(root);
    const tried: string[] = [];
    root.stores.connection.setState({
      reportError: (code) => {
        tried.push(code);
        throw new Error("The herald has lost his voice.");
      },
    });
    const hidden: GithubDetailResult = {
      ok: false,
      error: { code: "forbidden", reason: null, message: FORBIDDEN, reset_at: null },
    };
    const report = () => {
      try {
        reportDetailAnswer(root, "ithaca/hall#412 files", "files", hidden);
        return null;
      } catch (error) {
        return error;
      }
    };
    expect([report(), report()], "GITHUB_DETAIL_REPORT_NEVER_ESCAPES").toEqual([null, null]);
    expect(tried, "GITHUB_DETAIL_THROWN_REPORT_COUNTS_AS_MADE").toEqual([
      "GITHUB_DETAIL_FORBIDDEN",
    ]);
  });
});
