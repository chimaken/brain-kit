/**
 * The contract gate's own teeth.
 *
 * The rule it enforces has two directions, and each was broken in practice
 * before the gate existed: commits that added contract surface to the doc
 * without the `CONTRACT:` prefix (146d5a96, 731282fa and four more since
 * 0.33.0), and the reverse, a prefix on a change the doc does not record,
 * which would make the prefix mean nothing to whoever audits by it.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  changedFiles,
  CONTRACT_DOC,
  declaredBase,
  judge,
  parseLabels,
} from "../scripts/check-contract-pr.ts";

const title = "CONTRACT: feat(core): add a field to brain stats --json";
const plainTitle = "feat(core): add a field to brain stats --json";
const docAndCode = [CONTRACT_DOC, "packages/core/src/cli/stats.ts"];
const codeOnly = ["packages/core/src/cli/stats.ts"];

describe("contract gate", () => {
  for (const component of [
    "cli",
    "mcp",
    "http",
    "wire",
    "frontmatter",
    "package-api",
    "wire/session",
  ]) {
    const path = `docs/integration-contract/${component}.md`;
    test(`${component}-only contract edits require title and label`, () => {
      expect(judge(plainTitle, [], [path]).touchesDoc).toBe(true);
      expect(judge(plainTitle, [], [path]).ok).toBe(false);
      expect(judge(plainTitle, ["contract"], [path]).ok).toBe(false);
      expect(judge(title, [], [path]).ok).toBe(false);
    });
    test(`${component}-only contract edits pass without an index edit`, () => {
      expect(judge(title, ["contract"], [path]).ok).toBe(true);
    });
  }

  test("similarly named paths outside the authoritative directory do not count", () => {
    for (const path of [
      "docs/integration-contract-extra/cli.md",
      "docs/archive/integration-contract/cli.md",
      "docs/integration-contract/cli.txt",
    ]) {
      expect(judge(plainTitle, [], [path]).touchesDoc).toBe(false);
      expect(judge(title, ["contract"], [path]).ok).toBe(false);
    }
  });

  test("a doc change with the title and the label passes", () => {
    const verdict = judge(title, ["contract", "enhancement"], docAndCode);
    expect(verdict.problems).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  test("a change that is not a contract change passes", () => {
    expect(judge(plainTitle, ["bug"], codeOnly).ok).toBe(true);
  });

  test("a doc change without the CONTRACT: title fails", () => {
    const verdict = judge(plainTitle, ["contract"], docAndCode);
    expect(verdict.problems).toEqual([
      `${CONTRACT_DOC} changed, but the title does not start with \`CONTRACT:\`.`,
    ]);
    expect(verdict.ok).toBe(false);
  });

  test("a doc change without the contract label fails", () => {
    const verdict = judge(title, [], docAndCode);
    expect(verdict.problems).toEqual([
      `${CONTRACT_DOC} changed, but the PR does not carry the \`contract\` label.`,
    ]);
    expect(verdict.ok).toBe(false);
  });

  test("a CONTRACT: title without a doc change fails", () => {
    const verdict = judge(title, [], codeOnly);
    expect(verdict.problems).toEqual([
      `The title starts with \`CONTRACT:\`, but ${CONTRACT_DOC} and its authoritative components did not change.`,
    ]);
    expect(verdict.ok).toBe(false);
  });

  test("a contract label without a doc change fails", () => {
    const verdict = judge(plainTitle, ["contract"], codeOnly);
    expect(verdict.problems).toEqual([
      `The PR carries the \`contract\` label, but ${CONTRACT_DOC} and its authoritative components did not change.`,
    ]);
    expect(verdict.ok).toBe(false);
  });

  test("the prefix is matched exactly, not anywhere in the title", () => {
    // A lowercase prefix or one after a conventional type is not what the
    // squash commit's subject is audited by.
    expect(judge("contract: feat(core): x", ["contract"], docAndCode).titled).toBe(false);
    expect(judge("feat(core)!: CONTRACT: x", ["contract"], docAndCode).titled).toBe(false);
  });

  test("another file named like the doc does not count", () => {
    const verdict = judge(plainTitle, [], ["docs/archive/integration-contract.md"]);
    expect(verdict.touchesDoc).toBe(false);
  });

  test("labels arrive as the JSON array the workflow passes", () => {
    expect(parseLabels('["contract","bug"]')).toEqual(["contract", "bug"]);
    expect(parseLabels("[]")).toEqual([]);
    expect(parseLabels(undefined)).toEqual([]);
    expect(() => parseLabels('"contract"')).toThrow("not a JSON array");
  });
});

describe("contract gate diff", () => {
  test("the command enforces a component-only git diff in both directions", () => {
    const repo = mkdtempSync(join(tmpdir(), "contract-component-"));
    try {
      mkdirSync(join(repo, "scripts/lib"), { recursive: true });
      mkdirSync(join(repo, "docs/integration-contract/wire"), { recursive: true });
      writeFileSync(
        join(repo, "scripts/check-contract-pr.ts"),
        readFileSync(join(import.meta.dir, "../scripts/check-contract-pr.ts")),
      );
      writeFileSync(
        join(repo, "scripts/lib/git.ts"),
        readFileSync(join(import.meta.dir, "../scripts/lib/git.ts")),
      );
      writeFileSync(join(repo, CONTRACT_DOC), "Canonical index\n");
      const component = "docs/integration-contract/wire/session.md";
      writeFileSync(join(repo, component), "Original wire contract\n");
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "user.email", "odysseus@example.com");
      git(repo, "config", "user.name", "Odysseus");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "base");
      const base = git(repo, "rev-parse", "HEAD");
      writeFileSync(join(repo, component), "Updated wire contract\n");
      git(repo, "commit", "-qam", "component only");
      expect(changedFiles(repo, base, "HEAD")).toEqual([component]);
      for (const [prTitle, labels, exit] of [
        [plainTitle, [], 1],
        [title, [], 1],
        [plainTitle, ["contract"], 1],
        [title, ["contract"], 0],
      ] as const) {
        const result = Bun.spawnSync(
          ["bun", join(repo, "scripts/check-contract-pr.ts"), base, "HEAD"],
          {
            cwd: repo,
            env: { ...process.env, PR_TITLE: prTitle, PR_LABELS: JSON.stringify(labels) },
          },
        );
        expect({ title: prTitle, labels, exit: result.exitCode }).toEqual({
          title: prTitle,
          labels,
          exit,
        });
        if (exit === 0) expect(result.stdout.toString()).toContain("Contract change");
        else expect(result.stderr.toString()).toContain("changed, but");
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], { cwd });
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
  }

  test("a doc edit that also landed on the base still counts as the PR's", () => {
    // The base moves on after the PR branches, and another PR lands the same
    // doc edit. The PR's own diff still has it. The synthetic merge commit a
    // `pull_request` checkout gives by default, diffed against the base, does
    // not: that is why the workflow checks out and passes the head SHA.
    const repo = mkdtempSync(join(tmpdir(), "contract-gate-"));
    try {
      const write = (file: string, text: string) => {
        mkdirSync(join(repo, file, ".."), { recursive: true });
        writeFileSync(join(repo, file), text);
      };
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "user.email", "odysseus@example.com");
      git(repo, "config", "user.name", "Odysseus");
      // Exercise the host-signing regression without touching host config or keys.
      // Command-scoped overrides must win for both commits and the merge below.
      git(repo, "config", "commit.gpgsign", "true");
      git(repo, "config", "gpg.format", "openpgp");
      git(repo, "config", "gpg.program", "fixture-missing-signer");
      write(CONTRACT_DOC, "v1\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "base");

      git(repo, "checkout", "-qb", "pr");
      write(CONTRACT_DOC, "v2\n");
      write("packages/core/src/stats.ts", "// pr\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "pr");
      const head = git(repo, "rev-parse", "HEAD");

      git(repo, "checkout", "-q", "main");
      write(CONTRACT_DOC, "v2\n");
      git(repo, "commit", "-qam", "another PR lands the same edit");
      git(repo, "checkout", "-q", "--detach", "main");
      git(repo, "merge", "-q", "--no-ff", "-m", "synthetic merge", head);
      const merge = git(repo, "rev-parse", "HEAD");

      const own = changedFiles(repo, "main", head);
      expect(own).toContain(CONTRACT_DOC);
      expect(judge("CONTRACT: feat(core): x", ["contract"], own!).ok).toBe(true);

      const synthetic = changedFiles(repo, "main", merge);
      expect(synthetic).toEqual(["packages/core/src/stats.ts"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a ref git cannot resolve is not an empty diff", () => {
    expect(changedFiles(process.cwd(), "no-such-ref", "HEAD")).toBeNull();
  });
});

describe("the declared base lookup (#2650)", () => {
  const env = {
    PR_NUMBER: "21",
    GITHUB_REPOSITORY: "schlessera/brain-kit",
    GH_TOKEN: "offline-fixture-token",
    GITHUB_API_URL: "https://api.github.invalid",
  };
  const pr = (ref: unknown, number = 21, repo = "schlessera/brain-kit") => ({
    number,
    base: { ref, repo: { full_name: repo } },
  });
  /** Answers in order; records what was requested. */
  function api(...answers: (Response | Error)[]) {
    const calls: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      const answer = answers.shift();
      if (!answer) throw new Error("unexpected extra lookup");
      if (answer instanceof Error) throw answer;
      return answer;
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }
  let repo = "";
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "contract-lookup-"));
    for (const args of [
      ["init", "-q", "-b", "main"],
      [
        "-c",
        "user.email=odysseus@example.com",
        "-c",
        "user.name=Odysseus",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "trunk",
      ],
      ["update-ref", "refs/remotes/origin/feat/ithaca", "HEAD"],
    ]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    }
  });
  afterAll(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  test("the PR object names the base, whatever the event said", async () => {
    const { fetchImpl, calls } = api(Response.json(pr("feat/ithaca")));
    expect(await declaredBase(repo, { ...env, EVENT_BASE_REF: "main" }, fetchImpl, 0)).toBe(
      "refs/remotes/origin/feat/ithaca",
    );
    expect(calls).toEqual([
      {
        url: "https://api.github.invalid/repos/schlessera/brain-kit/pulls/21",
        auth: "Bearer offline-fixture-token",
      },
    ]);
  });

  test("server and network failures are retried, then fail closed", async () => {
    const recovered = api(
      new Response("", { status: 502 }),
      new TypeError("socket closed"),
      Response.json(pr("feat/ithaca")),
    );
    expect(await declaredBase(repo, env, recovered.fetchImpl, 0)).toBe(
      "refs/remotes/origin/feat/ithaca",
    );
    expect(recovered.calls.length).toBe(3);
    const down = api(
      new Response("", { status: 500 }),
      new Response("", { status: 503 }),
      new TypeError("socket closed"),
    );
    await expect(declaredBase(repo, env, down.fetchImpl, 0)).rejects.toThrow(
      "Reading PR #21 failed after 3 attempts: socket closed",
    );
  });

  test("a refusal is final", async () => {
    const refused = api(new Response("", { status: 403 }));
    await expect(declaredBase(repo, env, refused.fetchImpl, 0)).rejects.toThrow(
      "Reading PR #21 failed: HTTP 403",
    );
    expect(refused.calls.length).toBe(1);
  });

  test("an answer that does not identify the PR's base in this repository fails closed", async () => {
    for (const [body, message] of [
      ["not json", "did not return that pull request"],
      [pr("feat/ithaca", 22), "did not return that pull request"],
      [pr("feat/ithaca", 21, "odysseus/brain-kit"), "declares a base outside schlessera/brain-kit"],
      [pr(null), "declares no valid base branch: null"],
      [pr("-x"), "declares no valid base branch"],
      [pr("feat/..ithaca"), "declares no valid base branch"],
      [
        pr("feat/troy"),
        "declares base feat/troy, but the checkout has not fetched origin/feat/troy",
      ],
    ] as const) {
      const response =
        typeof body === "string" ? new Response(body, { status: 200 }) : Response.json(body);
      await expect(declaredBase(repo, env, api(response).fetchImpl, 0)).rejects.toThrow(message);
    }
  });

  test("missing identity or an unsafe API endpoint never reaches the network", async () => {
    for (const [override, message] of [
      [{ PR_NUMBER: undefined }, "PR_NUMBER is not a pull request number"],
      [{ PR_NUMBER: "21; true" }, "PR_NUMBER is not a pull request number"],
      [{ GITHUB_REPOSITORY: "" }, "GITHUB_REPOSITORY is not owner/name"],
      [{ GH_TOKEN: "" }, "GH_TOKEN is required"],
      [{ GITHUB_API_URL: "http://api.github.invalid" }, "GITHUB_API_URL must be https"],
    ] as const) {
      const { fetchImpl, calls } = api();
      await expect(declaredBase(repo, { ...env, ...override }, fetchImpl, 0)).rejects.toThrow(
        message,
      );
      expect(calls).toEqual([]);
    }
  });
});
