/**
 * Failing-first regression tests for #5152:
 * `hygiene keep-copy`, `hygiene unkeep`, `hygiene media` (without `--dry-run`),
 * and `doctor --fix` must be classified as mutating in `cli/main.ts` so they
 * hit both the pre-dispatch uninitialized-directory guard and the read-only
 * mount refusal, while `hygiene media --dry-run` and plain `doctor` remain
 * non-mutating.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { cleanup, keylessEnv, runCli } from "./cli-harness";

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) cleanup(temps.pop()!);
});

function makeUninitializedDir(): string {
  // Inside tmpdir (outside the repo's git tree) with no brain.config.ts.
  const dir = mkdtempSync(join(tmpdir(), "odysseus-uninit-"));
  temps.push(dir);
  return dir;
}

function makeReadOnlyCorpus(): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-ro-write-class-"));
  temps.push(dir);
  cpSync(resolve("packages/core/fixtures/corpus"), dir, { recursive: true });
  const config = join(dir, "brain.config.ts");
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace(
      '"@schlessera/brain"',
      JSON.stringify(resolve("packages/core/src/index.ts")),
    ),
  );
  return dir;
}

async function runInReadOnlyMount(root: string, ...args: string[]) {
  const cli = resolve("packages/core/src/cli/brain.ts");
  const child = Bun.spawn(
    [
      "bwrap",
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
      process.execPath,
      cli,
      ...args,
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        BRAIN_ROOT: root,
        GEMINI_API_KEY: "",
        GOOGLE_API_KEY: "",
        TYPESAFE_API_KEY: "",
        ANTHROPIC_API_KEY: "",
      },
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

describe("CLI pre-dispatch write classification (#5152)", () => {
  const mutatingCases: Array<[string, string[]]> = [
    [
      "hygiene keep-copy",
      [
        "hygiene",
        "keep-copy",
        "media-x-1234",
        "--expect-fingerprint",
        "deadbeef",
        "--copy",
        "notes/a.png",
        "--copy-sha256",
        "0000",
        "--journal",
        "j1",
        "--json",
      ],
    ],
    ["hygiene unkeep", ["hygiene", "unkeep", "media-x-1234", "--journal", "j1", "--json"]],
    [
      "hygiene media (apply)",
      [
        "hygiene",
        "media",
        "persist",
        "media-x-1234",
        "--expect-fingerprint",
        "deadbeef",
        "--expect-premise",
        "abcd",
        "--journal",
        "j1",
        "--json",
      ],
    ],
    ["doctor --fix", ["doctor", "--fix", "--json"]],
  ];

  test("refuses all four mutating forms pre-dispatch in an uninitialized directory", async () => {
    const dir = makeUninitializedDir();
    for (const [label, args] of mutatingCases) {
      const res = await runCli(dir, args, { ...keylessEnv(dir), BRAIN_ROOT: dir });
      expect(
        res.code,
        `${label}: expected exit 1, got ${res.code} (stdout=${res.stdout}, stderr=${res.stderr})`,
      ).toBe(1);
      expect(res.stderr, `${label}: expected uninitialized-directory refusal`).toContain(
        "refusing to modify an uninitialized directory",
      );
    }
  }, 60_000);

  test("refuses all four mutating forms pre-dispatch on a read-only mount", async () => {
    const root = makeReadOnlyCorpus();
    const indexed = await runCli(root, ["index", "--force", "--json"]);
    expect(indexed.code, indexed.stderr).toBe(0);

    for (const [label, args] of mutatingCases) {
      const res = await runInReadOnlyMount(root, ...args);
      expect(
        res.exit,
        `${label}: expected exit 2, got ${res.exit} (stdout=${res.stdout}, stderr=${res.stderr})`,
      ).toBe(2);
      const parsed = JSON.parse(res.stdout) as { ok: boolean; error?: { code?: string } };
      expect(parsed.ok, label).toBe(false);
      expect(parsed.error?.code, label).toBe("read_only_brain");
    }
  }, 60_000);

  test("keeps hygiene media --dry-run and plain doctor non-mutating", async () => {
    const dir = makeUninitializedDir();
    const dryUninit = await runCli(
      dir,
      [
        "hygiene",
        "media",
        "persist",
        "media-x-1234",
        "--expect-fingerprint",
        "deadbeef",
        "--dry-run",
        "--json",
      ],
      { ...keylessEnv(dir), BRAIN_ROOT: dir },
    );
    expect(dryUninit.stderr).not.toContain("refusing to modify an uninitialized directory");

    const plainDoctorUninit = await runCli(dir, ["doctor", "--json"], {
      ...keylessEnv(dir),
      BRAIN_ROOT: dir,
    });
    expect(plainDoctorUninit.code, plainDoctorUninit.stderr).toBe(0);
    expect(plainDoctorUninit.stderr).not.toContain("refusing to modify an uninitialized directory");

    const root = makeReadOnlyCorpus();
    mkdirSync(join(root, ".brain-index"), { recursive: true });
    const indexed = await runCli(root, ["index", "--force", "--json"]);
    expect(indexed.code, indexed.stderr).toBe(0);

    const dryRo = await runInReadOnlyMount(
      root,
      "hygiene",
      "media",
      "persist",
      "media-x-1234",
      "--expect-fingerprint",
      "deadbeef",
      "--dry-run",
      "--json",
    );
    expect(dryRo.stdout).not.toContain('"read_only_brain"');

    const plainDoctorRo = await runInReadOnlyMount(root, "doctor", "--json");
    expect(plainDoctorRo.exit, plainDoctorRo.stderr).toBe(0);
    expect(plainDoctorRo.stdout).not.toContain('"read_only_brain"');
  }, 60_000);
});
