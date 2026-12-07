import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import {
  CONTRACT_END,
  CONTRACT_FILE,
  CONTRACT_START,
  codexEmitter,
  renderContractBlock,
} from "../src/lib/skills/emitters/codex";
import { geminiEmitter } from "../src/lib/skills/emitters/gemini";
import { INDEX_END, INDEX_START } from "../src/lib/skills/emitters/index-block";
import { syncSkills } from "../src/lib/skills/sync";
import type { SkillManifest } from "../src/lib/seams";
import { renderIndexBlock } from "./skills-index-fixture";

const tmpRoots: string[] = [];
function mkRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "bf-index-"));
  tmpRoots.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

/** A skill whose SKILL.md carries Claude-specific frontmatter keys + a body. */
function skill(root: string, name: string, description: string): SkillManifest {
  const dir = join(root, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    [
      "---",
      `name: ${name}`,
      `description: ${JSON.stringify(description)}`,
      "disable-model-invocation: true",
      "allowed-tools: Bash",
      "---",
      "",
      `# ${name}`,
      "",
      "Run the workflow.",
      "",
    ].join("\n"),
  );
  return { name, description, dir, source: "core", frontmatter: {} };
}

/** The text between the contract markers, below the managed-by comment. */
function contractBlockBody(text: string): string {
  const from = text.indexOf(CONTRACT_START);
  const to = text.indexOf(CONTRACT_END);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  const inner = text.slice(from + CONTRACT_START.length, to);
  return inner.slice(inner.indexOf("-->") + "-->".length).trim();
}

const contractBody = readFileSync(CONTRACT_FILE, "utf8").trim();
const block = renderContractBlock(readFileSync(CONTRACT_FILE, "utf8"));

/**
 * Run `fn` with `paths` read-only: files 0444, directories 0555. The probe
 * proves the OS actually refuses a write (it would not for root), so a test
 * that passes inside here really made no write.
 */
function readOnly<T>(paths: string[], fn: () => T): T {
  for (const p of paths) chmodSync(p, statSync(p).isDirectory() ? 0o555 : 0o444);
  try {
    const dir = paths.find((p) => statSync(p).isDirectory())!;
    expect(() => writeFileSync(join(dir, ".write-probe"), "")).toThrow();
    return fn();
  } finally {
    for (const p of paths) chmodSync(p, statSync(p).isDirectory() ? 0o755 : 0o644);
  }
}

describe("codexEmitter AGENTS.md contract block", () => {
  /** A fresh repo with two skills, emitted `times` times already. */
  function repo(times: number) {
    const root = mkRepo();
    const add = skill(root, "add", "Capture a note into the brain.");
    const audit = skill(root, "audit", "Report hygiene issues: staleness, orphans.");
    for (let run = 0; run < times; run++) codexEmitter.emit([add, audit], root);
    return { root, add, audit, agentsFile: join(root, "AGENTS.md") };
  }

  test("writes AGENTS.md and no .codex directory", () => {
    const { root, add, audit } = repo(0);
    const res = codexEmitter.emit([add, audit], root);
    expect(res.written).toEqual(["AGENTS.md"]);
    expect(existsSync(join(root, ".codex"))).toBe(false);
  });

  test("the block's text is the body of the installed CONTRACT.md", () => {
    const { agentsFile } = repo(1);
    expect(contractBody.length).toBeGreaterThan(0);
    expect(contractBody).toContain("source of truth");
    expect(contractBlockBody(readFileSync(agentsFile, "utf8"))).toBe(contractBody);
  });

  test("the block restates no skill", () => {
    const { agentsFile } = repo(1);
    const text = readFileSync(agentsFile, "utf8");
    expect(text).not.toContain(INDEX_START);
    expect(text).not.toContain("Capture a note into the brain.");
  });

  test("re-running on an unchanged skill set makes no write at all", () => {
    const { root, add, audit, agentsFile } = repo(1);
    const before = readFileSync(agentsFile);
    const res = readOnly([agentsFile, root], () => codexEmitter.emit([add, audit], root));
    expect(res).toEqual({ written: [], removed: [], warnings: [] });
    expect(readFileSync(agentsFile).equals(before)).toBe(true);
  });
});

describe("contract block preserves surrounding content", () => {
  const preamble = "# My Repo\n\nHand-written guidance the emitter must never touch.\n";
  const postamble = "\n## After\n\nMore hand-written text, below the block.\n";
  /** A fresh repo whose hand-written AGENTS.md has had the block appended once. */
  function appended() {
    const root = mkRepo();
    const add = skill(root, "add", "Capture a note.");
    const agentsFile = join(root, "AGENTS.md");
    writeFileSync(agentsFile, preamble);
    codexEmitter.emit([add], root);
    return { root, add, agentsFile };
  }

  test("appends the block below existing content", () => {
    const { agentsFile } = appended();
    const text = readFileSync(agentsFile, "utf8");
    expect(text.slice(0, preamble.length)).toBe(preamble);
    expect(text).toContain(CONTRACT_START);
  });

  test("content on both sides of the markers is byte-identical after a sync", () => {
    const { root, add, agentsFile } = appended();
    writeFileSync(agentsFile, readFileSync(agentsFile, "utf8") + postamble);
    const staleBlock = readFileSync(agentsFile, "utf8").replace(
      /<!-- brain-kit:contract:start -->[\s\S]*<!-- brain-kit:contract:end -->/,
      `${CONTRACT_START}\nan older contract\n${CONTRACT_END}`,
    );
    writeFileSync(agentsFile, staleBlock);
    const before = readFileSync(agentsFile, "utf8");

    const res = codexEmitter.emit([add], root);
    expect(res.written).toEqual(["AGENTS.md"]);
    const after = readFileSync(agentsFile, "utf8");
    const outside = (t: string) => [
      t.slice(0, t.indexOf(CONTRACT_START)),
      t.slice(t.indexOf(CONTRACT_END) + CONTRACT_END.length),
    ];
    expect(outside(before)[0]).toBe(preamble + "\n");
    expect(outside(before)[1]).toBe("\n" + postamble);
    expect(outside(after)).toEqual(outside(before));
    expect(contractBlockBody(after)).toBe(contractBody);
  });

  test("re-run makes no write with the surrounding content intact", () => {
    const { root, add, agentsFile } = appended();
    writeFileSync(agentsFile, readFileSync(agentsFile, "utf8") + postamble);
    codexEmitter.emit([add], root);
    const before = readFileSync(agentsFile);
    const res = readOnly([agentsFile, root], () => codexEmitter.emit([add], root));
    expect(res.written).toEqual([]);
    expect(readFileSync(agentsFile).equals(before)).toBe(true);
  });

  test("a whitespace-only AGENTS.md keeps its bytes ahead of the block", () => {
    const repo = mkRepo();
    writeFileSync(join(repo, "AGENTS.md"), "\n  \n");
    codexEmitter.emit([], repo);
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("\n  \n\n" + block + "\n");
  });
});

describe("codexEmitter refuses ambiguous markers and changes nothing", () => {
  const cases: [string, string][] = [
    ["a contract start marker with no end", `# Rules\n\n${CONTRACT_START}\nKeep this rule.\n`],
    ["an orphan contract end marker", `# Rules\n\nKeep this rule.\n${CONTRACT_END}\n`],
    [
      "two contract blocks",
      `${CONTRACT_START}\nold\n${CONTRACT_END}\n\nKeep this rule.\n\n${CONTRACT_START}\nolder\n${CONTRACT_END}\n`,
    ],
    ["an end marker before its start", `${CONTRACT_END}\nKeep this rule.\n${CONTRACT_START}\n`],
    [
      "an index start marker with no end",
      `${INDEX_START}\n- **add** — Capture.\nKeep this rule.\n`,
    ],
    [
      "overlapping contract and index blocks",
      `${CONTRACT_START}\n${INDEX_START}\n${CONTRACT_END}\nKeep this rule.\n${INDEX_END}\n`,
    ],
  ];
  for (const [name, text] of cases) {
    test(`${name}: AGENTS.md is byte-identical after two syncs, with a warning`, () => {
      const root = mkRepo();
      const agentsFile = join(root, "AGENTS.md");
      writeFileSync(agentsFile, text);
      for (let run = 0; run < 2; run++) {
        const res = codexEmitter.emit([], root);
        expect(res.written).toEqual([]);
        expect(res.warnings?.join("\n")).toContain("fix the markers by hand");
        expect(readFileSync(agentsFile, "utf8")).toBe(text);
      }
    });
  }

  test("two index blocks delete no prompt", () => {
    const root = mkRepo();
    const add = skill(root, "add", "Capture a note.");
    const index = renderIndexBlock([add]);
    const text = `${index}\n\n${index}\n`;
    writeFileSync(join(root, "AGENTS.md"), text);
    legacyPrompt(root, "add", "Capture a note.");
    const res = codexEmitter.emit([add], root);
    expect(res.removed).toEqual([]);
    expect(existsSync(join(root, ".codex", "prompts", "add.md"))).toBe(true);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(text);
  });
});

/** A prompt exactly as the old codex emitter rendered it. */
function legacyPrompt(
  root: string,
  name: string,
  description: string,
  body = "# Body\n\nRun it.",
): string {
  const dir = join(root, ".codex", "prompts");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.md`);
  writeFileSync(
    file,
    `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`,
  );
  return file;
}

describe("codexEmitter migrates a repo off the prompts and the index block", () => {
  /** AGENTS.md and `.codex/prompts/` as the codex emitter left them before it changed. */
  function legacyRepo() {
    const root = mkRepo();
    const add = skill(root, "add", "Capture a note.");
    const audit = skill(root, "audit", "Report hygiene issues.");
    const agentsFile = join(root, "AGENTS.md");
    const preamble = "# My Repo\n\nHand-written.\n";
    writeFileSync(agentsFile, preamble + "\n" + renderIndexBlock([add, audit]) + "\n");
    writeFileSync(agentsFile, readFileSync(agentsFile, "utf8") + "\nTrailing notes.\n");
    const promptsDir = join(root, ".codex", "prompts");
    legacyPrompt(root, "add", "Capture a note.");
    legacyPrompt(root, "audit", "Report hygiene issues.");
    return { root, add, audit, agentsFile, preamble, promptsDir };
  }

  test("ends with neither the index block nor the prompts it named", () => {
    const { root, add, audit, agentsFile, preamble } = legacyRepo();
    expect(readFileSync(agentsFile, "utf8")).toContain("- **audit**");

    const res = codexEmitter.emit([add, audit], root);
    expect(res.warnings).toEqual([]);
    expect(res.written).toEqual(["AGENTS.md"]);
    expect(res.removed.sort()).toEqual(
      [".codex", ".codex/prompts", ".codex/prompts/add.md", ".codex/prompts/audit.md"].sort(),
    );
    expect(existsSync(join(root, ".codex"))).toBe(false);

    const text = readFileSync(agentsFile, "utf8");
    expect(text).not.toContain(INDEX_START);
    expect(text).not.toContain(INDEX_END);
    expect(text).not.toContain("- **add**");
    // Swapped in place: what surrounded the old block surrounds the new one.
    expect(text).toBe(preamble + "\n" + block + "\n\nTrailing notes.\n");
    expect(contractBlockBody(text)).toBe(contractBody);

    const again = readOnly([agentsFile, root], () => codexEmitter.emit([add, audit], root));
    expect(again).toEqual({ written: [], removed: [], warnings: [] });
  });

  test("keeps a prompt the index block did not name, and its directory", () => {
    const { root, add, audit, promptsDir } = legacyRepo();
    legacyPrompt(root, "handmade", "Mine.");
    const res = codexEmitter.emit([add, audit], root);
    expect(res.removed.sort()).toEqual([".codex/prompts/add.md", ".codex/prompts/audit.md"]);
    expect(readdirSync(promptsDir)).toEqual(["handmade.md"]);
  });

  test("keeps a named prompt whose content is not the generated template, and says so", () => {
    const { root, add, audit, promptsDir } = legacyRepo();
    const edited = join(promptsDir, "audit.md");
    writeFileSync(edited, readFileSync(edited, "utf8").replace("---\n\n", "---\n\nMy own edit.\n"));
    const withKey = join(promptsDir, "add.md");
    writeFileSync(withKey, readFileSync(withKey, "utf8").replace("---\n", "---\nauthor: me\n"));
    const res = codexEmitter.emit([add, audit], root);
    // audit.md: only the frontmatter is checked. The old emitter rewrote the
    // body from SKILL.md on every sync, so an edit there never survived anyway.
    expect(res.removed).toEqual([".codex/prompts/audit.md"]);
    expect(existsSync(withKey)).toBe(true);
    expect(res.warnings).toEqual([
      '.codex/prompts/add.md is not the prompt brain-kit generated for "add"; left in place',
    ]);
  });

  test("a row naming a path outside .codex/prompts deletes nothing there", () => {
    const root = mkRepo();
    mkdirSync(join(root, "notes"), { recursive: true });
    const note = join(root, "notes", "keep.md");
    const noteText = `---\nname: "../../notes/keep"\ndescription: "x"\n---\n\nA real note.\n`;
    writeFileSync(note, noteText);
    mkdirSync(join(root, ".codex", "prompts"), { recursive: true });
    const agentsFile = join(root, "AGENTS.md");
    writeFileSync(
      agentsFile,
      renderIndexBlock([
        { name: "../../notes/keep", description: "x", dir: root, source: "local", frontmatter: {} },
      ]) + "\n",
    );

    const res = codexEmitter.emit([], root);
    expect(existsSync(note)).toBe(true);
    expect(readFileSync(note, "utf8")).toBe(noteText);
    expect(res.removed).not.toContain("notes/keep.md");
    expect(res.warnings?.[0]).toContain("does not name a skill unambiguously");
  });

  test("a row whose name the old renderer could not delimit keeps a hand-written prompt", () => {
    const root = mkRepo();
    const agentsFile = join(root, "AGENTS.md");
    // The old renderer wrote this row for a skill named `review** — notes`.
    writeFileSync(
      agentsFile,
      renderIndexBlock([
        {
          name: "review** — notes",
          description: "desc",
          dir: root,
          source: "local",
          frontmatter: {},
        },
      ]) + "\n",
    );
    mkdirSync(join(root, ".codex", "prompts"), { recursive: true });
    const handwritten = join(root, ".codex", "prompts", "review.md");
    writeFileSync(handwritten, "My own review prompt.\n");
    const generated = legacyPrompt(root, "review** — notes", "desc");

    const res = codexEmitter.emit([], root);
    expect(existsSync(handwritten)).toBe(true);
    expect(readFileSync(handwritten, "utf8")).toBe("My own review prompt.\n");
    expect(existsSync(generated)).toBe(true);
    expect(res.removed).toEqual([]);
    expect(res.warnings).toEqual([
      '.codex/prompts/review.md is not the prompt brain-kit generated for "review"; left in place',
    ]);
  });

  test("a symlinked prompt, or a symlinked prompts directory, is not followed", () => {
    const { root, add, audit, promptsDir } = legacyRepo();
    const outside = mkRepo();
    const target = legacyPrompt(outside, "audit", "Report hygiene issues.");
    rmSync(join(promptsDir, "audit.md"));
    symlinkSync(target, join(promptsDir, "audit.md"));
    const res = codexEmitter.emit([add, audit], root);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(promptsDir) ? readdirSync(promptsDir) : []).toEqual(["audit.md"]);
    expect(lstatSync(join(promptsDir, "audit.md")).isSymbolicLink()).toBe(true);
    expect(res.removed).toEqual([".codex/prompts/add.md"]);

    const second = legacyRepo();
    const elsewhere = join(mkRepo(), "prompts");
    renameSync(second.promptsDir, elsewhere);
    symlinkSync(elsewhere, second.promptsDir);
    const res2 = codexEmitter.emit([second.add, second.audit], second.root);
    expect(readdirSync(elsewhere).sort()).toEqual(["add.md", "audit.md"]);
    expect(res2.removed).toEqual([]);
    expect(res2.warnings).toEqual([
      "`.codex/prompts` is not a plain directory; left its prompts in place",
    ]);
  });

  test("a failed deletion keeps the index block, and the next sync finishes the job", () => {
    const { root, add, audit, agentsFile, promptsDir } = legacyRepo();
    const before = readFileSync(agentsFile, "utf8");
    const res = readOnly([promptsDir], () => codexEmitter.emit([add, audit], root));
    expect(res.written).toEqual([]);
    expect(res.warnings?.join("\n")).toContain("kept the old index block so the next sync retries");
    expect(readFileSync(agentsFile, "utf8")).toBe(before);

    const retry = codexEmitter.emit([add, audit], root);
    expect(retry.removed).toContain(".codex/prompts/audit.md");
    expect(existsSync(join(root, ".codex"))).toBe(false);
    expect(readFileSync(agentsFile, "utf8")).not.toContain(INDEX_START);
  });

  /** Run `fn` with `path` at `mode`, restoring 0755 afterwards. */
  function withMode<T>(path: string, mode: number, fn: () => T): T {
    chmodSync(path, mode);
    try {
      return fn();
    } finally {
      chmodSync(path, 0o755);
    }
  }

  test("a prompt that cannot be looked at keeps the index block, and the next sync finishes the job", () => {
    const { root, add, audit, agentsFile, promptsDir } = legacyRepo();
    const before = readFileSync(agentsFile, "utf8");
    const res = withMode(promptsDir, 0o644, () => {
      // No search permission: the OS refuses to say whether add.md exists.
      expect(() => lstatSync(join(promptsDir, "add.md"))).toThrow();
      return codexEmitter.emit([add, audit], root);
    });
    expect(res.written).toEqual([]);
    expect(res.warnings?.join("\n")).toContain("could not inspect .codex/prompts/add.md");
    expect(readFileSync(agentsFile, "utf8")).toBe(before);

    const retry = codexEmitter.emit([add, audit], root);
    expect(retry.removed).toEqual([
      ".codex/prompts/add.md",
      ".codex/prompts/audit.md",
      ".codex/prompts",
      ".codex",
    ]);
    expect(readFileSync(agentsFile, "utf8")).not.toContain(INDEX_START);
  });

  test("a .codex that cannot be looked into keeps the index block", () => {
    const { root, add, audit, agentsFile } = legacyRepo();
    const before = readFileSync(agentsFile, "utf8");
    const res = withMode(join(root, ".codex"), 0o644, () => codexEmitter.emit([add, audit], root));
    expect(res.warnings?.join("\n")).toContain("could not inspect .codex/prompts");
    expect(readFileSync(agentsFile, "utf8")).toBe(before);
    expect(codexEmitter.emit([add, audit], root).removed).toContain(".codex");
  });

  test("a directory that cannot be removed keeps the index block, and the next sync finishes the job", () => {
    const { root, add, audit, agentsFile } = legacyRepo();
    const codexDir = join(root, ".codex");
    const before = readFileSync(agentsFile, "utf8");
    const res = withMode(codexDir, 0o555, () => {
      expect(() => writeFileSync(join(codexDir, ".write-probe"), "")).toThrow();
      return codexEmitter.emit([add, audit], root);
    });
    expect(res.removed).toEqual([".codex/prompts/add.md", ".codex/prompts/audit.md"]);
    expect(res.warnings?.join("\n")).toContain("could not remove .codex/prompts");
    expect(readFileSync(agentsFile, "utf8")).toBe(before);

    const retry = codexEmitter.emit([add, audit], root);
    expect(retry.removed).toEqual([".codex/prompts", ".codex"]);
    expect(readFileSync(agentsFile, "utf8")).not.toContain(INDEX_START);
  });

  test("a .codex whose prompts directory is already gone is removed too", () => {
    const root = mkRepo();
    writeFileSync(join(root, "AGENTS.md"), renderIndexBlock([]) + "\n");
    mkdirSync(join(root, ".codex"));
    expect(codexEmitter.emit([], root).removed).toEqual([".codex"]);
    expect(existsSync(join(root, ".codex"))).toBe(false);
  });

  test("empty legacy directories go even when there was nothing to delete", () => {
    const root = mkRepo();
    writeFileSync(join(root, "AGENTS.md"), renderIndexBlock([]) + "\n");
    mkdirSync(join(root, ".codex", "prompts"), { recursive: true });
    const res = codexEmitter.emit([], root);
    expect(res.removed).toEqual([".codex/prompts", ".codex"]);
    expect(existsSync(join(root, ".codex"))).toBe(false);
  });

  test("drops an index block left beside an existing contract block, and only its span", () => {
    const root = mkRepo();
    const add = skill(root, "add", "Capture a note.");
    const text = `# Top\n\n${block}\n\nMiddle.\n\n${renderIndexBlock([add])}\n\nBottom.\n`;
    writeFileSync(join(root, "AGENTS.md"), text);

    const res = codexEmitter.emit([add], root);
    expect(res.written).toEqual(["AGENTS.md"]);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(
      `# Top\n\n${block}\n\nMiddle.\n\n\n\nBottom.\n`,
    );
  });
});

describe("syncSkills surfaces an emitter's warnings", () => {
  test("a malformed AGENTS.md reaches SyncResult.warnings, prefixed with the agent", () => {
    const root = mkRepo();
    writeFileSync(join(root, "AGENTS.md"), `${CONTRACT_START}\nno end\n`);
    const res = syncSkills(
      { root, modules: [] },
      { emitters: [codexEmitter], coreSkillsDir: join(root, "none") },
    );
    const prefix = "codex emitter: AGENTS.md has 1 start and 0 end marker(s)";
    expect(res.warnings.map((w) => w.slice(0, prefix.length))).toContain(prefix);
    expect(res.emitters).toEqual([{ agent: "codex", written: [], removed: [] }]);
  });
});

describe("geminiEmitter GEMINI.md contract", () => {
  for (const initial of [undefined, "", " \r\n\t", "# Rules\nKeep this text.", "# Rules\r\n\r\n"]) {
    test(`embeds the installed contract with zero skills, preserving ${JSON.stringify(initial)}`, () => {
      const root = mkRepo();
      const file = join(root, "GEMINI.md");
      if (initial !== undefined) writeFileSync(file, initial);
      const res = geminiEmitter.emit([], root);
      const text = readFileSync(file, "utf8");
      expect(text).toContain(contractBody);
      expect(contractBody).toContain(
        "Markdown files are the source of truth. brain.db is a disposable index.",
      );
      expect(text).toBe(
        (initial ?? "") + (initial ? (initial.endsWith("\n") ? "\n" : "\n\n") : "") + block + "\n",
      );
      expect(res.written).toEqual(["GEMINI.md"]);
      expect(text.split(CONTRACT_START)).toHaveLength(2);
      expect(text).not.toContain(INDEX_START);
      const before = readFileSync(file);
      const again = readOnly([file, root], () => geminiEmitter.emit([], root));
      expect(again).toEqual({ written: [], removed: [], warnings: [] });
      expect(readFileSync(file).equals(before)).toBe(true);
    });
  }

  const prefix = "# Rules\r\n\r\nKeep spaces.  \r\n";
  const middle = "\r\n  User text between regions.\r\n\r\n";
  const suffix = "\r\n\r\nLast rule, no final newline.  ";
  const stale = `${CONTRACT_START}\nold contract\n${CONTRACT_END}`;

  for (const arrangement of ["old", "new", "old-new", "new-old"] as const) {
    test(`${arrangement}: migration preserves every outside byte and writes one current contract`, () => {
      const root = mkRepo();
      const add = skill(root, "add", "Capture a note.");
      const index = renderIndexBlock([add]);
      const file = join(root, "GEMINI.md");
      const regions = {
        old: index,
        new: stale,
        "old-new": index + middle + stale,
        "new-old": stale + middle + index,
      };
      writeFileSync(file, prefix + regions[arrangement] + suffix);
      const prompt = legacyPrompt(root, "add", "Capture a note.");
      const promptBytes = readFileSync(prompt);
      const res = geminiEmitter.emit([add], root);
      const text = readFileSync(file, "utf8");
      const expectedRegion =
        arrangement === "old-new"
          ? middle + block
          : arrangement === "new-old"
            ? block + middle
            : block;
      expect(text.startsWith(prefix)).toBe(true);
      expect(text.endsWith(suffix)).toBe(true);
      expect(text).toBe(prefix + expectedRegion + suffix);
      expect(contractBlockBody(text)).toBe(contractBody);
      expect(text.split(CONTRACT_START)).toHaveLength(2);
      expect(text).not.toContain(INDEX_START);
      expect(text).not.toContain("Capture a note.");
      expect(res.written).toEqual(["GEMINI.md"]);
      expect(res.removed).toEqual([]);
      expect(readFileSync(prompt).equals(promptBytes)).toBe(true);
      expect(geminiEmitter.emit([add], root).written).toEqual([]);
    });
  }

  const badMarkers: [string, string][] = [
    ["orphan contract start", CONTRACT_START],
    ["orphan contract end", CONTRACT_END],
    ["reversed contract", `${CONTRACT_END}\n${CONTRACT_START}`],
    ["duplicate contract", stale + "\n" + stale],
    ["orphan index start", INDEX_START],
    ["orphan index end", INDEX_END],
    ["reversed index", `${INDEX_END}\n${INDEX_START}`],
    ["duplicate index", `${INDEX_START}\n${INDEX_END}\n${INDEX_START}\n${INDEX_END}`],
    ["crossed blocks", `${CONTRACT_START}\n${INDEX_START}\n${CONTRACT_END}\n${INDEX_END}`],
    ["index inside contract", `${CONTRACT_START}\n${INDEX_START}\n${INDEX_END}\n${CONTRACT_END}`],
    ["contract inside index", `${INDEX_START}\n${CONTRACT_START}\n${CONTRACT_END}\n${INDEX_END}`],
  ];
  for (const [name, markers] of badMarkers) {
    test(`${name}: two attempts leave the file byte-identical and warn`, () => {
      const root = mkRepo();
      const file = join(root, "GEMINI.md");
      const text = prefix + markers + suffix;
      writeFileSync(file, text);
      for (let run = 0; run < 2; run++) {
        const res = geminiEmitter.emit([], root);
        expect(readFileSync(file, "utf8")).toBe(text);
        expect(res.written).toEqual([]);
        expect(res.warnings?.join(" ")).toContain("GEMINI.md");
        expect(res.warnings?.join(" ")).toContain("fix the markers by hand");
      }
    });
  }

  test("syncSkills reports malformed Gemini markers with the emitter prefix", () => {
    const root = mkRepo();
    const text = prefix + CONTRACT_START + suffix;
    writeFileSync(join(root, "GEMINI.md"), text);
    const res = syncSkills(
      { root, modules: [] },
      { emitters: [geminiEmitter], coreSkillsDir: join(root, "none") },
    );
    expect(readFileSync(join(root, "GEMINI.md"), "utf8")).toBe(text);
    const warning =
      "gemini emitter: GEMINI.md has 1 start and 0 end marker(s), expected one of each for the contract block;";
    expect(res.warnings.map((w) => w.slice(0, warning.length))).toContain(warning);
  });
});

/** An isolated installed source layout: upgrades/failures never mutate the real package. */
function installedGemini() {
  return installedEmitter("gemini", "GEMINI.md");
}

function installedEmitter(agent: "gemini" | "codex", target: string) {
  const root = mkRepo();
  const pkg = join(root, "package");
  const emitters = join(pkg, "src", "lib", "skills", "emitters");
  cpSync(join(dirname(CONTRACT_FILE), "src", "lib", "skills", "emitters"), emitters, {
    recursive: true,
  });
  // The codex emitter imports a workspace package; resolve it from the repository.
  symlinkSync(join(dirname(CONTRACT_FILE), "..", "..", "node_modules"), join(pkg, "node_modules"));
  const contract = join(pkg, "CONTRACT.md");
  writeFileSync(contract, contractBody);
  const repo = join(root, "brain");
  mkdirSync(repo);
  const file = join(repo, target);
  const emit = () => {
    const code = `import { ${agent}Emitter } from ${JSON.stringify(join(emitters, `${agent}.ts`))}; console.log(JSON.stringify(${agent}Emitter.emit([], ${JSON.stringify(repo)})));`;
    const child = Bun.spawnSync(["bun", "-e", code], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr));
    return JSON.parse(new TextDecoder().decode(child.stdout)) as {
      written: string[];
      removed: string[];
      warnings?: string[];
    };
  };
  return { contract, file, emit };
}

describe("Gemini installed contract refresh and read failure", () => {
  test("a package contract upgrade replaces the generated body and preserves outside text", () => {
    const { contract, file, emit } = installedGemini();
    const before = "# User rules\r\nKeep this.  \r\n";
    writeFileSync(file, before);
    emit();
    const upgraded = contractBody + "\n\n## Fixture upgrade\nKeep markdown authoritative.\n";
    writeFileSync(contract, upgraded);
    expect(emit().written).toEqual(["GEMINI.md"]);
    const text = readFileSync(file, "utf8");
    expect(text.slice(0, before.length)).toBe(before);
    expect(contractBlockBody(text)).toBe(upgraded.trim());
    expect(emit().written).toEqual([]);
  });

  for (const initial of [
    undefined,
    "# Rules\r\nKeep this text.  ",
    `${INDEX_START}\nold\n${INDEX_END}`,
  ]) {
    test(`missing installed contract preserves ${JSON.stringify(initial)} and reports the failed read`, () => {
      const { contract, file, emit } = installedGemini();
      if (initial !== undefined) writeFileSync(file, initial);
      rmSync(contract);
      const res = emit();
      if (initial === undefined) expect(existsSync(file)).toBe(false);
      else expect(readFileSync(file, "utf8")).toBe(initial);
      expect(res.written).toEqual([]);
      expect(res.warnings?.join(" ")).toContain("installed CONTRACT.md");
      expect(res.warnings?.join(" ")).toContain("left GEMINI.md unchanged");
    });
  }
});

describe("Codex installed contract read failure", () => {
  for (const initial of [
    undefined,
    "# Rules\r\nKeep this text.  ",
    `${INDEX_START}\nold\n${INDEX_END}`,
  ]) {
    test(`missing installed contract preserves ${JSON.stringify(initial)} and reports the failed read`, () => {
      const { contract, file, emit } = installedEmitter("codex", "AGENTS.md");
      if (initial !== undefined) writeFileSync(file, initial);
      rmSync(contract);
      const res = emit();
      if (initial === undefined) expect(existsSync(file)).toBe(false);
      else expect(readFileSync(file, "utf8")).toBe(initial);
      expect(res.written).toEqual([]);
      expect(res.removed).toEqual([]);
      expect(res.warnings?.join(" ")).toContain("installed CONTRACT.md");
      expect(res.warnings?.join(" ")).toContain("left AGENTS.md unchanged");
    });
  }
});
