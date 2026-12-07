/**
 * `brain tags`: the report through the real bin on a small temp brain, plus
 * the normalization rules it is built from.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";

import { editDistance, findRedundantTags, findVariantGroups, tagKey } from "../src/lib/tags";
import type { TagReport, VariantGroup } from "../src/lib/tags";
import type { TagApplyReport } from "../src/lib/tags-apply";
import { applyTagChanges, contentHash, indexAndAccept } from "../src/lib/tags-apply";
import { initContext } from "../src/lib/context";
import { openDatabase } from "../src/lib/db";
import type { TagsConfig } from "../src/lib/config";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { gitResult } from "./git-fixture";

const brains: string[] = [];
afterAll(() => brains.forEach(cleanup));

function note(tags: string[], type = "note"): string {
  return `---\ntitle: Note\ntype: ${type}\ntags: [${tags.join(", ")}]\n---\n\nbody\n`;
}

// route/routes differ by a plural, ship-building/shipbuilding by a hyphen, and
// notes/e.md is tagged with its own type. Every other tag stands alone.
const CORPUS: Record<string, string> = {
  "notes/a.md": note(["route", "sailing"]),
  "notes/b.md": note(["routes", "sailing"]),
  "notes/c.md": note(["route", "shipbuilding"]),
  "notes/d.md": note(["ship-building", "navigation"]),
  "notes/e.md": note(["note", "navigation"]),
};

function makeBrain(tagsConfig?: object, files: Record<string, string> = CORPUS): string {
  const root = makeTempBrain({ empty: true });
  brains.push(root);
  const config = tagsConfig ? { taxonomy: { tags: tagsConfig } } : {};
  writeFileSync(join(root, "brain.config.json"), JSON.stringify(config));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

async function report(root: string): Promise<TagReport> {
  const { stdout, stderr, code } = await runCli(root, ["tags", "--json"]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  return JSON.parse(stdout);
}

const shape = (r: TagReport) =>
  r.variantGroups.map((g) => ({
    canonical: g.canonical,
    members: g.members.map((m) => m.tag).sort(),
  }));

describe("brain tags", () => {
  test("reports exactly the two variant groups and the one redundant tag", async () => {
    const out = await report(makeBrain());
    for (const group of out.variantGroups) expect(group.members.length).toBeGreaterThan(0);
    expect(shape(out)).toEqual([
      { canonical: "route", members: ["route", "routes"] },
      { canonical: "shipbuilding", members: ["ship-building", "shipbuilding"] },
    ]);
    expect(out.variantGroups[0].members).toEqual([
      { tag: "route", count: 2 },
      { tag: "routes", count: 1 },
    ]);
    expect(out.redundant).toEqual([{ path: "notes/e.md", tag: "note", repeats: "type" }]);
    expect(out).toMatchObject({ tags: 7, documents: 5, aliasHits: [], outOfVocabulary: null });
  });

  test("a vocabulary member wins the canonical choice over the more used form", async () => {
    const out = await report(
      makeBrain({ vocabulary: ["routes", "shipbuilding", "sailing", "navigation"] }),
    );
    expect(shape(out)[0]).toEqual({ canonical: "routes", members: ["route", "routes"] });
    expect(out.outOfVocabulary).toEqual([
      { tag: "route", count: 2 },
      { tag: "note", count: 1 },
      { tag: "ship-building", count: 1 },
    ]);
  });

  test("inflection off stops route/routes grouping, and -/_ stripping still groups", async () => {
    const out = await report(makeBrain({ inflection: "off" }));
    expect(shape(out)).toEqual([
      { canonical: "shipbuilding", members: ["ship-building", "shipbuilding"] },
    ]);
  });

  test("lists documents that still carry an alias key", async () => {
    const out = await report(makeBrain({ aliases: { routes: "route" } }));
    expect(out.aliasHits).toEqual([{ path: "notes/b.md", tag: "routes", canonical: "route" }]);
  });

  test("redundant: off drops the redundant list", async () => {
    const out = await report(makeBrain({ redundant: "off" }));
    expect(out.redundant).toEqual([]);
    expect(out.variantGroups).toHaveLength(2);
  });

  test("an invalid taxonomy.tags block is a config error", async () => {
    const root = makeBrain({ inflection: "de" });
    const { code, stderr } = await runCli(root, ["tags", "--json"]);
    expect(code).toBe(1);
    expect(stderr).toContain("inflection");
  });
});

describe("brain maintain", () => {
  test("carries a tags step with the counts and still exits 0", async () => {
    const root = makeBrain();
    const { stdout, code } = await runCli(root, ["maintain", "--json"]);
    expect(code).toBe(0);
    const steps = JSON.parse(stdout) as { step: string; result: string }[];
    expect(steps.find((s) => s.step === "tags")?.result).toBe(
      "2 variant group(s), 1 redundant tag(s), 0 alias hit(s)",
    );
  });
});

describe("normalization", () => {
  test("tagKey strips separators and applies the English singular with a 3-letter minimum stem", () => {
    expect(tagKey("ship_building")).toBe("shipbuilding");
    expect(tagKey("stories")).toBe("story");
    expect(tagKey("boxes")).toBe("box");
    expect(tagKey("notes")).toBe("note");
    expect(tagKey("class")).toBe("class");
    expect(tagKey("ies")).toBe("ies");
    expect(tagKey("bus")).toBe("bus");
    expect(tagKey("routes", "off")).toBe("routes");
  });

  test("editDistance counts a transposition as one edit", () => {
    expect(editDistance("recieve", "receive")).toBe(1);
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("", "abc")).toBe(3);
    expect(editDistance("abc", "abc")).toBe(0);
  });

  // Optimal string alignment forbids editing a transposed pair again and
  // gives 3 here; the unrestricted distance the rule names gives 2.
  test("editDistance is unrestricted: a transposition followed by an insertion is two edits", () => {
    for (const [a, b] of [
      ["abcdefca", "abcdefabc"],
      ["shipworkca", "shipworkabc"],
      ["ca", "abc"],
    ]) {
      expect(editDistance(a, b)).toBe(2);
      expect(editDistance(b, a)).toBe(2);
    }
    const groups = (...tags: string[]) =>
      findVariantGroups(new Map(tags.map((t) => [t, 1])), null).map((g) =>
        g.members.map((m) => m.tag).sort(),
      );
    expect(groups("abcdefca", "abcdefabc")).toEqual([["abcdefabc", "abcdefca"]]);
    expect(groups("shipworkabc", "shipworkca")).toEqual([["shipworkabc", "shipworkca"]]);
  });

  test("distance groups by length band, and never across digits", () => {
    const groups = (...tags: string[]) =>
      findVariantGroups(new Map(tags.map((t) => [t, 1])), null).map((g) =>
        g.members.map((m) => m.tag).sort(),
      );
    expect(groups("sub-agent", "subagnet")).toEqual([["sub-agent", "subagnet"]]); // 8+ chars: transposition
    expect(groups("recipe", "recipy")).toEqual([["recipe", "recipy"]]); // 5-7 chars: distance 1
    expect(groups("recipe", "rectpy")).toEqual([]); // 5-7 chars: distance 2 is too far
    expect(groups("bike", "bake")).toEqual([]); // under 5 chars: exact keys only
    expect(groups("trade", "trader")).toEqual([]); // an ending is inflection's call, not a typo
    expect(groups("q1-2026", "q2-2026")).toEqual([]);
    expect(groups("mountain", "muontian")).toEqual([["mountain", "muontian"]]); // 8+ chars: exactly 2 edits
    expect(groups("mountain", "muontina")).toEqual([]); // 8+ chars: 3 edits
  });

  test("a middle tag never chains two tags the rules keep apart", () => {
    const together = (groups: VariantGroup[], a: string, b: string) =>
      groups.some((g) => g.members.some((m) => m.tag === a) && g.members.some((m) => m.tag === b));
    const run = (tags: string[], config: TagsConfig | null = null) =>
      findVariantGroups(new Map(tags.map((t) => [t, 1])), config);

    // tradre is one edit from each; trade/trader is an ending, never a typo.
    const trade = run(["trade", "tradre", "trader"]);
    expect(trade.length).toBeGreaterThan(0);
    expect(together(trade, "trade", "trader")).toBe(false);

    // With inflection off, a misspelt plural must not rejoin route and routes.
    const route = run(["route", "rouets", "routes"], { inflection: "off" });
    expect(route.length).toBeGreaterThan(0);
    expect(together(route, "route", "routes")).toBe(false);

    // A distance chain: each neighbour is one edit apart, the ends two.
    const chain = run(["recipe", "recipy", "racipy"]);
    expect(chain.length).toBeGreaterThan(0);
    expect(together(chain, "recipe", "racipy")).toBe(false);
  });

  test("lengths count characters, not UTF-16 units", () => {
    const groups = (...tags: string[]) =>
      findVariantGroups(new Map(tags.map((t) => [t, 1])), null).map((g) =>
        g.members.map((m) => m.tag).sort(),
      );
    // Three supplementary-plane characters: under 5, so no distance matching.
    expect(groups("\u{20000}\u{20001}\u{20002}", "\u{20000}\u{20001}\u{20003}")).toEqual([]);
    // Five of them, one substitution apart: inside the 5-7 band.
    expect(
      groups(
        "\u{20000}\u{20001}\u{20002}\u{20004}\u{20005}",
        "\u{20000}\u{20001}\u{20003}\u{20004}\u{20005}",
      ),
    ).toHaveLength(1);
    // One character replaced by one character is one edit, surrogate pair or not.
    expect(editDistance("a\u{20000}", "ab")).toBe(1);
    // The singular's minimum stem counts characters too: two, plus an s, is too short.
    expect(tagKey("\u{20000}\u{20001}s")).toBe("\u{20000}\u{20001}s");
  });

  test("digits in any script keep tags apart", () => {
    const groups = (...tags: string[]) => findVariantGroups(new Map(tags.map((t) => [t, 1])), null);
    expect(groups("\uFF11\uFF12\uFF13\uFF14\uFF15", "\uFF11\uFF12\uFF13\uFF14\uFF16")).toEqual([]); // fullwidth
    expect(groups("\u0661\u0662\u0663\u0664\u0665", "\u0661\u0662\u0663\u0664\u0666")).toEqual([]); // Arabic-Indic
  });

  test("canonical ties break on the shorter tag, then alphabetically", () => {
    const [group] = findVariantGroups(
      new Map([
        ["ship-building", 1],
        ["shipbuilding", 1],
      ]),
      null,
    );
    expect(group.canonical).toBe("shipbuilding");
    // Same count, same length, same key, inserted in reverse alphabetical
    // order, so neither insertion nor key order can pick the winner.
    const [tie] = findVariantGroups(
      new Map([
        ["wood_work", 1],
        ["wood-work", 1],
      ]),
      null,
    );
    expect(tie.members.map((m) => m.tag)).toEqual(["wood-work", "wood_work"]);
    expect(tie.canonical).toBe("wood-work");
  });

  test("a tag equal to a directory of the document's path is redundant", () => {
    expect(
      findRedundantTags([
        { path: "projects/garden/plan.md", type: "project", tags: ["garden", "plan", "soil"] },
      ]),
    ).toEqual([{ path: "projects/garden/plan.md", tag: "garden", repeats: "directory" }]);
  });
});

describe("brain tags --apply", () => {
  const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf-8");
  async function apply(
    root: string,
    ...flags: string[]
  ): Promise<TagApplyReport & { warnings: string[] }> {
    const { stdout, stderr, code } = await runCli(root, ["tags", "--apply", ...flags, "--json"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    return JSON.parse(stdout);
  }
  // The shared runner's environment, with this file's own failure message,
  // which the next test asserts.
  const git = (root: string, ...args: string[]) => {
    const result = gitResult(root, ...args);
    if (result.code !== 0) {
      throw new Error(`fixture git ${args.join(" ")} exited ${result.code}: ${result.stderr}`);
    }
    return result.stdout;
  };

  // Two byte-identical documents: gray-matter's own cache would hand both the
  // same parsed object (#142), and a rewrite through parsed data would then
  // migrate only one.
  const TWIN = "---\ntitle: Twin\ntype: note\ntags: [routes, sailing]\n---\n\nbody\n";

  test("fixture Git failures report the command, exit code and stderr", () => {
    const root = makeBrain();
    expect(() => git(root, "fixture-invalid-command")).toThrow(
      /fixture git fixture-invalid-command exited 1:[\s\S]*not a git command/,
    );
  });

  test("byte-identical documents both migrate, and every other document keeps its own tags", async () => {
    const root = makeBrain(
      { aliases: { routes: "route" } },
      {
        "notes/one.md": TWIN,
        "notes/two.md": TWIN,
        "notes/other.md": note(["routes", "navigation"]),
      },
    );
    const out = await apply(root);
    expect(out.files).toEqual([
      { path: "notes/one.md", from: ["routes", "sailing"], to: ["route", "sailing"] },
      { path: "notes/other.md", from: ["routes", "navigation"], to: ["route", "navigation"] },
      { path: "notes/two.md", from: ["routes", "sailing"], to: ["route", "sailing"] },
    ]);
    const migrated = TWIN.replace("[routes, sailing]", "[route, sailing]");
    expect(read(root, "notes/one.md")).toBe(migrated);
    expect(read(root, "notes/two.md")).toBe(migrated);
    expect(read(root, "notes/other.md")).toBe(note(["route", "navigation"]));
  });

  test("updated is unchanged, and briefing does not list the file as silently modified", async () => {
    const root = makeBrain(
      { aliases: { routes: "route" } },
      {
        "notes/dated.md":
          "---\ntitle: Dated\ntype: note\ncreated: 2026-01-05\nupdated: 2026-01-05\ntags: [routes]\n---\n\nbody\n",
      },
    );
    expect((await runCli(root, ["index", "--json"])).code).toBe(0);
    await apply(root);
    expect(read(root, "notes/dated.md")).toContain("updated: 2026-01-05\n");
    const { stdout } = await runCli(root, ["briefing"]);
    // The file's mtime is today, past its 2026-01-05 `updated`: without the
    // accepted baseline it would be listed.
    expect(stdout).not.toContain("## Silently Modified");
    const { stdout: tagsAfter } = await runCli(root, ["search", "--tag", "route", "--json"]);
    expect(JSON.parse(tagsAfter).results.map((r: { path: string }) => r.path)).toEqual([
      "notes/dated.md",
    ]);
  });

  test("--dry-run reports the changes and leaves git status clean", async () => {
    const root = makeBrain({ aliases: { routes: "route" } });
    git(root, "init", "-q");
    git(root, "config", "commit.gpgsign", "true");
    git(root, "config", "gpg.format", "openpgp");
    git(root, "config", "gpg.program", "fixture-missing-signer");
    git(root, "add", "-A");
    git(
      root,
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.com",
      "commit",
      "-qm",
      "fixture",
    );
    expect(git(root, "config", "--local", "--get", "commit.gpgsign")).toBe("true\n");
    const out = await apply(root, "--dry-run");
    expect(out.files).toEqual([
      { path: "notes/b.md", from: ["routes", "sailing"], to: ["route", "sailing"] },
    ]);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  test("a second run is a no-op", async () => {
    const root = makeBrain({ aliases: { routes: "route" } });
    expect((await apply(root)).files).toHaveLength(1);
    expect(await apply(root)).toEqual({ files: [], skipped: [], warnings: [] });
  });

  test("variant groups apply when their canonical is in the vocabulary, or all of them with --groups", async () => {
    const vocabulary = { vocabulary: ["route", "sailing", "navigation"] };
    const inVocabulary = await apply(makeBrain(vocabulary), "--dry-run");
    expect(inVocabulary.files.map((f) => [f.path, f.to])).toEqual([
      ["notes/b.md", ["route", "sailing"]],
    ]);
    const all = await apply(makeBrain(vocabulary), "--dry-run", "--groups");
    expect(all.files.map((f) => [f.path, f.to])).toEqual([
      ["notes/b.md", ["route", "sailing"]],
      ["notes/d.md", ["shipbuilding", "navigation"]],
    ]);
  });

  test("--redundant removes a tag that repeats the type, and an emptied list becomes []", async () => {
    const root = makeBrain(
      {},
      {
        "notes/e.md": note(["note", "navigation"]),
        "notes/only.md": "---\ntitle: O\ntype: note\ntags:\n  - note\n---\n",
      },
    );
    const out = await apply(root, "--redundant");
    expect(out.files.map((f) => [f.path, f.to])).toEqual([
      ["notes/e.md", ["navigation"]],
      ["notes/only.md", []],
    ]);
    expect(read(root, "notes/e.md")).toBe(note(["navigation"]));
    expect(read(root, "notes/only.md")).toBe("---\ntitle: O\ntype: note\ntags: []\n---\n");
  });

  test("--only limits the migration to one old tag", async () => {
    const root = makeBrain({ aliases: { routes: "route", "ship-building": "shipbuilding" } });
    const out = await apply(root, "--only", "ship-building");
    expect(out.files.map((f) => f.path)).toEqual(["notes/d.md"]);
    expect(read(root, "notes/b.md")).toBe(CORPUS["notes/b.md"]);
  });

  test("a file whose frontmatter does not parse, or whose tags span lines, is skipped and not rewritten", async () => {
    const broken = "---\ntitle: [unclosed\ntags: [routes]\n---\n";
    const multiline = "---\ntitle: M\ntype: note\ntags: [routes,\n  sailing]\n---\n";
    const root = makeBrain(
      { aliases: { routes: "route" } },
      { "notes/broken.md": broken, "notes/multi.md": multiline },
    );
    const out = await apply(root);
    expect(out.files).toEqual([]);
    expect(out.skipped).toEqual([
      { path: "notes/broken.md", reason: "frontmatter does not parse" },
      { path: "notes/multi.md", reason: "the tags flow sequence spans more than one line" },
    ]);
    expect(read(root, "notes/broken.md")).toBe(broken);
    expect(read(root, "notes/multi.md")).toBe(multiline);
  });

  test("the rewrite flags are refused without --apply", async () => {
    const { code, stderr } = await runCli(makeBrain(), ["tags", "--dry-run"]);
    expect(code).toBe(1);
    expect(stderr).toContain("--dry-run only applies with --apply");
  });
});

describe("brain tags --apply, round 1 of review", () => {
  const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf-8");
  async function apply(
    root: string,
    ...flags: string[]
  ): Promise<TagApplyReport & { warnings: string[] }> {
    const { stdout, stderr, code } = await runCli(root, ["tags", "--apply", ...flags, "--json"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    return JSON.parse(stdout);
  }
  const doc = (tags: string) => `---\ntitle: D\ntype: note\ntags: ${tags}\n---\n\nbody\n`;

  test("an edit made between the read and the write is kept, and the file is skipped", async () => {
    const root = makeBrain({ aliases: { routes: "route" } }, { "notes/a.md": doc("[routes]") });
    const ctx = await initContext({ root });
    const { report, written } = applyTagChanges(root, ctx.taxonomy, {
      beforeCommit: (path) => appendFileSync(join(root, path), "an edit made meanwhile\n"),
    });
    expect(report).toEqual({
      files: [],
      skipped: [{ path: "notes/a.md", reason: "changed during apply" }],
    });
    expect(written.size).toBe(0);
    expect(read(root, "notes/a.md")).toBe(doc("[routes]") + "an edit made meanwhile\n");
    // The temporary file with the planned rewrite is gone too.
    expect(readdirSync(join(root, "notes"))).toEqual(["a.md"]);
  });

  test("the mtime is accepted only for the bytes the rewrite wrote", async () => {
    const root = makeBrain(
      { aliases: { routes: "route" } },
      {
        "notes/a.md": doc("[routes]"),
        "notes/b.md": doc("[routes, sailing]"),
      },
    );
    const ctx = await initContext({ root });
    const { written } = applyTagChanges(root, ctx.taxonomy, {});
    expect([...written.keys()]).toEqual(["notes/a.md", "notes/b.md"]);
    expect(written.get("notes/a.md")).toBe(contentHash(read(root, "notes/a.md")));
    appendFileSync(join(root, "notes/b.md"), "edited after the rewrite\n");
    const db = openDatabase(ctx.dbPath);
    try {
      const warnings = await indexAndAccept(db, root, ctx.taxonomy, written);
      expect(warnings).toEqual([
        "notes/b.md changed after its tags were rewritten; its mtime was not accepted",
      ]);
      const row = (path: string) =>
        db.prepare("SELECT accepted_mtime, file_mtime FROM documents WHERE path = ?").get(path) as {
          accepted_mtime: string | null;
          file_mtime: string | null;
        };
      // Accepted means the baseline is the mtime the index just read for the rewritten bytes.
      const a = row("notes/a.md");
      expect(a.file_mtime).not.toBeNull();
      expect(a.accepted_mtime).toBe(a.file_mtime);
      expect(row("notes/b.md").accepted_mtime).toBeNull();
    } finally {
      db.close();
    }
  });

  test("an alias target is not renamed away by a variant group, and a second run plans nothing", async () => {
    const root = makeBrain(
      { aliases: { legacy: "routes" }, vocabulary: ["route"] },
      {
        "notes/a.md": doc("[legacy]"),
        "notes/b.md": doc("[route]"),
      },
    );
    expect((await apply(root)).files).toEqual([
      { path: "notes/a.md", from: ["legacy"], to: ["routes"] },
    ]);
    expect((await apply(root)).files).toEqual([]);
  });

  test("an explicit alias beats the vocabulary's pick for the group", async () => {
    const root = makeBrain(
      { aliases: { routes: "route" }, vocabulary: ["routes"] },
      {
        "notes/a.md": doc("[routes]"),
        "notes/b.md": doc("[route, routes]"),
      },
    );
    expect((await apply(root)).files).toEqual([
      { path: "notes/a.md", from: ["routes"], to: ["route"] },
      { path: "notes/b.md", from: ["route", "routes"], to: ["route"] },
    ]);
    expect((await apply(root)).files).toEqual([]);
  });

  test("an alias cycle is reported and its files are left alone, run after run", async () => {
    const root = makeBrain(
      { aliases: { aa: "bb", bb: "cc", cc: "bb" } },
      {
        "notes/a.md": doc("[aa, sailing]"),
        "notes/b.md": doc("[bb]"),
      },
    );
    for (let run = 0; run < 2; run++) {
      const out = await apply(root);
      expect(out.files).toEqual([]);
      expect(out.skipped).toEqual([
        { path: "notes/a.md", reason: "tag alias cycle: aa → bb → cc → bb" },
        { path: "notes/b.md", reason: "tag alias cycle: bb → cc → bb" },
      ]);
    }
    expect(read(root, "notes/a.md")).toBe(doc("[aa, sailing]"));
  });

  test("--only touches only its tag and the collision it causes", async () => {
    const root = makeBrain(
      { aliases: { routes: "route", "ship-building": "shipbuilding" } },
      {
        "notes/a.md": doc("[routes, route, foo, foo, ship-building]"),
        "notes/b.md": doc("[foo, foo]"),
      },
    );
    const out = await apply(root, "--only", "routes");
    expect(out.files).toEqual([
      {
        path: "notes/a.md",
        from: ["routes", "route", "foo", "foo", "ship-building"],
        to: ["route", "foo", "foo", "ship-building"],
      },
    ]);
    expect(read(root, "notes/b.md")).toBe(doc("[foo, foo]"));
  });

  test("without --only, duplicates the plan did not produce stay too", async () => {
    const root = makeBrain(
      { aliases: { routes: "route" } },
      { "notes/a.md": doc("[foo, foo, routes]") },
    );
    expect((await apply(root)).files).toEqual([
      { path: "notes/a.md", from: ["foo", "foo", "routes"], to: ["foo", "foo", "route"] },
    ]);
  });

  test("a rewrite that would not read back as the planned tags is refused, and nothing is written", async () => {
    // A date-shaped target written plain reads back as a YAML date.
    const root = makeBrain(
      { aliases: { old: "2026-01-05" } },
      { "notes/a.md": doc("[old, sailing]") },
    );
    const ctx = await initContext({ root });
    const { report: out, written } = applyTagChanges(root, ctx.taxonomy, {});
    expect(written.size).toBe(0);
    expect(out.files).toEqual([]);
    expect(out.skipped).toEqual([
      { path: "notes/a.md", reason: "the rewrite did not read back as the planned tags" },
    ]);
    expect(read(root, "notes/a.md")).toBe(doc("[old, sailing]"));
  });

  test("alias planning merges a produced duplicate and reports literal before/after tags", async () => {
    const before = [
      "---",
      "# Owner's note: keep this line",
      'title: "Quoted title"  # an inline comment',
      "type: note",
      "updated: 2026-01-05",
      "tags:",
      "  # route work",
      "  - routes   # renamed",
      "  - 'sailing'",
      "  - route",
      "  - ship_building",
      "aliases: [one,two]",
      "---",
      "",
      "tags: [routes] in the body stays",
      "",
    ].join("\n");
    const root = makeBrain(
      { aliases: { routes: "route", ship_building: "shipbuilding" } },
      { "notes/block.md": before },
    );
    const ctx = await initContext({ root });
    const { report: out } = applyTagChanges(root, ctx.taxonomy, {});
    expect(out.files).toEqual([
      {
        path: "notes/block.md",
        from: ["routes", "sailing", "route", "ship_building"],
        to: ["route", "sailing", "shipbuilding"],
      },
    ]);
    expect(read(root, "notes/block.md")).toContain("  - route   # renamed");
  });

  test("an unreadable file is reported, and the files already rewritten are still indexed and accepted", async () => {
    const root = makeBrain(
      { aliases: { routes: "route" } },
      {
        "notes/a.md":
          "---\ntitle: A\ntype: note\ncreated: 2026-01-05\nupdated: 2026-01-05\ntags: [routes]\n---\n",
        "notes/b.md": doc("[routes]"),
      },
    );
    expect((await runCli(root, ["index", "--json"])).code).toBe(0);
    chmodSync(join(root, "notes/b.md"), 0o000);
    try {
      const { stdout, code } = await runCli(root, ["tags", "--apply", "--json"]);
      expect(code).toBe(2);
      const out = JSON.parse(stdout);
      expect(out.files).toEqual([{ path: "notes/a.md", from: ["routes"], to: ["route"] }]);
      expect(out.skipped).toHaveLength(1);
      expect(out.skipped[0].path).toBe("notes/b.md");
      expect(out.skipped[0].reason).toStartWith("failed: ");
      // Indexed: the new tag is searchable. Accepted: briefing stays quiet.
      const { stdout: found } = await runCli(root, ["search", "--tag", "route", "--json"]);
      expect(JSON.parse(found).results.map((r: { path: string }) => r.path)).toEqual([
        "notes/a.md",
      ]);
      const { stdout: briefing } = await runCli(root, ["briefing"]);
      expect(briefing).not.toContain("## Silently Modified");
    } finally {
      chmodSync(join(root, "notes/b.md"), 0o644);
    }
  });

  test("--apply refuses to write in a directory with no brain.config, and --dry-run still reads", async () => {
    const root = makeTempBrain({ empty: true });
    brains.push(root);
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes/a.md"), doc("[routes]"));
    const refused = await runCli(root, ["tags", "--apply", "--groups"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("refusing to modify an uninitialized directory");
    expect((await runCli(root, ["tags", "--apply", "--dry-run", "--json"])).code).toBe(0);
    expect(read(root, "notes/a.md")).toBe(doc("[routes]"));
  });
});

describe("brain tags --apply, round 2 of review", () => {
  const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf-8");
  const doc = (tags: string) => `---\ntitle: D\ntype: note\ntags: ${tags}\n---\n\nbody\n`;

  test("with --redundant, the plan counts the tags left after removal, so a second run is a no-op", async () => {
    const root = makeBrain(
      { aliases: { unused: "routes" } },
      {
        "route/a.md": doc("[route]"),
        "route/b.md": doc("[route]"),
        "route/c.md": doc("[route]"),
        "notes/d.md": doc("[rou_te]"),
        "notes/e.md": doc("[routes]"),
        "notes/f.md": doc("[routes]"),
      },
    );
    const run = async () => {
      const { stdout, code } = await runCli(root, [
        "tags",
        "--apply",
        "--groups",
        "--redundant",
        "--json",
      ]);
      expect(code).toBe(0);
      return JSON.parse(stdout) as TagApplyReport;
    };
    const first = await run();
    // The route/ documents lose their directory tag, so `routes` is the
    // group's most used form once the plan is applied, and rou_te joins it.
    expect(first.files.map((f) => [f.path, f.to])).toEqual([
      ["notes/d.md", ["routes"]],
      ["route/a.md", []],
      ["route/b.md", []],
      ["route/c.md", []],
    ]);
    expect((await run()).files).toEqual([]);
  });

  test("an index that cannot be opened stops the run before any file is rewritten", async () => {
    const root = makeBrain({ aliases: { routes: "route" } }, { "notes/a.md": doc("[routes]") });
    // A directory where the database file should be: SQLite cannot open it.
    mkdirSync(join(root, ".brain-index", "brain.db"), { recursive: true });
    const { stdout, code } = await runCli(root, ["tags", "--apply", "--json"]);
    expect(code).toBe(2);
    const out = JSON.parse(stdout);
    expect(out.files).toEqual([]);
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toStartWith("cannot open the index");
    expect(read(root, "notes/a.md")).toBe(doc("[routes]"));
    // Once the index opens again, the retry does the whole migration.
    rmSync(join(root, ".brain-index", "brain.db"), { recursive: true });
    const retry = await runCli(root, ["tags", "--apply", "--json"]);
    expect(retry.code).toBe(0);
    expect(JSON.parse(retry.stdout).files).toEqual([
      { path: "notes/a.md", from: ["routes"], to: ["route"] },
    ]);
  });
});
