// `scripts/github/sync-project.ts` end to end: `main()` with `runtime.gh` replaced by
// a fake GitHub that holds a board and a tracker in memory. Each test drives
// the real orchestration (arguments, scope check, enumeration, the sweep, the
// per-event path) and reads back the calls it made and the writes it did.

import { afterEach, describe, expect, test } from "bun:test";

import {
  CANCELLED_SWEEPS_JQ,
  CATCH_UP_LIMIT,
  OPEN_ISSUE_LIMIT,
  REPOS,
  UPDATED_JQ,
  isOwnNotice,
  main,
  runtime,
} from "../github/sync-project.ts";

interface FakeIssue {
  repo: string;
  number: number;
  title?: string;
  body?: string;
  labels?: string[];
  state?: "open" | "closed";
  pr?: boolean;
  /** For a pull request: whether a closed one merged. */
  merged?: boolean;
  parent?: { repo: string; number: number };
  /** When the issue last changed; defaults to after every run. */
  updatedAt?: string;
}
interface FakePr {
  repo: string;
  number: number;
  body: string;
  updatedAt?: string;
}
/** A project-sync workflow run, as the Actions API lists it. */
interface FakeRun {
  id: number;
  event: string;
  createdAt: string;
  conclusion?: "success" | "failure" | "cancelled";
}
interface FakeItem {
  id: string;
  url: string;
  Status?: string;
  Priority?: string;
  Track?: string;
}

const url = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`;
const option = (name: string) => ({ id: `opt-${name}`, name });
const FIELDS = [
  {
    id: "f-status",
    name: "Status",
    options: ["Backlog", "Ready", "In progress", "In review", "Done"].map(option),
  },
  { id: "f-priority", name: "Priority", options: ["P0", "P1", "P2", "P3"].map(option) },
  {
    id: "f-track",
    name: "Track",
    options: [
      "Distribution",
      "Hardening",
      "Reliability",
      "Design system",
      "Answer quality",
      "Modules",
      "Async collaboration",
      "Voice",
      "Contract and 1.0",
    ].map(option),
  },
  { id: "f-size", name: "Size", options: ["XS", "S", "M", "L"].map(option) },
  { id: "f-start", name: "Start" },
  { id: "f-target", name: "Target" },
];

/**
 * The `--jq` expressions production passes, verbatim. The fake answers these
 * and refuses any other, so a changed expression fails here instead of being
 * answered as if it were right.
 */
const STATE_JQ =
  'if .pull_request and .state == "closed" and .pull_request.merged_at == null then "unmerged" else .state end';
const COMMENTS_JQ = ".[].body | @json";
const DEPENDANTS_JQ = ".[] | select(.pull_request | not) | {number, body} | @json";
const PR_BODY_JQ = '.body // ""';
const LAST_SUCCESS_JQ = '.workflow_runs[0].created_at // ""';
const RECENTLY = "2026-07-12T09:00:00Z";
const RUNS = `repos/schlessera/brain-kit/actions/workflows/project-sync.yml/runs`;

/** A board and a tracker behind the exact `gh` calls the script makes. */
class FakeGitHub {
  scopes = "project, read:org, repo";
  calls: string[][] = [];
  writes: string[] = [];
  comments = new Map<string, string[]>();
  /** Earlier runs of the workflow; by default one success before every change. */
  runs: FakeRun[] = [
    { id: 1, event: "issues", createdAt: "2026-07-12T08:00:00Z", conclusion: "success" },
  ];
  constructor(
    public issues: FakeIssue[],
    public items: FakeItem[] = [],
    public prs: FakePr[] = [],
  ) {}

  private issue(repo: string, n: number) {
    return this.issues.find((i) => i.repo === repo && i.number === n);
  }
  private item(u: string) {
    return this.items.find((i) => i.url === u);
  }
  private open(repo: string) {
    return this.issues.filter((i) => i.repo === repo && (i.state ?? "open") === "open" && !i.pr);
  }
  private json(i: FakeIssue) {
    return {
      number: i.number,
      title: i.title ?? `#${i.number}`,
      url: url(i.repo, i.number),
      labels: (i.labels ?? []).map((name) => ({ name })),
      body: i.body ?? "",
    };
  }

  gh = async (args: string[]): Promise<string> => {
    this.calls.push(args);
    const [a, b] = args;
    const at = (flag: string) => args[args.indexOf(flag) + 1]!;
    // Flags the parsers depend on: a call without them would get a different
    // shape from the real gh, so the fake refuses it rather than guess.
    const need = (flag: string, value: string) => {
      if (at(flag) !== value)
        throw new Error(`fake gh: expected ${flag} ${value} in: gh ${args.join(" ")}`);
    };
    if (a === "api" && b === "--include")
      return `HTTP/2.0 200 OK\r\nX-Oauth-Scopes: ${this.scopes}\r\n\r\n{}`;
    if (a === "project" && ["list", "field-list", "item-list", "item-add"].includes(b!))
      need("--format", "json");
    if (a === "project" && b === "list")
      return JSON.stringify({
        projects: [{ number: 1, id: "P1", title: "brain-kit roadmap", url: "u" }],
      });
    if (a === "project" && b === "link") return "";
    if (a === "project" && b === "field-list") return JSON.stringify({ fields: FIELDS });
    if (a === "project" && b === "item-list") {
      return JSON.stringify({
        items: this.items.slice(0, Number(at("--limit"))).map((i) => ({
          id: i.id,
          status: i.Status,
          priority: i.Priority,
          track: i.Track,
          content: { url: i.url },
        })),
        totalCount: this.items.length,
      });
    }
    if (a === "project" && b === "item-add") {
      const u = at("--url");
      const item = { id: `item-${this.items.length + 1}`, url: u };
      this.items.push(item);
      this.writes.push(`add ${u}`);
      return JSON.stringify({ id: item.id });
    }
    if (a === "project" && b === "item-edit") {
      need("--project-id", "P1");
      const item = this.items.find((i) => i.id === at("--id"))!;
      const field = FIELDS.find((f) => f.id === at("--field-id"))!;
      const value = field.options!.find((o) => o.id === at("--single-select-option-id"))!.name;
      (item as unknown as Record<string, string>)[field.name] = value;
      this.writes.push(`set ${item.url} ${field.name}=${value}`);
      return "";
    }
    if (a === "issue" && b === "list") {
      need("--state", "open");
      need("--json", "number,title,url,labels,body");
      // The real gh stops at --limit, newest first, without saying so.
      return JSON.stringify(
        this.open(at("--repo"))
          .slice(0, Number(at("--limit")))
          .map((i) => this.json(i)),
      );
    }
    if (a === "pr" && b === "list") {
      need("--state", "open");
      need("--json", "number,body");
      return JSON.stringify(
        this.prs
          .filter((p) => p.repo === at("--repo"))
          .map((p) => ({ number: p.number, body: p.body })),
      );
    }
    if (a === "issue" && b === "edit") {
      const i = this.issue(at("--repo"), Number(args[2]))!;
      i.labels = (i.labels ?? []).filter((l) => l !== at("--remove-label"));
      this.writes.push(`unlabel ${at("--repo")}#${args[2]}`);
      return "";
    }
    if (a === "issue" && b === "comment") {
      const key = `${at("--repo")}#${args[2]}`;
      this.comments.set(key, [...(this.comments.get(key) ?? []), at("--body")]);
      this.writes.push(`comment ${key}`);
      return "";
    }
    if (a === "api" && b === "graphql" && args.includes("project=P1")) {
      const query = args.find((x) => x.startsWith("query="))!.slice(6);
      const first = /items\(first: (\d+), after: \$after\)/.exec(query);
      if (!first) throw new Error("fake gh: missing cursor-based items query");
      const size = Number(first[1]);
      if (size < 1 || size > 100) throw new Error("fake gh: invalid page size");
      const after = args.find((x) => x.startsWith("after="))?.slice(6);
      if (after && !/^cursor:\d+$/.test(after)) throw new Error("fake gh: invalid cursor");
      const start = after ? Number(after.slice(7)) : 0;
      const page = this.items.slice(start, start + size);
      const value = (alias: string, name: string, field?: string) =>
        query.includes(`${alias}: fieldValueByName(name: "${name}")`)
          ? { [alias]: field ? { name: field } : null }
          : {};
      return JSON.stringify({
        data: {
          node: {
            items: {
              nodes: page.map((i) => ({
                ...(/nodes\s*\{\s*id\b/.test(query) ? { id: i.id } : {}),
                ...(query.includes("... on Issue { url }") ? { content: { url: i.url } } : {}),
                ...value("status", "Status", i.Status),
                ...value("priority", "Priority", i.Priority),
                ...value("track", "Track", i.Track),
              })),
              pageInfo: {
                hasNextPage: start + size < this.items.length,
                endCursor: page.length ? `cursor:${start + page.length}` : null,
              },
            },
          },
        },
      });
    }
    if (a === "api" && b === "graphql") {
      const node = args.find((x) => x.startsWith("node="))!.slice(5);
      const [repo, n] = node.slice(2).split("#") as [string, string];
      const item = this.item(url(repo, Number(n)));
      const value = (name?: string) => (name ? { name } : null);
      return JSON.stringify({
        data: {
          user: {
            projectsV2: {
              nodes: [
                {
                  id: "P1",
                  number: 1,
                  title: "brain-kit roadmap",
                  url: "u",
                  fields: { nodes: FIELDS },
                },
              ],
            },
          },
          node: {
            projectItems: {
              nodes: item
                ? [
                    {
                      id: item.id,
                      project: { id: "P1" },
                      status: value(item.Status),
                      priority: value(item.Priority),
                      track: value(item.Track),
                    },
                  ]
                : [],
            },
          },
        },
      });
    }
    if (a === "api" && b === "--paginate") {
      const path = args[2]!;
      const cancelled = /^(.+)\?status=cancelled&created=%3E%3D([^&]+)&per_page=100$/.exec(path);
      if (cancelled?.[1] === RUNS) {
        need("--jq", CANCELLED_SWEEPS_JQ);
        return this.runs
          .filter((r) => r.conclusion === "cancelled" && r.createdAt >= cancelled[2]!)
          .filter((r) => r.event === "schedule" || r.event === "workflow_dispatch")
          .map((r) => String(r.id))
          .join("\n");
      }
      const since = /^repos\/(.+)\/issues\?state=all&since=([^&]+)&per_page=100$/.exec(path);
      if (since) {
        need("--jq", UPDATED_JQ);
        const [, repo, from] = since as unknown as [string, string, string];
        const changed = (at?: string) => (at ?? RECENTLY) >= from;
        return [
          ...this.issues
            .filter((i) => i.repo === repo && changed(i.updatedAt))
            .map((i) => ({ number: i.number, pr: i.pr === true, body: i.body ?? "" })),
          ...this.prs
            .filter((p) => p.repo === repo && changed(p.updatedAt))
            .map((p) => ({ number: p.number, pr: true, body: p.body })),
        ]
          .map((x) => JSON.stringify(x))
          .join("\n");
      }
      const sub = /^repos\/(.+)\/issues\/(\d+)\/sub_issues$/.exec(path);
      if (sub) {
        need("--jq", ".[].html_url");
        return this.issues
          .filter((i) => i.parent?.repo === sub[1] && i.parent.number === Number(sub[2]))
          .map((i) => url(i.repo, i.number))
          .join("\n");
      }
      const blocked = /^repos\/(.+)\/issues\?state=open&labels=blocked/.exec(path);
      if (blocked) {
        need("--jq", DEPENDANTS_JQ);
        return this.open(blocked[1]!)
          .filter((i) => i.labels?.includes("blocked"))
          .map((i) => JSON.stringify({ number: i.number, body: i.body ?? "" }))
          .join("\n");
      }
      const comments = /^repos\/(.+)\/issues\/(\d+)\/comments$/.exec(path);
      if (comments) need("--jq", COMMENTS_JQ);
      if (comments)
        return (this.comments.get(`${comments[1]}#${comments[2]}`) ?? [])
          .map((c) => JSON.stringify(c))
          .join("\n");
    }
    if (a === "api" && b === `${RUNS}?status=success&per_page=1`) {
      need("--jq", LAST_SUCCESS_JQ);
      const done = this.runs.filter((r) => r.conclusion === "success");
      return `${done.sort((x, y) => y.id - x.id)[0]?.createdAt ?? ""}\n`;
    }
    if (a === "api" && b) {
      const sub = /^repos\/(.+)\/issues\/(\d+)\/sub_issues$/.exec(b);
      if (sub)
        return this.issues
          .filter((i) => i.parent?.repo === sub[1] && i.parent.number === Number(sub[2]))
          .map((i) => String(i.number))
          .join("\n");
      const pull = /^repos\/(.+)\/pulls\/(\d+)$/.exec(b);
      if (pull) need("--jq", PR_BODY_JQ);
      if (pull)
        return this.prs.find((p) => p.repo === pull[1] && p.number === Number(pull[2]))?.body ?? "";
      const one = /^repos\/(.+)\/issues\/(\d+)$/.exec(b);
      if (one) {
        const i = this.issue(one[1]!, Number(one[2]));
        if (!i) throw new Error(`gh: no issue ${b}`);
        if (args.includes("--jq")) {
          need("--jq", STATE_JQ);
          const state = i.state ?? "open";
          return `${i.pr && state === "closed" && !i.merged ? "unmerged" : state}\n`;
        }
        return JSON.stringify({
          ...this.json(i),
          html_url: url(i.repo, i.number),
          state: i.state ?? "open",
          node_id: `N_${i.repo}#${i.number}`,
          ...(i.pr ? { pull_request: {} } : {}),
        });
      }
    }
    throw new Error(`fake gh does not know: gh ${args.join(" ")}`);
  };
}

const KIT = "schlessera/brain-kit";
const saved = { ...runtime };
afterEach(() => Object.assign(runtime, saved));

/** Runs `main()` against a fake, capturing stdout and stderr apart. */
async function run(fake: FakeGitHub, argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  Object.assign(runtime, {
    gh: fake.gh,
    log: (l: string) => out.push(l),
    error: (l: string) => err.push(l),
  });
  const code = await main(["bun", "sync-project.ts", ...argv]);
  return { code, out, err };
}

describe("the full sweep", () => {
  test("a hosting-template child inherits Distribution without assigning its number in brain-kit", async () => {
    const hosting = "schlessera/brain-hosting-template";
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 70, labels: ["epic"] },
        { repo: hosting, number: 6, parent: { repo: KIT, number: 70 } },
        { repo: KIT, number: 6 },
      ],
      [
        { id: "epic", url: url(KIT, 70), Status: "Backlog" },
        { id: "child", url: url(hosting, 6), Status: "Backlog" },
        { id: "unrelated", url: url(KIT, 6), Status: "Backlog" },
      ],
    );
    expect(fake.issues.filter((i) => i.parent).length).toBe(1);
    const { code } = await run(fake, ["--apply"]);
    expect(code).toBe(0);
    expect(fake.items.find((i) => i.id === "child")!.Track).toBe("Distribution");
    expect(fake.items.find((i) => i.id === "unrelated")!.Track).toBeUndefined();
    expect(fake.writes).toContain(`set ${url(hosting, 6)} Track=Distribution`);
    expect(fake.calls).toContainEqual([
      "api",
      "--paginate",
      `repos/${KIT}/issues/70/sub_issues`,
      "--jq",
      ".[].html_url",
    ]);
  });

  test("the dictation-provider epic and its children land on the Voice track", async () => {
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 3705, labels: ["epic"] },
        { repo: KIT, number: 3707, parent: { repo: KIT, number: 3705 } },
      ],
      [
        { id: "epic", url: url(KIT, 3705), Status: "Backlog" },
        { id: "child", url: url(KIT, 3707), Status: "Backlog" },
      ],
    );
    const { code } = await run(fake, ["--apply"]);
    expect(code).toBe(0);
    expect(fake.items.find((i) => i.id === "epic")!.Track).toBe("Voice");
    expect(fake.items.find((i) => i.id === "child")!.Track).toBe("Voice");
  });

  test("reaches an open issue older than the newest 200, and gives it its track", async () => {
    // The newest issues come first; the old epic is the 251st open issue.
    const newer = Array.from({ length: 250 }, (_, k) => ({ repo: KIT, number: 10_000 + k }));
    const fake = new FakeGitHub(
      [...newer, { repo: KIT, number: 912, labels: ["epic"] }],
      [{ id: "old-epic", url: url(KIT, 912), Status: "Backlog" }],
    );
    const { code } = await run(fake, ["--apply"]);
    expect(code).toBe(0);
    expect(fake.items.find((i) => i.id === "old-epic")!.Track).toBe("Async collaboration");
  });

  test("refuses an open-issue list that reaches the cap, before any write", async () => {
    const capped = Array.from({ length: OPEN_ISSUE_LIMIT }, (_, k) => ({
      repo: KIT,
      number: 10_000 + k,
    }));
    const fake = new FakeGitHub(
      [...capped, { repo: KIT, number: 912, labels: ["epic"] }],
      [{ id: "old-epic", url: url(KIT, 912), Status: "Backlog" }],
    );
    await expect(run(fake, ["--apply"])).rejects.toThrow("may be truncated");
    expect(fake.writes).toEqual([]);
  });

  test("never writes over a Status a person set, and still writes a derived one", async () => {
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 1, labels: ["agent-ready"] },
        { repo: KIT, number: 2, labels: ["agent-ready"] },
        { repo: KIT, number: 3, labels: ["agent-ready"] },
      ],
      [
        { id: "i1", url: url(KIT, 1), Status: "In progress" },
        { id: "i2", url: url(KIT, 2), Status: "Done" },
        { id: "i3", url: url(KIT, 3), Status: "Backlog" },
      ],
    );
    const { code } = await run(fake, ["--apply"]);
    expect(code).toBe(0);
    // #3 proves the run writes Status at all; #1 and #2 keep theirs.
    expect(fake.writes.filter((w) => w.includes(" Status="))).toEqual([
      `set ${url(KIT, 3)} Status=Ready`,
    ]);
  });

  test("lists issues and open PRs in exactly the three board repositories", async () => {
    const fake = new FakeGitHub([]);
    await run(fake, []);
    const listed = (verb: string) =>
      fake.calls
        .filter((c) => c[0] === verb && c[1] === "list")
        .map((c) => c[c.indexOf("--repo") + 1])
        .sort();
    expect(listed("issue")).toEqual([...REPOS].sort());
    expect(listed("pr")).toEqual([...REPOS].sort());
    expect(listed("issue")).toHaveLength(3);
  });

  test("stops before any write, or any other call, when the token lacks read:org", async () => {
    const fake = new FakeGitHub(
      [{ repo: KIT, number: 1, labels: ["agent-ready"] }],
      [{ id: "i1", url: url(KIT, 1), Status: "Backlog" }],
    );
    fake.scopes = "project, repo";
    const { code, out, err } = await run(fake, ["--apply"]);
    expect(code).toBe(1);
    // The diagnostic is an error: it goes to stderr, not stdout.
    expect(err.join("\n")).toContain("`read:org`");
    expect(out).toEqual([]);
    expect(fake.calls).toEqual([["api", "--include", "user"]]);
    expect(fake.writes).toEqual([]);
  });
});

/** Closed public issue items populate earlier pages without expanding the open sweep. */
function largeBoard() {
  return new FakeGitHub(
    [
      { repo: KIT, number: 731, labels: ["agent-ready", "priority: p2"] },
      { repo: KIT, number: 732, labels: ["agent-ready", "priority: p2"] },
      { repo: KIT, number: 733, labels: ["agent-ready", "priority: p2"] },
      {
        repo: REPOS[2],
        number: 731,
        labels: ["agent-ready", "priority: p2"],
        parent: { repo: KIT, number: 70 },
      },
      { repo: KIT, number: 58, labels: ["agent-ready", "priority: p2"] },
    ],
    [
      ...Array.from({ length: 600 }, (_, i) => ({
        id: `closed-${i}`,
        url: url(KIT, 10000 + i),
        Status: "Done",
        Priority: "P3",
        Track: "Reliability",
      })),
      { id: "late-ready", url: url(KIT, 731), Status: "Ready", Priority: "P2", Track: "Modules" },
      {
        id: "late-progress",
        url: url(KIT, 732),
        Status: "In progress",
        Priority: "P2",
        Track: "Modules",
      },
      { id: "late-done", url: url(KIT, 733), Status: "Done", Priority: "P2", Track: "Modules" },
      {
        id: "late-hosting",
        url: url(REPOS[2], 731),
        Status: "Ready",
        Priority: "P2",
        Track: "Distribution",
      },
      {
        id: "late-derived",
        url: url(KIT, 58),
        Status: "Backlog",
        Priority: "P2",
        Track: "Reliability",
      },
    ],
  );
}

const boardReads = (fake: FakeGitHub) =>
  fake.calls.filter(
    (args) => args[0] === "api" && args[1] === "graphql" && args.includes("project=P1"),
  );

describe("complete board reads", () => {
  test("recognizes populated later items and edits the existing later item ID only when needed", async () => {
    const fake = largeBoard();
    expect(fake.items.length).toBeGreaterThan(500);
    expect(fake.items[600]).toEqual({
      id: "late-ready",
      url: url(KIT, 731),
      Status: "Ready",
      Priority: "P2",
      Track: "Modules",
    });
    const { code, out } = await run(fake, ["--apply"]);
    // This assertion fails on the original fixed-limit readers, before any
    // pagination bookkeeping assertion can mask the unnecessary writes.
    expect(fake.writes).toEqual([`set ${url(KIT, 58)} Status=Ready`]);
    expect(code).toBe(0);
    expect(
      fake.calls
        .filter((args) => args[1] === "item-edit")
        .map((args) => args[args.indexOf("--id") + 1]),
    ).toEqual(["late-derived"]);
    expect(fake.items.find((item) => item.id === "late-progress")!.Status).toBe("In progress");
    expect(fake.items.find((item) => item.id === "late-done")!.Status).toBe("Done");
    expect(out).toContain("All 5 open issue(s) are on the board.");
    expect(out.some((line) => line.includes("did not land"))).toBe(false);
    // Both initial and final reads traverse all seven pages, with no fixed cap.
    expect(boardReads(fake)).toHaveLength(14);
    expect(boardReads(fake).filter((args) => args.includes("after=cursor:600"))).toHaveLength(2);
    const again = await run(fake, ["--apply"]);
    expect(fake.writes).toEqual([`set ${url(KIT, 58)} Status=Ready`]);
    expect(again.out).toContain("All 5 open issue(s) are on the board.");
  });

  test("dry run sees later fields and IDs without changing the populated board", async () => {
    const fake = largeBoard();
    const before = JSON.stringify(fake.items);
    const { out } = await run(fake, []);
    expect(
      out.filter((line) => line.startsWith("would add") || line.startsWith("would set")),
    ).toEqual([`would set ${KIT}#58 Status: Backlog -> Ready`]);
    expect(fake.writes).toEqual([]);
    expect(JSON.stringify(fake.items)).toBe(before);
    expect(boardReads(fake)).toHaveLength(7);
  });

  test("final verification reports only a genuinely absent issue, including after a repeat", async () => {
    const fake = largeBoard();
    fake.issues.push({ repo: KIT, number: 69, labels: ["agent-ready", "priority: p2"] });
    const original = fake.gh;
    fake.gh = async (args) => {
      // Model the existing eventual-listing failure: item-add returns an ID
      // but never makes the new item listable. All other writes are observed.
      if (args[0] === "project" && args[1] === "item-add") {
        fake.calls.push(args);
        fake.writes.push(`add ${args[args.indexOf("--url") + 1]}`);
        return JSON.stringify({ id: "not-listable" });
      }
      if (args[0] === "project" && args[1] === "item-edit" && args.includes("not-listable")) {
        fake.calls.push(args);
        fake.writes.push("set not-listable");
        return "";
      }
      return original(args);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { out } = await run(fake, ["--apply"]);
      const missing = out.find((line) => line.includes("did not land"));
      expect(missing).toContain("1 issue(s) did not land");
      expect(missing!.split("\n").slice(2)).toEqual([`  ${KIT}#69`]);
    }
    expect(fake.writes.filter((write) => write.startsWith("add "))).toEqual([
      `add ${url(KIT, 69)}`,
      `add ${url(KIT, 69)}`,
    ]);
  });
});

describe("board pagination failures", () => {
  test.each([
    [
      "GraphQL errors",
      { errors: [{ message: "fixture denied project" }], data: { node: null } },
      "fixture denied project",
    ],
    ["missing project", { data: { node: null } }, "missing items or page information"],
    [
      "missing page info",
      { data: { node: { items: { nodes: [] } } } },
      "missing items or page information",
    ],
    [
      "missing cursor",
      {
        data: {
          node: { items: { nodes: [null], pageInfo: { hasNextPage: true, endCursor: null } } },
        },
      },
      "pagination did not advance",
    ],
    [
      "repeated cursor",
      {
        data: {
          node: {
            items: { nodes: [null], pageInfo: { hasNextPage: true, endCursor: "cursor:100" } },
          },
        },
      },
      "pagination did not advance",
    ],
    [
      "empty continuing page",
      {
        data: {
          node: { items: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "cursor:200" } } },
        },
      },
      "pagination did not advance",
    ],
  ] as const)(
    "%s stops the traversal without any item or tracker write",
    async (_name, answer, message) => {
      const fake = largeBoard();
      const before = JSON.stringify({ issues: fake.issues, items: fake.items });
      const original = fake.gh;
      fake.gh = async (args) => {
        if (args.includes("after=cursor:100")) {
          fake.calls.push(args);
          return JSON.stringify(answer);
        }
        return original(args);
      };
      await expect(run(fake, [])).rejects.toThrow(message);
      expect(boardReads(fake)).toHaveLength(2);
      expect(fake.writes).toEqual([]);
      expect(JSON.stringify({ issues: fake.issues, items: fake.items })).toBe(before);
    },
  );

  test("a failed later API call propagates without item or tracker writes", async () => {
    const fake = largeBoard();
    const original = fake.gh;
    fake.gh = async (args) => {
      if (args.includes("after=cursor:100")) {
        fake.calls.push(args);
        throw new Error("fixture GitHub access failure");
      }
      return original(args);
    };
    await expect(run(fake, [])).rejects.toThrow("fixture GitHub access failure");
    expect(boardReads(fake)).toHaveLength(2);
    expect(fake.writes).toEqual([]);
  });

  test("empty and inaccessible item content does not stop later pages", async () => {
    const fake = largeBoard();
    const original = fake.gh;
    fake.gh = async (args) => {
      const raw = await original(args);
      if (args.includes("project=P1") && !args.some((arg) => arg.startsWith("after="))) {
        const answer = JSON.parse(raw);
        answer.data.node.items.nodes = [
          null,
          { id: "redacted", content: null },
          { id: "draft", content: {} },
        ];
        return JSON.stringify(answer);
      }
      return raw;
    };
    const { out } = await run(fake, ["--apply"]);
    expect(fake.writes).toEqual([`set ${url(KIT, 58)} Status=Ready`]);
    expect(out).toContain("All 5 open issue(s) are on the board.");
  });
});

describe("a dry run", () => {
  test("writes nothing, over a board it would change, and says what it would do", async () => {
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 1, labels: ["agent-ready"] },
        { repo: KIT, number: 2, labels: ["agent-ready"] },
        { repo: KIT, number: 3, labels: ["agent-ready", "blocked"], body: "Blocked by #4" },
        { repo: KIT, number: 4, state: "closed" },
      ],
      [
        { id: "i1", url: url(KIT, 1), Status: "Backlog" },
        { id: "i3", url: url(KIT, 3), Status: "Backlog" },
      ],
    );
    const { code, out } = await run(fake, []);
    expect(code).toBe(0);
    expect(fake.writes).toEqual([]);
    expect(fake.calls.some((c) => c[1] === "link")).toBe(false);
    // What it would have done, so an empty write list is not an empty plan.
    expect(out).toContain(`would set ${KIT}#1 Status: Backlog -> Ready`);
    expect(out).toContain(`would add ${KIT}#2  #2`);
    expect(out).toContain(`would unblock ${KIT}#3: every blocker is closed (${KIT}#4)`);
  });
});

describe("a blocker that is a pull request", () => {
  test("closed without merging, it never counts as closed: the issue stays blocked", async () => {
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 20, pr: true, state: "closed", merged: false },
        { repo: KIT, number: 21, labels: ["agent-ready", "blocked"], body: "Blocked by #20" },
      ],
      [{ id: "i21", url: url(KIT, 21), Status: "Backlog" }],
    );
    const { out } = await run(fake, ["--apply"]);
    expect(out.some((l) => l.startsWith(`cannot verify blocked ${KIT}#21`))).toBe(true);
    expect(fake.writes).toEqual([]);
  });

  test("merged, it counts as closed: the issue unblocks", async () => {
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 20, pr: true, state: "closed", merged: true },
        { repo: KIT, number: 21, labels: ["agent-ready", "blocked"], body: "Blocked by #20" },
      ],
      [{ id: "i21", url: url(KIT, 21), Status: "Backlog" }],
    );
    await run(fake, ["--apply"]);
    expect(fake.writes).toEqual([
      `comment ${KIT}#21`,
      `unlabel ${KIT}#21`,
      `set ${url(KIT, 21)} Status=Ready`,
    ]);
  });
});

describe("the per-event path", () => {
  test("an open issue is swept", async () => {
    const fake = new FakeGitHub(
      [{ repo: KIT, number: 5, labels: ["agent-ready"] }],
      [{ id: "i5", url: url(KIT, 5), Status: "Backlog" }],
    );
    const { code } = await run(fake, ["--apply", "--issue", `${KIT}#5`]);
    expect(code).toBe(0);
    expect(fake.writes).toEqual([`set ${url(KIT, 5)} Status=Ready`]);
  });

  test("a closed issue sweeps the issues it was blocking, which unblock", async () => {
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 9, state: "closed" },
        { repo: KIT, number: 10, labels: ["agent-ready", "blocked"], body: "Blocked by #9" },
      ],
      [{ id: "i10", url: url(KIT, 10), Status: "Backlog" }],
    );
    const { out } = await run(fake, ["--apply", "--issue", `${KIT}#9`]);
    expect(out).toContain(`skip ${KIT}#9: closed; syncing what it blocked: ${KIT}#10`);
    expect(fake.writes).toEqual([
      `comment ${KIT}#10`,
      `unlabel ${KIT}#10`,
      `set ${url(KIT, 10)} Status=Ready`,
    ]);
  });

  test("a target outside the board's repositories, or a pull request, is skipped without a write", async () => {
    const fake = new FakeGitHub([{ repo: KIT, number: 7, pr: true, labels: ["agent-ready"] }]);
    const outside = await run(fake, ["--apply", "--issue", "schlessera/brain-ui#29"]);
    expect(outside.out).toContain(
      "skip schlessera/brain-ui#29: not an issue in the board's repositories",
    );
    const pr = await run(fake, ["--apply", "--issue", `${KIT}#7`]);
    expect(pr.out).toContain(`skip ${KIT}#7: not an issue`);
    expect(fake.writes).toEqual([]);
    // Nothing was even read about the private repository.
    expect(fake.calls.some((c) => c.join(" ").includes("brain-ui"))).toBe(false);
  });

  test("a PR event sweeps the issues the PR closes, into In review", async () => {
    const fake = new FakeGitHub(
      [{ repo: KIT, number: 11, labels: ["agent-ready"] }],
      [{ id: "i11", url: url(KIT, 11), Status: "Ready" }],
      [{ repo: KIT, number: 40, body: "Closes #11" }],
    );
    await run(fake, ["--apply", "--pr", `${KIT}#40`]);
    expect(fake.writes).toEqual([`set ${url(KIT, 11)} Status=In review`]);
  });
});

describe("the catch-up path", () => {
  const sweptBoard = (fake: FakeGitHub) =>
    fake.calls.some((c) => c[0] === "project" && c[1] === "list");

  test("syncs what changed since the last successful run, and nothing older", async () => {
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 1, labels: ["agent-ready"] },
        { repo: KIT, number: 2, labels: ["agent-ready"], updatedAt: "2026-07-12T07:00:00Z" },
        { repo: KIT, number: 3, labels: ["agent-ready"], updatedAt: "2026-07-12T07:00:00Z" },
        // Inside the clock-skew margin before the last success.
        { repo: KIT, number: 4, labels: ["agent-ready"], updatedAt: "2026-07-12T07:59:00Z" },
      ],
      [
        { id: "i1", url: url(KIT, 1), Status: "Backlog" },
        { id: "i2", url: url(KIT, 2), Status: "Backlog" },
        { id: "i3", url: url(KIT, 3), Status: "Ready" },
        { id: "i4", url: url(KIT, 4), Status: "Backlog" },
      ],
      [
        { repo: KIT, number: 40, body: "Closes #3" },
        { repo: KIT, number: 41, body: "Closes #2", updatedAt: "2026-07-12T07:00:00Z" },
      ],
    );
    const { code, out } = await run(fake, ["--apply", "--catch-up", KIT]);
    expect(code).toBe(0);
    expect(out).toContain("catching up 3 target(s) updated since 2026-07-12T07:58:00Z");
    expect(fake.writes.sort()).toEqual([
      `set ${url(KIT, 1)} Status=Ready`,
      `set ${url(KIT, 3)} Status=In review`,
      `set ${url(KIT, 4)} Status=Ready`,
    ]);
    expect(sweptBoard(fake)).toBe(false);
  });

  test("a closed issue among the changes unblocks what it was blocking", async () => {
    const fake = new FakeGitHub(
      [
        { repo: KIT, number: 566, state: "closed" },
        {
          repo: KIT,
          number: 567,
          labels: ["agent-ready", "blocked"],
          body: "Blocked by #566",
          updatedAt: "2026-07-12T07:00:00Z",
        },
      ],
      [{ id: "dependent", url: url(KIT, 567), Status: "Backlog" }],
    );
    expect((await run(fake, ["--apply", "--catch-up", KIT])).code).toBe(0);
    expect(fake.items[0]!.Status).toBe("Ready");
    expect(fake.issues[1]!.labels).not.toContain("blocked");
  });

  test("a sweep cancelled since the last success makes it a full sweep", async () => {
    const fake = new FakeGitHub(
      [{ repo: "schlessera/brain-template", number: 1, labels: ["agent-ready"] }],
      [{ id: "t1", url: url("schlessera/brain-template", 1), Status: "Backlog" }],
    );
    fake.runs.push({
      id: 2,
      event: "schedule",
      createdAt: "2026-07-12T08:30:00Z",
      conclusion: "cancelled",
    });
    const { code, out } = await run(fake, ["--apply", "--catch-up", KIT]);
    expect(code).toBe(0);
    expect(out).toContain("full sweep: a sweep since 2026-07-12T07:58:00Z was cancelled");
    expect(sweptBoard(fake)).toBe(true);
    expect(fake.items[0]!.Status).toBe("Ready");
  });

  test("a cancelled event run, or a sweep cancelled before the last success, is no sweep", async () => {
    const fake = new FakeGitHub([]);
    fake.runs.push(
      {
        id: 0,
        event: "workflow_dispatch",
        createdAt: "2026-07-12T07:00:00Z",
        conclusion: "cancelled",
      },
      { id: 2, event: "issues", createdAt: "2026-07-12T08:30:00Z", conclusion: "cancelled" },
      { id: 3, event: "schedule", createdAt: "2026-07-12T08:40:00Z", conclusion: "failure" },
    );
    const { code, out } = await run(fake, ["--apply", "--catch-up", KIT]);
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("nothing to sync");
    expect(sweptBoard(fake)).toBe(false);
    // Nothing changed, so not even the epics' membership is read.
    expect(fake.calls.some((c) => c.join(" ").includes("sub_issues"))).toBe(false);
  });

  test("with no successful run to start from, it is a full sweep", async () => {
    const fake = new FakeGitHub([]);
    fake.runs = [
      { id: 1, event: "issues", createdAt: "2026-07-12T08:00:00Z", conclusion: "failure" },
    ];
    const { code, out } = await run(fake, ["--apply", "--catch-up", KIT]);
    expect(code).toBe(0);
    expect(out).toContain("full sweep: no earlier successful run");
    expect(sweptBoard(fake)).toBe(true);
  });

  test("more changed targets than the limit make it a full sweep", async () => {
    const many = Array.from({ length: CATCH_UP_LIMIT + 1 }, (_, k) => ({
      repo: KIT,
      number: k + 1,
    }));
    const fake = new FakeGitHub(many);
    const { code, out } = await run(fake, ["--catch-up", KIT]);
    expect(code).toBe(0);
    expect(out.join("\n")).toContain(`full sweep: ${CATCH_UP_LIMIT + 1} targets changed since`);
    expect(sweptBoard(fake)).toBe(true);
  });

  test("refuses a repository outside the board without reading it", async () => {
    const fake = new FakeGitHub([]);
    const { code, err } = await run(fake, ["--apply", "--catch-up", "someone/elsewhere"]);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("not one of the board's repositories");
    expect(fake.calls.some((c) => c.join(" ").includes("elsewhere"))).toBe(false);
  });
});

interface SyncWorkflow {
  concurrency: { group: string; queue?: "single" | "max"; "cancel-in-progress": boolean };
  on: Record<string, unknown>;
  jobs: { sync: { steps: { name?: string; if?: string; run?: string }[] } };
}
type SyncEvent = "issues" | "pull_request" | "schedule" | "workflow_dispatch";

async function syncWorkflow(): Promise<SyncWorkflow> {
  return Bun.YAML.parse(
    await Bun.file(new URL("../../.github/workflows/project-sync.yml", import.meta.url)).text(),
  ) as SyncWorkflow;
}

/** Evaluate only the group's small event/format expression, including the old
 * per-target group so reverting the fix reaches the notice-count assertion.
 * This is a model of GitHub's documented group/queue guarantee, not an Actions
 * runner. Every scheduled task drives real main() and its tracker/board I/O.
 */
function workflowGroup(group: string, event: SyncEvent, target: number): string {
  return group.replace(/\$\{\{([\s\S]*?)\}\}/g, (_match, expression: string) => {
    const github = {
      event_name: event,
      event: { issue: { number: target }, pull_request: { number: target } },
    };
    const format = (template: string, value: number) => template.replace("{0}", String(value));
    return String(new Function("github", "format", `return (${expression});`)(github, format));
  });
}

/** One running task per resolved group. Default single-pending replacement
 * and max's bounded queue follow the provider's documented behavior.
 */
function workflowQueue(
  config: SyncWorkflow["concurrency"],
  onCancel: (event: SyncEvent) => void = () => {},
) {
  type Task = {
    event: SyncEvent;
    work: () => Promise<number>;
    resolve: (value: number | "cancelled") => void;
    reject: (error: unknown) => void;
  };
  const groups = new Map<string, { busy: boolean; pending: Task[] }>();
  return (event: SyncEvent, target: number, work: () => Promise<number>) =>
    new Promise<number | "cancelled">((resolve, reject) => {
      const key = workflowGroup(config.group, event, target);
      const group = groups.get(key) ?? { busy: false, pending: [] };
      groups.set(key, group);
      if (group.busy && config.queue !== "max") {
        for (const replaced of group.pending.splice(0)) {
          onCancel(replaced.event);
          replaced.resolve("cancelled");
        }
      }
      if (group.pending.length >= 100) {
        resolve("cancelled");
        return;
      }
      group.pending.push({ event, work, resolve, reject });
      const next = () => {
        const task = group.pending.shift();
        if (!task) {
          group.busy = false;
          return;
        }
        group.busy = true;
        void task.work().then(task.resolve, task.reject).finally(next);
      };
      if (!group.busy) next();
    });
}

/** Use the exact step commands to select main's arguments. Both scheduled and
 * manual sweeps must still reach the full-board path, rather than a fake sweep.
 */
function workflowArgs(
  workflow: SyncWorkflow,
  event: SyncEvent,
  target: number,
  apply = true,
): string[] {
  const step = workflow.jobs.sync.steps.find((s) => s.run && s.if?.includes(`'${event}'`));
  if (!step?.run) throw new Error(`no sync step for ${event}`);
  const command = step.run.replace('"$TARGET"', `${KIT}#${target}`).replace('"$REPO"', KIT);
  const argv = command.split(/\s+/).slice(2);
  return apply ? argv : argv.filter((arg) => arg !== "--apply");
}

const EVENTS: SyncEvent[] = ["issues", "pull_request", "schedule", "workflow_dispatch"];
const PAIRS: (readonly [SyncEvent, SyncEvent])[] = [
  ...EVENTS.flatMap((event, i) => EVENTS.slice(i + 1).map((other) => [event, other] as const)),
  ["issues", "issues"], // Closing the blocker and editing its dependent.
];
const NOTICE_MARKER = `<!-- sync-project: unblocked by ${KIT}#566 -->`;
const dependentFixture = () =>
  new FakeGitHub(
    [
      { repo: KIT, number: 566, state: "closed" },
      { repo: KIT, number: 567, labels: ["agent-ready", "blocked"], body: "Blocked by #566" },
    ],
    [{ id: "dependent", url: url(KIT, 567), Status: "Backlog" }],
    [{ repo: KIT, number: 716, body: "Closes #566" }],
  );
const targetFor = (event: SyncEvent) => (event === "issues" ? 566 : 716);

function connect(fake: FakeGitHub) {
  const out: string[] = [];
  Object.assign(runtime, {
    gh: fake.gh,
    log: (line: string) => out.push(line),
    error: (line: string) => out.push(line),
  });
  return out;
}

// A deferred promise gives each independent group the same pre-publication
// snapshot, with no timing sleeps. Serialized groups see the persisted label
// or notice on the next run, exactly as a fresh GitHub read would.
function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("project-sync workflow publication", () => {
  test.each(PAIRS)(
    "%s and %s publish one own notice for their shared dependent",
    async (first, second) => {
      const workflow = await syncWorkflow();
      const fake = dependentFixture();
      // A quoted marker must not suppress a notice. The captured store is
      // nonempty even before publication, and includes every actual write.
      fake.comments.set(`${KIT}#567`, [`Example: ${NOTICE_MARKER}`]);
      connect(fake);
      const events = [
        { event: first, target: targetFor(first) },
        { event: second, target: first === second ? 567 : targetFor(second) },
      ];
      const groups = new Set(
        events.map(({ event, target }) => workflowGroup(workflow.concurrency.group, event, target)),
      );
      const snapshots = latch();
      let reads = 0;
      runtime.gh = async (args) => {
        const answer = await fake.gh(args);
        if (
          args[0] === "api" &&
          args[1] === "--paginate" &&
          args[2] === `repos/${KIT}/issues/567/comments`
        ) {
          if (++reads === groups.size) snapshots.release();
          await snapshots.promise;
        }
        return answer;
      };
      const enqueue = workflowQueue(workflow.concurrency);
      const results = await Promise.all(
        events.map(({ event, target }) =>
          enqueue(event, target, () => main(workflowArgs(workflow, event, target))),
        ),
      );
      // Keep this first: a restored group split must fail on the duplicate
      // notice, independently of status or harness bookkeeping assertions.
      expect(
        fake.comments.get(`${KIT}#567`)!.filter((body) => isOwnNotice(body, NOTICE_MARKER)),
      ).toHaveLength(1);
      expect(results).toEqual([0, 0]);
      expect(fake.comments.get(`${KIT}#567`)).toHaveLength(2);
      expect(fake.issues.find((i) => i.number === 567)!.labels).not.toContain("blocked");
      expect(fake.items[0]!.Status).toBe("Ready");
      expect(fake.writes).toContain(`set ${url(KIT, 567)} Status=Ready`);
      for (const event of [first, second]) expect(workflow.on).toHaveProperty(event);
    },
  );

  /** Holds the first run just after it listed what changed, so a test can
   * change the tracker and queue events while that run is in progress. */
  function holdAfterListing(fake: FakeGitHub) {
    const listed = latch();
    const release = latch();
    let held = false;
    runtime.gh = async (args) => {
      const answer = await fake.gh(args);
      if (!held && args[2]?.startsWith(`repos/${KIT}/issues?state=all&since=`)) {
        held = true;
        listed.release();
        await release.promise;
      }
      return answer;
    };
    return { listed: listed.promise, release: release.release };
  }
  const recordCancel = (fake: FakeGitHub) => (event: SyncEvent) =>
    fake.runs.push({
      id: fake.runs.length + 1,
      event,
      createdAt: RECENTLY,
      conclusion: "cancelled",
    });

  test("keeps one run pending, and it catches up the events it replaced", async () => {
    const workflow = await syncWorkflow();
    expect(workflow.concurrency.queue).toBeUndefined();
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    const fake = dependentFixture();
    connect(fake);
    const hold = holdAfterListing(fake);
    const enqueue = workflowQueue(workflow.concurrency, recordCancel(fake));
    const first = enqueue("issues", 566, () => main(workflowArgs(workflow, "issues", 566)));
    await hold.listed;
    // Labelled while the first run is past its listing: only a later run sees it.
    fake.issues.push({ repo: KIT, number: 568, labels: ["agent-ready"] });
    fake.items.push({ id: "unrelated", url: url(KIT, 568), Status: "Backlog" });
    const pending = [
      enqueue("issues", 568, () => main(workflowArgs(workflow, "issues", 568))),
      enqueue("pull_request", 716, () => main(workflowArgs(workflow, "pull_request", 716))),
      enqueue("issues", 567, () => main(workflowArgs(workflow, "issues", 567))),
    ];
    hold.release();
    expect(await Promise.all([first, ...pending])).toEqual([0, "cancelled", "cancelled", 0]);
    expect(fake.items.find((i) => i.id === "unrelated")!.Status).toBe("Ready");
    expect(fake.calls.some((c) => c[0] === "project" && c[1] === "list")).toBe(false);
    expect(
      fake.comments.get(`${KIT}#567`)!.filter((body) => isOwnNotice(body, NOTICE_MARKER)),
    ).toHaveLength(1);
  });

  test.each(["schedule", "workflow_dispatch"] as const)(
    "a replaced %s sweep is done in full by the event run that replaced it",
    async (sweepEvent) => {
      const workflow = await syncWorkflow();
      const fake = dependentFixture();
      // Only the full sweep reaches a template repository's issue.
      fake.issues.push({ repo: "schlessera/brain-template", number: 1, labels: ["agent-ready"] });
      fake.items.push({
        id: "template",
        url: url("schlessera/brain-template", 1),
        Status: "Backlog",
      });
      connect(fake);
      const hold = holdAfterListing(fake);
      const enqueue = workflowQueue(workflow.concurrency, recordCancel(fake));
      const first = enqueue("issues", 566, () => main(workflowArgs(workflow, "issues", 566)));
      await hold.listed;
      const pending = [
        enqueue(sweepEvent, 0, () => main(workflowArgs(workflow, sweepEvent, 0))),
        enqueue("issues", 567, () => main(workflowArgs(workflow, "issues", 567))),
      ];
      hold.release();
      expect(await Promise.all([first, ...pending])).toEqual([0, "cancelled", 0]);
      expect(fake.items.find((i) => i.id === "template")!.Status).toBe("Ready");
    },
  );

  test.each(EVENTS)("%s retries a failed label removal without another notice", async (event) => {
    const workflow = await syncWorkflow();
    const fake = dependentFixture();
    connect(fake);
    let failRemoval = true;
    runtime.gh = async (args) => {
      if (failRemoval && args[0] === "issue" && args[1] === "edit") {
        failRemoval = false;
        throw new Error("fixture label removal failed");
      }
      return fake.gh(args);
    };
    const enqueue = workflowQueue(workflow.concurrency);
    await expect(
      enqueue(event, targetFor(event), () => main(workflowArgs(workflow, event, targetFor(event)))),
    ).rejects.toThrow("fixture label removal failed");
    expect(fake.comments.get(`${KIT}#567`)!).toHaveLength(1);
    expect(fake.issues.find((i) => i.number === 567)!.labels).toContain("blocked");
    expect(
      await enqueue(event, targetFor(event), () =>
        main(workflowArgs(workflow, event, targetFor(event))),
      ),
    ).toBe(0);
    expect(
      fake.comments.get(`${KIT}#567`)!.filter((body) => isOwnNotice(body, NOTICE_MARKER)),
    ).toHaveLength(1);
    expect(fake.issues.find((i) => i.number === 567)!.labels).not.toContain("blocked");
    expect(fake.items[0]!.Status).toBe("Ready");
  });

  test.each(EVENTS)("%s dry run projects Ready without any external mutation", async (event) => {
    const workflow = await syncWorkflow();
    const fake = dependentFixture();
    fake.comments.set(`${KIT}#567`, ["Existing fixture comment"]);
    const before = JSON.stringify({
      issues: fake.issues,
      items: fake.items,
      comments: [...fake.comments],
    });
    const out = connect(fake);
    expect(await main(workflowArgs(workflow, event, targetFor(event), false))).toBe(0);
    expect(fake.writes).toEqual([]);
    expect(
      JSON.stringify({ issues: fake.issues, items: fake.items, comments: [...fake.comments] }),
    ).toBe(before);
    expect(out).toContain(`would set ${KIT}#567 Status: Backlog -> Ready`);
  });
});
