/**
 * One parsed write classification for both pre-dispatch guards (#1460, #4933).
 *
 * The bin used to decide whether an invocation writes from raw token
 * positions, while the command itself parses with `parseArgs`: flags may come
 * before the subcommand, and everything after `--` is a literal positional.
 * `brain hygiene --json -- reconcile` therefore reconciled, and wrote, in a
 * directory with no brain.config. The read-only mount guard also skipped any
 * invocation carrying `--dry-run`, including the many writers that ignore it,
 * so `brain index --dry-run` reached SQLite on a read-only brain and lost the
 * structured refusal.
 *
 * Every case here runs the real `brain` CLI. The uninitialized fixtures hold
 * one Odysseus note and no brain.config; each refusal must leave the whole
 * tree, index and logs included, byte-for-byte unchanged. The read-only cases
 * bind an indexed Odysseus corpus read-only, as a hosted worker sees it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { WRITE_INTENT, writesBrain } from "../src/cli/write-intent";
import { cleanup, keylessEnv, runCli } from "./cli-harness";

const NO_CONFIG = "refusing to modify an uninitialized directory";
const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) cleanup(temps.pop()!);
});

/** A directory with one Odysseus note and no brain.config, outside any git tree. */
function uninitialized(): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-uninit-intent-"));
  temps.push(dir);
  writeFileSync(join(dir, "ithaca.md"), "# Ithaca\n\nOdysseus sights the island at dawn.\n");
  return dir;
}

/** Every entry under `root` with a content hash per file. */
function tree(root: string, dir = root, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const rel = path.slice(root.length + 1);
    if (lstatSync(path).isDirectory()) {
      out[`${rel}/`] = "dir";
      tree(root, path, out);
    } else {
      out[rel] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  }
  return out;
}

async function inUninitialized(args: string[]) {
  const dir = uninitialized();
  const before = tree(dir);
  const result = await runCli(dir, args, { ...keylessEnv(dir), BRAIN_ROOT: dir });
  return { ...result, unchanged: JSON.stringify(tree(dir)) === JSON.stringify(before) };
}

/** The fixture corpus, configured against this checkout, indexed while writable. */
async function indexedCorpus(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-ro-intent-"));
  cpSync(resolve("packages/core/fixtures/corpus"), dir, { recursive: true });
  const config = join(dir, "brain.config.ts");
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace(
      '"@schlessera/brain"',
      JSON.stringify(resolve("packages/core/src/index.ts")),
    ),
  );
  const indexed = await runCli(dir, ["index", "--force", "--json"], {
    ...keylessEnv(dir),
    BRAIN_ROOT: dir,
  });
  expect(indexed.code, indexed.stderr).toBe(0);
  return dir;
}

/** Resolved from this process's PATH: the keyless child environment narrows PATH to the test's own tools. */
const BWRAP = Bun.which("bwrap") ?? "bwrap";

/**
 * The real CLI with the brain bound read-only, network unshared. With
 * `writableIndex`, `.brain-index/` is bound writable on top, as in a
 * provider-restricted turn whose private index is its own mount (#1668).
 */
async function readOnly(root: string, args: string[], writableIndex = false) {
  const index = join(root, ".brain-index");
  const child = Bun.spawn(
    [
      BWRAP,
      "--unshare-net",
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--ro-bind",
      root,
      root,
      ...(writableIndex ? ["--bind", index, index] : []),
      process.execPath,
      resolve("packages/core/src/cli/brain.ts"),
      ...args,
    ],
    {
      cwd: process.cwd(),
      env: { ...keylessEnv(root), BRAIN_ROOT: root },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exit };
}

function refusedReadOnly(label: string, result: { stdout: string; stderr: string; exit: number }) {
  expect(result.exit, `${label}: exit (stdout=${result.stdout}, stderr=${result.stderr})`).toBe(2);
  let envelope: { ok?: boolean; error?: { code?: string } } = {};
  try {
    envelope = JSON.parse(result.stdout);
  } catch {
    /* not the envelope */
  }
  expect(
    envelope.error?.code,
    `READ_ONLY_REFUSAL ${label}: ${result.stdout} ${result.stderr}`,
  ).toBe("read_only_brain");
}

describe("uninitialized directory (#1460)", () => {
  const FP = ["--expect-fingerprint", "0123456789ab"];
  const refused: Array<[string, string[]]> = [
    // Flags before the subcommand.
    ["hygiene --json reconcile", ["hygiene", "--json", "reconcile"]],
    ["hygiene --json dismiss", ["hygiene", "--json", "dismiss", "fact-drift-ithaca-0000", ...FP]],
    [
      "hygiene --json snooze",
      ["hygiene", "--json", "snooze", "fact-drift-ithaca-0000", ...FP, "--until", "2026-07-20"],
    ],
    // Valid options before `--`, the positional subcommand after it.
    ["hygiene --json -- reconcile", ["hygiene", "--json", "--", "reconcile"]],
    [
      "hygiene <options> -- dismiss",
      ["hygiene", ...FP, "--json", "--", "dismiss", "fact-drift-ithaca-0000"],
    ],
    [
      "hygiene <options> -- snooze",
      [
        "hygiene",
        ...FP,
        "--until",
        "2026-07-20",
        "--json",
        "--",
        "snooze",
        "fact-drift-ithaca-0000",
      ],
    ],
    // The other raw-position rows of the old classifier.
    ["geo --json map", ["geo", "--json", "map"]],
    ["geo -- map", ["geo", "--json", "--", "map"]],
    ["config --json media", ["config", "--json", "media"]],
    // A literal after `--` is not a flag that disables the write.
    ["hygiene reconcile -- --dry-run", ["hygiene", "reconcile", "--json", "--", "--dry-run"]],
    ["registry -- --check", ["registry", "--json", "--", "--check"]],
    ["tags --apply -- --dry-run", ["tags", "--apply", "--json", "--", "--dry-run"]],
    // `next` is refused here in every form, as before: its dry run still builds an index.
    ["hygiene next --dry-run", ["hygiene", "next", "--dry-run", "--json"]],
  ];

  for (const [label, args] of refused) {
    test(`${label} refuses with the no-config diagnostic and leaves the tree unchanged`, async () => {
      const result = await inUninitialized(args);
      expect(
        result.unchanged,
        `TREE_UNCHANGED ${label}: exit ${result.code}, stderr=${result.stderr}`,
      ).toBe(true);
      expect(
        result.stderr,
        `NO_CONFIG_REFUSAL ${label}: exit ${result.code}, stdout=${result.stdout}`,
      ).toContain(NO_CONFIG);
      expect(result.code, label).toBe(1);
    }, 60_000);
  }

  const available: Array<[string, string[]]> = [
    ["hygiene reconcile --dry-run", ["hygiene", "reconcile", "--dry-run", "--json"]],
    ["registry --check", ["registry", "--check", "--json"]],
    ["plain geo", ["geo", "--json"]],
    ["skills lint", ["skills", "lint", "--json"]],
  ];
  for (const [label, args] of available) {
    test(`${label} stays available`, async () => {
      const result = await inUninitialized(args);
      expect(result.stderr, `STILL_AVAILABLE ${label}`).not.toContain(NO_CONFIG);
    }, 60_000);
  }
});

describe("read-only mount (#4933)", () => {
  let root = "";
  beforeAll(async () => {
    root = await indexedCorpus();
  }, 120_000);
  afterAll(() => {
    if (root) cleanup(root);
  });

  const writers: Array<[string, string[]]> = [
    ["process --all --dry-run", ["process", "--all", "--dry-run", "--json"]],
    ["index --dry-run", ["index", "--dry-run", "--json"]],
    ["add --dry-run", ["add", "Odysseus ties himself to the mast", "--dry-run", "--json"]],
    ["accept-mtime --dry-run", ["accept-mtime", "--dry-run", "--json"]],
    ["import --dry-run", ["import", "notes/loose-idea.md", "--dry-run", "--json"]],
    ["maintain --dry-run", ["maintain", "--dry-run", "--json"]],
    ["registry --dry-run", ["registry", "--dry-run", "--json"]],
    ["graph compute --dry-run", ["graph", "compute", "--dry-run", "--json"]],
    ["doctor --fix --dry-run", ["doctor", "--fix", "--dry-run", "--json"]],
    ["sync --dry-run", ["sync", "--dry-run", "--json"]],
    ["tags --apply -- --dry-run", ["tags", "--apply", "--json", "--", "--dry-run"]],
  ];
  for (const [label, args] of writers) {
    test(`${label} returns the structured refusal, exactly as without the flag`, async () => {
      refusedReadOnly(
        `${label} (without the flag)`,
        await readOnly(
          root,
          args.filter((arg) => arg !== "--dry-run"),
        ),
      );
      refusedReadOnly(label, await readOnly(root, args));
    }, 60_000);
  }

  const previews: Array<[string, string[]]> = [
    ["archive --dry-run", ["archive", "notes/loose-idea.md", "--dry-run", "--json"]],
    ["tags --apply --dry-run", ["tags", "--apply", "--dry-run", "--json"]],
  ];
  for (const [label, args] of previews) {
    test(`the genuine preview ${label} still runs`, async () => {
      const result = await readOnly(root, args);
      expect(result.stdout, `PREVIEW_NOT_REFUSED ${label}`).not.toContain("read_only_brain");
      expect(result.exit, `PREVIEW_RUNS ${label}: ${result.stderr}`).toBe(0);
    }, 60_000);
  }

  // The hygiene previews write no Markdown and refresh only the index, so
  // they run where the index is writable and the brain is not.
  const indexPreviews: Array<[string, string[]]> = [
    ["hygiene next --dry-run", ["hygiene", "next", "--dry-run", "--json"]],
    ["hygiene reconcile --dry-run", ["hygiene", "reconcile", "--dry-run", "--json"]],
  ];
  for (const [label, args] of indexPreviews) {
    test(`the index-only preview ${label} runs with a writable index under a read-only brain`, async () => {
      const result = await readOnly(root, args, true);
      expect(result.stdout, `INDEX_PREVIEW_NOT_REFUSED ${label}`).not.toContain("read_only_brain");
      expect(result.exit, `INDEX_PREVIEW_RUNS ${label}: ${result.stderr}`).toBe(0);
    }, 60_000);
  }
});

describe("the classification itself", () => {
  // The commands whose handler suppresses every write under --dry-run.
  const PREVIEWS = new Set(["archive", "config", "hygiene", "storage", "sync", "tags"]);

  test("--dry-run changes the answer only for a command with a real preview", () => {
    const forms: Record<string, string[]> = {
      config: ["media"],
      doctor: ["--fix"],
      geo: ["map"],
      graph: ["compute"],
      hygiene: ["reconcile"],
      skills: ["sync"],
      storage: ["pack"],
      sync: ["stash"],
      tags: ["--apply"],
    };
    for (const command of Object.keys(WRITE_INTENT)) {
      const args = forms[command] ?? [];
      expect(writesBrain(command, args), `WRITES ${command} ${args.join(" ")}`).toBe(true);
      expect(writesBrain(command, [...args, "--dry-run"]), `DRY_RUN ${command}`).toBe(
        !PREVIEWS.has(command),
      );
      // storage's own parser has no `--`: `storage pack -- --dry-run` is its usage error, not a write.
      if (command !== "storage")
        expect(
          writesBrain(command, [...args, "--", "--dry-run"]),
          `LITERAL_DRY_RUN ${command}`,
        ).toBe(true);
    }
  });

  test("hygiene next is a preview under --dry-run, like reconcile", () => {
    expect(writesBrain("hygiene", ["next"]), "NEXT_WRITES").toBe(true);
    expect(
      writesBrain("hygiene", ["next", "--finding", "fact-drift-ithaca-0000", "--dry-run"]),
      "NEXT_DRY_RUN_PREVIEW",
    ).toBe(false);
    expect(writesBrain("hygiene", ["next", "--", "--dry-run"]), "NEXT_LITERAL_DRY_RUN").toBe(true);
  });
});
