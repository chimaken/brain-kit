/**
 * The gate checks every listed JavaScript and TypeScript file outside its
 * named exclusions (#5233). Use the pinned formatter to test selection,
 * diagnostics and writes.
 */
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
  batches,
  OXFMT_EXCLUSIONS,
  oxfmtFiles,
  type PublicationHooks,
  runOxfmt,
} from "../checks/check-oxfmt";
import { git } from "../lib/git";
import { listTree, withSourceCache } from "../lib/source";

const ROOT = resolve(import.meta.dir, "../..");
const OXFMT_BIN = join(ROOT, "node_modules/.bin/oxfmt");
const EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function fixtureRepo({ gitTree = true } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-oxfmt-gate-"));
  dirs.push(dir);
  const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  if (gitTree) git(dir, ["init", "-q"], { env });
  writeFileSync(join(dir, ".oxfmtrc.json"), readFileSync(join(ROOT, ".oxfmtrc.json"), "utf8"));
  mkdirSync(join(dir, "packages/core/src"), { recursive: true });
  return dir;
}

test("oxfmtFiles enrolls every listed JS/TS file outside its named exclusions", () => {
  const excluded = OXFMT_EXCLUSIONS.map((entry) => new Bun.Glob(entry.pattern));
  const inScope = (file: string): boolean =>
    EXTENSIONS.includes(extname(file)) && !excluded.some((glob) => glob.match(file));
  const expected = listTree(ROOT, { includeLinks: inScope }).filter(inScope);
  expect(oxfmtFiles(ROOT), "ALL_LISTED_JS_TS_FILES_ENROLLED").toEqual(expected);
});

test("each named exclusion explains why the gate leaves it alone", () => {
  for (const entry of OXFMT_EXCLUSIONS) {
    expect(entry.reason.length, entry.pattern).toBeGreaterThan(20);
  }
});

test("extensionless dotfiles are left alone and dot-prefixed sources are checked", () => {
  const dir = fixtureRepo();
  const base = "packages/core/src";
  const clean = `${base}/odysseus.ts`;
  const dotfiles = [`${base}/.js`, `${base}/.ts`];
  const unformatted = "const   port='Ithaca';\n";
  writeFileSync(join(dir, clean), 'const port = "Ithaca";\n');
  for (const file of dotfiles) writeFileSync(join(dir, file), unformatted);
  git(dir, ["add", "--", clean, ...dotfiles]);

  expect(oxfmtFiles(dir), "EXTENSIONLESS_DOTFILES_EXCLUDED").toEqual([clean]);
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] })).toBe(0);

  const hidden = `${base}/.odysseus.ts`;
  writeFileSync(join(dir, hidden), unformatted);
  git(dir, ["add", "--", hidden]);

  expect(oxfmtFiles(dir), "HIDDEN_TYPESCRIPT_INCLUDED").toEqual([hidden, clean]);
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "HIDDEN_TYPESCRIPT_CHECKED").toBe(1);
});

test("oxfmt checks and formats listed JS/TS sources even when a local formatter ignore file matches", () => {
  const dir = fixtureRepo();
  const sources = ["odysseus.ts", ...EXTENSIONS.map((ext) => `packages/core/src/odysseus${ext}`)];
  const clean = "packages/core/src/ithaca.ts";
  const excludedFiles = ["dist", "fixtures", "node_modules"].map((directory) => {
    const subdir = `packages/core/src/${directory}`;
    mkdirSync(join(dir, subdir));
    return `${subdir}/odysseus.ts`;
  });
  const markdown = "packages/core/src/odysseus.md";
  const markdownContent = "# Ithaca   \n";
  const input = "const   voyage=(a,b)=>{const sum=a+b;return {sum,island:'Ithaca'};}\n";
  for (const file of [...sources, ...excludedFiles]) writeFileSync(join(dir, file), input);
  writeFileSync(join(dir, clean), 'export const island = "Ithaca";\n');
  writeFileSync(join(dir, markdown), markdownContent);
  git(dir, ["add", "--force", "--", ...sources, ...excludedFiles, clean, markdown]);
  writeFileSync(join(dir, ".prettierignore"), "packages/core/src/odysseus.*\n");

  expect(oxfmtFiles(dir), "ONLY_ENROLLED_JS_TS_SOURCES").toEqual([clean, ...sources].sort());
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "UNFORMATTED_IN_SCOPE_FAILS").toBe(1);
  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] }), "WRITE_CONVERGES").toBe(0);
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "FORMATTED_IN_SCOPE_PASSES").toBe(0);
  for (const file of sources) {
    expect(readFileSync(join(dir, file), "utf8"), `SOURCE_REFORMATTED ${file}`).not.toBe(input);
  }
  for (const file of excludedFiles) {
    expect(listTree(dir)).toContain(file);
    expect(readFileSync(join(dir, file), "utf8"), `OUTSIDE_FILE_UNTOUCHED ${file}`).toBe(input);
  }
  expect(readFileSync(join(dir, markdown), "utf8"), "MARKDOWN_UNTOUCHED").toBe(markdownContent);
});

test("oxfmt gate refuses an empty scope instead of passing silently", () => {
  const dir = fixtureRepo();
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN], scope: [] }), "EMPTY_SCOPE_REFUSED").toBe(1);
});

test.each(["file", "directory"] as const)(
  "a %s symlink leaves an excluded formatter fixture intact",
  (kind) => {
    const dir = fixtureRepo();
    const base = "packages/core/src";
    const fixture = `${base}/fixtures/odysseus.ts`;
    const source = kind === "file" ? `${base}/odysseus.ts` : `${base}/redirect/odysseus.ts`;
    const input = "export const   port='Ithaca';\n";
    mkdirSync(join(dir, base, "fixtures"));
    writeFileSync(join(dir, fixture), input);
    const safe = `${base}/ithaca.ts`;
    writeFileSync(join(dir, safe), input);
    git(dir, ["add", "--", safe]);
    if (kind === "file") {
      symlinkSync("./fixtures/odysseus.ts", join(dir, source), "file");
      git(dir, ["add", "--force", "--", source, fixture]);
    } else {
      const redirect = join(dir, base, "redirect");
      mkdirSync(redirect);
      writeFileSync(join(dir, source), input);
      git(dir, ["add", "--force", "--", source, fixture]);
      rmSync(redirect, { recursive: true });
      symlinkSync("./fixtures", redirect, "dir");
    }
    expect(oxfmtFiles(dir)).toEqual([safe, source].sort());
    const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
    const contents = readFileSync(join(dir, fixture), "utf8");
    expect({ status, contents }, "LINKED_EXCLUSION_STAYS_INTACT").toEqual({
      status: 1,
      contents: input,
    });
    expect(readFileSync(join(dir, safe), "utf8"), "SAFE_SOURCE_FORMATTED_NEXT_TO_EXCLUSION").toBe(
      'export const port = "Ithaca";\n',
    );
  },
);

test("formatting an in-scope target preserves its inode and symlink", () => {
  const dir = fixtureRepo();
  const source = "packages/core/src/ithaca.ts";
  const alias = "packages/core/src/odysseus.ts";
  writeFileSync(join(dir, source), "export const   port='Ithaca';\n");
  symlinkSync("./ithaca.ts", join(dir, alias), "file");
  git(dir, ["add", "--", source, alias]);

  const before = lstatSync(join(dir, source), { bigint: true });
  expect(oxfmtFiles(dir)).toEqual([source, alias]);
  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] })).toBe(0);
  expect(readFileSync(join(dir, source), "utf8")).toBe('export const port = "Ithaca";\n');
  expect(lstatSync(join(dir, source), { bigint: true }).ino, "SOURCE_INODE_PRESERVED").toBe(
    before.ino,
  );
  expect(lstatSync(join(dir, alias)).isSymbolicLink()).toBe(true);
});

test.each(["Git", "exported"] as const)(
  "%s tree reports a dangling enrolled symlink",
  async (kind) => {
    const gitTree = kind === "Git";
    const dir = fixtureRepo({ gitTree });
    const valid = "packages/core/src/ithaca.ts";
    const alias = "packages/core/src/odysseus.ts";
    writeFileSync(join(dir, valid), 'export const port = "Ithaca";\n');
    symlinkSync("./fixtures/odysseus.ts", join(dir, alias), "file");
    if (gitTree) git(dir, ["add", "--", valid, alias]);

    await withSourceCache(async () => {
      expect(listTree(dir)).not.toContain(alias);
      expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "DANGLING_ALIAS_REFUSED").toBe(1);
      expect(oxfmtFiles(dir)).toEqual([valid, alias]);
      expect(listTree(dir)).not.toContain(alias);
      expect(lstatSync(join(dir, alias)).isSymbolicLink()).toBe(true);
    });
  },
);

test("the formatter leaves files inside a substituted source directory untouched", () => {
  const dir = fixtureRepo();
  const source = "packages/core/src/odysseus.ts";
  writeFileSync(join(dir, source), "export const port = 'Ithaca';\n");
  git(dir, ["add", "--", source]);
  rmSync(join(dir, source));
  mkdirSync(join(dir, source));
  const data = join(dir, source, "ports.json");
  const input = '{ "port":"Ithaca" }\n';
  writeFileSync(data, input);
  const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
  expect({ status, contents: readFileSync(data, "utf8") }, "SOURCE_DIRECTORY_STAYS_INTACT").toEqual(
    {
      status: 1,
      contents: input,
    },
  );
});

test.each([
  ["unformatted", "export const   port='Ithaca';\n", 1],
  ["formatted", 'export const port = "Ithaca";\n', 0],
] as const)("%s hard-linked fixture stays intact", (_kind, input, expectedStatus) => {
  const dir = fixtureRepo();
  const base = "packages/core/src";
  const fixture = join(dir, base, "fixtures", "odysseus.ts");
  const source = join(dir, base, "odysseus.ts");
  const independent = join(dir, base, "troy.ts");
  mkdirSync(join(dir, base, "fixtures"));
  writeFileSync(fixture, input);
  writeFileSync(independent, "export const   port='Troy';\n");
  linkSync(fixture, source);
  git(dir, ["add", "--force", "--", source, fixture, independent]);

  const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
  expect(
    { status, contents: readFileSync(fixture, "utf8") },
    "HARD_LINKED_FIXTURE_STAYS_INTACT",
  ).toEqual({ status: expectedStatus, contents: input });
  expect(readFileSync(independent, "utf8")).toBe('export const port = "Troy";\n');
});

test.skipIf(process.platform !== "linux")("a bind-mounted fixture keeps its source bytes", () => {
  const dir = realpathSync(fixtureRepo());
  const source = join(dir, "packages/core/src/ithaca.ts");
  const independent = join(dir, "packages/core/src/troy.ts");
  const fixture = join(dir, "fixtures/odysseus.ts");
  const scratch = join(dir, "tmp");
  const receipt = join(scratch, "format.json");
  const input = "export const   port='Ithaca';\n";
  mkdirSync(dirname(fixture));
  mkdirSync(scratch);
  writeFileSync(join(dir, ".gitignore"), "/fixtures/\n/tmp/\n");
  writeFileSync(source, input);
  writeFileSync(independent, "export const   port='Troy';\n");
  writeFileSync(fixture, "");
  git(dir, ["add", "--", source, independent]);

  const probe = `
    import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
    import { runOxfmt } from ${JSON.stringify(pathToFileURL(join(ROOT, "scripts/checks/check-oxfmt.ts")).href)};
    const [root, source, fixture, receipt, formatter] = process.argv.slice(1);
    const original = lstatSync(source, { bigint: true });
    const mounted = lstatSync(fixture, { bigint: true });
    if (original.dev !== mounted.dev || original.ino !== mounted.ino ||
        mounted.nlink !== 1n || realpathSync(fixture) !== fixture) {
      throw new Error("The fixture must expose the same inode through a separate path");
    }
    const status = runOxfmt(root, "write", { binary: [formatter] });
    writeFileSync(receipt, JSON.stringify({ status, contents: readFileSync(fixture, "utf8") }));
  `;
  const run = Bun.spawnSync([
    "bwrap",
    "--unshare-user",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--bind",
    dir,
    dir,
    "--ro-bind",
    source,
    fixture,
    "--setenv",
    "TMPDIR",
    scratch,
    "--",
    process.execPath,
    "--no-env-file",
    "-e",
    probe,
    dir,
    source,
    fixture,
    receipt,
    OXFMT_BIN,
  ]);
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(receipt, "utf8")), "BIND_MOUNTED_FIXTURE_STAYS_INTACT").toEqual({
    status: 1,
    contents: input,
  });
  expect(readFileSync(source, "utf8")).toBe(input);
  expect(readFileSync(independent, "utf8")).toBe('export const port = "Troy";\n');
});

test.each(["directory", "alias"] as const)(
  "formatting refuses %s changes between passes",
  (kind) => {
    const dir = fixtureRepo();
    const base = "packages/core/src";
    const source = `${base}/odysseus.ts`;
    writeFileSync(join(dir, source), "export const   port='Ithaca';\n");
    git(dir, ["add", "--", source]);
    const replaced = kind === "alias" ? `${base}/ithaca.ts` : source;
    if (kind === "alias") {
      symlinkSync("./odysseus.ts", join(dir, replaced), "file");
      git(dir, ["add", "--", replaced]);
    }
    mkdirSync(join(dir, "fixtures"));
    const wrapper = join(dir, "fixtures/formatter.ts");
    const data = kind === "directory" ? `${source}/ports.json` : replaced;
    const input = kind === "directory" ? '{ "port":"Ithaca" }\n' : "export const   port='Troy';\n";
    writeFileSync(
      wrapper,
      `
    import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
    const args = process.argv.slice(2);
    const run = Bun.spawnSync([${JSON.stringify(OXFMT_BIN)}, ...args]);
    if (run.exitCode !== 0) process.exit(run.exitCode ?? 1);
    if (args[0] === "--write" && !existsSync(${JSON.stringify(join(dir, "fixtures/first-pass"))})) {
      writeFileSync(${JSON.stringify(join(dir, "fixtures/first-pass"))}, "");
      rmSync(${JSON.stringify(join(dir, replaced))});
      ${kind === "directory" ? `mkdirSync(${JSON.stringify(join(dir, replaced))});` : ""}
      writeFileSync(${JSON.stringify(join(dir, data))}, ${JSON.stringify(input)});
    }
  `,
    );
    const status = runOxfmt(dir, "write", { binary: [process.execPath, wrapper] });
    const contents = readFileSync(join(dir, data), "utf8");
    expect({ status, contents }, "REPLACEMENT_BETWEEN_PASSES_STAYS_INTACT").toEqual({
      status: 1,
      contents: input,
    });
  },
);

test("a directory substituted during formatting is untouched while another source is formatted", () => {
  const dir = fixtureRepo();
  const replaced = "packages/core/src/ithaca.ts";
  const safe = "packages/core/src/odysseus.ts";
  const data = `${replaced}/ports.json`;
  const input = '{ "port":"Ithaca" }\n';
  const rawSource = "export const   port='Ithaca';\n";
  for (const source of [replaced, safe]) writeFileSync(join(dir, source), rawSource);
  git(dir, ["add", "--", replaced, safe]);

  mkdirSync(join(dir, "fixtures"));
  const wrapper = join(dir, "fixtures/formatter.ts");
  writeFileSync(
    wrapper,
    `
      import { mkdirSync, rmSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args[0] === "--write") {
        rmSync(${JSON.stringify(join(dir, replaced))});
        mkdirSync(${JSON.stringify(join(dir, replaced))});
        writeFileSync(${JSON.stringify(join(dir, data))}, ${JSON.stringify(input)});
      }
      const result = Bun.spawnSync([${JSON.stringify(OXFMT_BIN)}, ...args]);
      process.exit(result.exitCode ?? 1);
    `,
  );

  const status = runOxfmt(dir, "write", { binary: [process.execPath, wrapper] });
  expect(
    { status, contents: readFileSync(join(dir, data), "utf8") },
    "IN_FLIGHT_DIRECTORY_STAYS_INTACT",
  ).toEqual({
    status: 1,
    contents: input,
  });
  expect(readFileSync(join(dir, safe), "utf8"), "UNAFFECTED_SOURCE_IS_FORMATTED").toBe(
    'export const port = "Ithaca";\n',
  );
  expect(
    runOxfmt(dir, "check", { binary: [OXFMT_BIN], scope: [safe] }),
    "UNAFFECTED_SOURCE_PASSES_CHECK",
  ).toBe(0);
});

test("a syntax error leaves the input intact and another source formatted", () => {
  const dir = fixtureRepo();
  const valid = "packages/core/src/ithaca.ts";
  const malformed = "packages/core/src/troy.ts";
  const invalidSource = "export const port = ;\n";
  writeFileSync(join(dir, valid), "export const   port='Ithaca';\n");
  writeFileSync(join(dir, malformed), invalidSource);
  git(dir, ["add", "--", valid, malformed]);

  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] }), "FORMATTER_ERROR_PRESERVED").toBe(2);
  expect(readFileSync(join(dir, malformed), "utf8"), "MALFORMED_SOURCE_INTACT").toBe(invalidSource);
  expect(readFileSync(join(dir, valid), "utf8"), "SAFE_SOURCE_FORMATTED_NEXT_TO_PARSE_ERROR").toBe(
    'export const port = "Ithaca";\n',
  );
});

test.each(["absolute", "relative"] as const)(
  "%s TMPDIR under an exclusion keeps enrolled sources",
  (kind) => {
    const dir = fixtureRepo();
    const file = "packages/core/src/ithaca.ts";
    const temporary = join(dir, "fixtures");
    mkdirSync(temporary);
    writeFileSync(join(dir, file), "export const   port='Ithaca';\n");
    git(dir, ["add", "--", file]);
    const module = pathToFileURL(join(ROOT, "scripts/checks/check-oxfmt.ts")).href;
    const source = `
    const { runOxfmt } = await import(${JSON.stringify(module)});
    const root = ${JSON.stringify(dir)};
    const binary = [${JSON.stringify(OXFMT_BIN)}];
    process.exit(runOxfmt(root, "write", { binary }) || runOxfmt(root, "check", { binary }));
  `;
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", source], {
      cwd: dir,
      env: { ...process.env, TMPDIR: kind === "absolute" ? temporary : "fixtures" },
    });

    expect(child.exitCode, "CHECKOUT_TMPDIR_STILL_FORMATS").toBe(0);
    expect(readFileSync(join(dir, file), "utf8")).toBe('export const port = "Ithaca";\n');
  },
);

test("writing respects the original file's write permissions", () => {
  const dir = fixtureRepo();
  const file = "packages/core/src/ithaca.ts";
  const path = join(dir, file);
  const input = "export const   port='Ithaca';\n";
  writeFileSync(path, input);
  git(dir, ["add", "--", file]);
  chmodSync(path, 0o444);
  const direct = Bun.spawnSync(
    [OXFMT_BIN, "--write", "--config", join(dir, ".oxfmtrc.json"), file],
    { cwd: dir },
  );
  expect([0, 2]).toContain(direct.exitCode);
  const expected = { success: direct.exitCode === 0, contents: readFileSync(path, "utf8") };

  chmodSync(path, 0o644);
  writeFileSync(path, input);
  chmodSync(path, 0o444);
  const success = runOxfmt(dir, "write", { binary: [OXFMT_BIN] }) === 0;
  expect(
    { success, contents: readFileSync(path, "utf8") },
    "ORIGINAL_WRITE_PERMISSION_RESPECTED",
  ).toEqual(expected);
  expect(lstatSync(path).mode & 0o777).toBe(0o444);
});

/** Run the write gate over one source with publication hooks, capturing its diagnostics. */
function publishWithHooks(
  dir: string,
  publication: PublicationHooks,
): { status: number; errors: string[] } {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...parts: unknown[]) => errors.push(parts.map(String).join(" "));
  try {
    return { status: runOxfmt(dir, "write", { binary: [OXFMT_BIN], publication }), errors };
  } finally {
    console.error = original;
  }
}

test("formatting preserves the source's inode, permissions and formatted output", () => {
  const dir = fixtureRepo();
  const file = "packages/core/src/ithaca.ts";
  const path = join(dir, file);
  writeFileSync(path, "export const   port='Ithaca';\n");
  chmodSync(path, 0o640);
  git(dir, ["add", "--", file]);
  const before = lstatSync(path, { bigint: true });
  const published: string[] = [];

  const { status } = publishWithHooks(dir, { checked: (target) => published.push(target) });
  const after = lstatSync(path, { bigint: true });
  expect(
    {
      status,
      published,
      contents: readFileSync(path, "utf8"),
      ino: after.ino,
      mode: after.mode & 0o777n,
    },
    "PUBLICATION_PRESERVES_METADATA",
  ).toEqual({
    status: 0,
    published: [realpathSync(path)],
    contents: 'export const port = "Ithaca";\n',
    ino: before.ino,
    mode: 0o640n,
  });
});

test("an in-place save before the pre-write checks is refused and kept", () => {
  const dir = fixtureRepo();
  const file = "packages/core/src/ithaca.ts";
  const path = join(dir, file);
  const saved = "export const   port='Ithaca, after the suitors';\n";
  writeFileSync(path, "export const   port='Ithaca';\n");
  git(dir, ["add", "--", file]);
  const before = lstatSync(path, { bigint: true });

  const { status, errors } = publishWithHooks(dir, {
    opened: (target) => writeFileSync(target, saved),
  });
  expect(
    {
      status,
      errors,
      contents: readFileSync(path, "utf8"),
      ino: lstatSync(path, { bigint: true }).ino,
    },
    "PRE_WRITE_EDIT_REFUSED",
  ).toEqual({
    status: 1,
    errors: [`check-oxfmt: ${file}: source changed during formatting`],
    contents: saved,
    ino: before.ino,
  });
});

test("a file-replacing save at the write keeps the replacement and fails", () => {
  const dir = fixtureRepo();
  const file = "packages/core/src/ithaca.ts";
  const path = join(dir, file);
  const saved = "export const   port='Ithaca, after the suitors';\n";
  writeFileSync(path, "export const   port='Ithaca';\n");
  git(dir, ["add", "--", file]);
  let replacement: bigint | undefined;

  const { status, errors } = publishWithHooks(dir, {
    checked: (target) => {
      // An editor's atomic save: write a temporary file, then rename it over the path.
      const temporary = `${target}.odysseus-save`;
      writeFileSync(temporary, saved);
      replacement = lstatSync(temporary, { bigint: true }).ino;
      renameSync(temporary, target);
    },
  });
  expect(
    {
      status,
      errors,
      contents: readFileSync(path, "utf8"),
      ino: lstatSync(path, { bigint: true }).ino,
    },
    "REPLACING_SAVE_PRESERVED",
  ).toEqual({
    status: 1,
    errors: [`check-oxfmt: ${file}: source changed during formatting`],
    contents: saved,
    ino: replacement!,
  });
});

test("aliases are checked using their own source extension", () => {
  const dir = fixtureRepo();
  const jsx = "packages/core/src/ithaca.tsx";
  const alias = "packages/core/src/odysseus.ts";
  const input = "export const port = <span>Ithaca</span>;\n";
  writeFileSync(join(dir, jsx), input);
  symlinkSync("./ithaca.tsx", join(dir, alias), "file");
  git(dir, ["add", "--", jsx, alias]);
  const binary = [OXFMT_BIN];

  expect(runOxfmt(dir, "check", { binary, scope: [jsx] })).toBe(0);
  expect(
    { check: runOxfmt(dir, "check", { binary }), write: runOxfmt(dir, "write", { binary }) },
    "ALIAS_EXTENSION_CHECKED",
  ).toEqual({ check: 2, write: 2 });
  expect(lstatSync(join(dir, alias)).isSymbolicLink()).toBe(true);
});

test("a target stays intact when its alias rejects the formatted bytes", () => {
  const dir = fixtureRepo();
  const target = "packages/core/src/ithaca.ts";
  const alias = "packages/core/src/odysseus.tsx";
  const independent = "packages/core/src/troy.ts";
  const generic = "export const identity = <T,>(arg: T) => arg;\n";
  writeFileSync(join(dir, target), generic);
  writeFileSync(join(dir, independent), "export const   port='Troy';\n");
  symlinkSync("./ithaca.ts", join(dir, alias), "file");
  git(dir, ["add", "--", target, alias, independent]);

  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] }), "FORMATTER_REFUSES_INVALID_ALIAS").toBe(
    2,
  );
  expect(readFileSync(join(dir, target), "utf8"), "REJECTED_ALIAS_TARGET_INTACT").toBe(generic);
  expect(readFileSync(join(dir, independent), "utf8"), "INDEPENDENT_TARGET_FORMATTED").toBe(
    'export const port = "Troy";\n',
  );
});

test.each(["docs", "packages/core/src"])(
  "a missing child under %s leaves other sources checkable",
  (parent) => {
    const dir = fixtureRepo();
    const source = "packages/core/src/ithaca.ts";
    const removedParent = join(parent, "voyage");
    const old = join(removedParent, "port.ts");
    mkdirSync(join(dir, removedParent), { recursive: true });
    writeFileSync(join(dir, old), 'export const port = "Troy";\n');
    writeFileSync(join(dir, source), 'export const port = "Ithaca";\n');
    git(dir, ["add", "--", old, source]);
    rmSync(join(dir, removedParent), { recursive: true });
    writeFileSync(join(dir, removedParent), "Ithaca\n");

    expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "MISSING_CHILD_SCOPED").toBe(0);
    expect(oxfmtFiles(dir)).toEqual([source]);
  },
);

test.each([
  ["tracked", "src"],
  ["ignored", "src"],
  ["ignored", "dist"],
] as const)("%s fixture file alias under %s protects its enrolled target", (kind, directory) => {
  const dir = fixtureRepo();
  const base = "packages/core/src";
  const target = `${base}/ithaca.ts`;
  const fixtures = `packages/core/${directory}/fixtures`;
  const alias = `${fixtures}/odysseus.tsx`;
  const independent = `${base}/troy.ts`;
  const generic = "export const identity = <T,>(arg: T) => arg;\n";
  mkdirSync(join(dir, fixtures), { recursive: true });
  writeFileSync(join(dir, target), generic);
  writeFileSync(join(dir, independent), "export const   port='Troy';\n");
  symlinkSync(relative(fixtures, target), join(dir, alias), "file");
  if (kind === "ignored") {
    writeFileSync(join(dir, ".gitignore"), `/${fixtures}/\n`);
    git(dir, ["add", "--", target, independent]);
    expect(git(dir, ["check-ignore", "--", alias], { trim: true })).toBe(alias);
  } else {
    git(dir, ["add", "--force", "--", target, alias, independent]);
  }

  const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
  expect(
    { status, contents: readFileSync(join(dir, alias), "utf8") },
    "EXCLUDED_FIXTURE_ALIAS_INTACT",
  ).toEqual({ status: 1, contents: generic });
  expect(readFileSync(join(dir, independent), "utf8")).toBe('export const port = "Troy";\n');
});

test.each([
  ["tracked", "src"],
  ["ignored", "src"],
  ["ignored", "node_modules"],
  ["exported", "src"],
] as const)(
  "%s fixture directory alias under %s protects its enrolled descendants",
  (kind, location) => {
    const gitTree = kind !== "exported";
    const dir = fixtureRepo({ gitTree });
    const base = "packages/core/src";
    const directory = `${base}/voyage`;
    const target = `${directory}/ithaca.ts`;
    const alias = `packages/core/${location}/fixtures`;
    const independent = `${base}/troy.ts`;
    const input = "export const   port='Ithaca';\n";
    mkdirSync(join(dir, directory));
    mkdirSync(join(dir, dirname(alias)), { recursive: true });
    writeFileSync(join(dir, target), input);
    writeFileSync(join(dir, independent), "export const   port='Troy';\n");
    symlinkSync(relative(dirname(alias), directory), join(dir, alias), "dir");
    if (kind === "ignored") {
      writeFileSync(join(dir, ".gitignore"), `/${alias}\n`);
      git(dir, ["add", "--", target, independent]);
      expect(git(dir, ["check-ignore", "--", alias], { trim: true })).toBe(alias);
    } else if (gitTree) {
      git(dir, ["add", "--force", "--", target, alias, independent]);
    }

    const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
    expect(
      { status, contents: readFileSync(join(dir, alias, "ithaca.ts"), "utf8") },
      "EXCLUDED_DIRECTORY_ALIAS_INTACT",
    ).toEqual({ status: 1, contents: input });
    expect(readFileSync(join(dir, independent), "utf8")).toBe('export const port = "Troy";\n');
  },
);

test("a fixture directory alias protects a source linked through its ignored target", () => {
  const dir = fixtureRepo();
  const base = "packages/core/src";
  const target = `${base}/ithaca.ts`;
  const independent = `${base}/troy.ts`;
  const fixtures = "packages/core/fixtures";
  const voyage = "odyssey/voyage";
  const harbor = "odyssey/harbor";
  const input = "export const   port='Ithaca';\n";
  mkdirSync(join(dir, voyage), { recursive: true });
  mkdirSync(join(dir, harbor));
  writeFileSync(join(dir, ".gitignore"), "/odyssey/\n");
  writeFileSync(join(dir, target), input);
  writeFileSync(join(dir, independent), "export const   port='Troy';\n");
  symlinkSync(relative(dirname(fixtures), voyage), join(dir, fixtures), "dir");
  symlinkSync("../harbor", join(dir, voyage, "harbor"), "dir");
  symlinkSync("../voyage", join(dir, harbor, "voyage"), "dir");
  symlinkSync(relative(harbor, target), join(dir, harbor, "ithaca.ts"), "file");
  git(dir, ["add", "--", target, independent, fixtures]);

  const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
  expect(
    { status, contents: readFileSync(join(dir, fixtures, "harbor/ithaca.ts"), "utf8") },
    "INDIRECT_FIXTURE_ALIAS_INTACT",
  ).toEqual({ status: 1, contents: input });
  expect(readFileSync(join(dir, independent), "utf8")).toBe('export const port = "Troy";\n');
});

test("Git metadata inside a fixture tree protects its linked source", () => {
  const dir = fixtureRepo();
  const source = "packages/core/src/ithaca.ts";
  const independent = "packages/core/src/troy.ts";
  const fixture = "packages/core/fixtures/odyssey/.git/hooks/ithaca.ts";
  const input = "export const   port='Ithaca';\n";
  mkdirSync(join(dir, dirname(fixture)), { recursive: true });
  writeFileSync(join(dir, source), input);
  writeFileSync(join(dir, independent), "export const   port='Troy';\n");
  symlinkSync(relative(dirname(fixture), source), join(dir, fixture), "file");
  git(dir, ["add", "--", source, independent]);

  const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
  expect(
    { status, contents: readFileSync(join(dir, fixture), "utf8") },
    "FIXTURE_GIT_METADATA_LINK_INTACT",
  ).toEqual({ status: 1, contents: input });
  expect(readFileSync(join(dir, independent), "utf8")).toBe('export const port = "Troy";\n');
});

test.each(["Git", "exported"] as const)(
  "%s checkouts format sources with installed workspace links",
  (kind) => {
    const dir = fixtureRepo({ gitTree: kind === "Git" });
    const workspace = "packages/core";
    const source = `${workspace}/src/ithaca.ts`;
    const dependency = "node_modules/@schlessera/brain";
    mkdirSync(join(dir, dirname(dependency)), { recursive: true });
    writeFileSync(join(dir, source), "export const   port='Ithaca';\n");
    symlinkSync(relative(dirname(dependency), workspace), join(dir, dependency), "dir");
    if (kind === "Git") {
      writeFileSync(join(dir, ".gitignore"), "/node_modules/\n");
      git(dir, ["add", "--", source]);
    }

    expect(
      runOxfmt(dir, "write", { binary: [OXFMT_BIN] }),
      "WORKSPACE_DEPENDENCY_LINK_FORMATS",
    ).toBe(0);
    expect(readFileSync(join(dir, dependency, "src/ithaca.ts"), "utf8")).toBe(
      'export const port = "Ithaca";\n',
    );
  },
);

test("a tracked dependency link protects its workspace sources", () => {
  const dir = fixtureRepo();
  const workspace = "packages/core";
  const source = `${workspace}/src/ithaca.ts`;
  const independent = "packages/geo/src/troy.ts";
  const dependency = "node_modules/odysseus";
  const input = "export const   port='Ithaca';\n";
  mkdirSync(join(dir, dirname(dependency)), { recursive: true });
  mkdirSync(join(dir, dirname(independent)), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "/node_modules/\n");
  writeFileSync(join(dir, source), input);
  writeFileSync(join(dir, independent), "export const   port='Troy';\n");
  symlinkSync(relative(dirname(dependency), workspace), join(dir, dependency), "dir");
  git(dir, ["add", "--force", "--", source, independent, dependency]);

  const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
  expect(
    { status, contents: readFileSync(join(dir, dependency, "src/ithaca.ts"), "utf8") },
    "TRACKED_DEPENDENCY_LINK_INTACT",
  ).toEqual({ status: 1, contents: input });
  expect(readFileSync(join(dir, independent), "utf8")).toBe('export const port = "Troy";\n');
});

test("an enrolled directory alias with a validated child permits formatting", () => {
  const dir = fixtureRepo();
  const base = "packages/core/src";
  const targetDir = `${base}/voyage`;
  const aliasDir = `${base}/harbor`;
  const target = `${targetDir}/ithaca.ts`;
  const alias = `${aliasDir}/ithaca.ts`;
  const input = "export const   port='Ithaca';\n";
  mkdirSync(join(dir, targetDir));
  mkdirSync(join(dir, aliasDir));
  writeFileSync(join(dir, target), input);
  writeFileSync(join(dir, alias), input);
  git(dir, ["add", "--", target, alias]);
  rmSync(join(dir, aliasDir), { recursive: true });
  symlinkSync("./voyage", join(dir, aliasDir), "dir");

  expect(oxfmtFiles(dir)).toEqual([alias, target]);
  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] }), "VALIDATED_DIRECTORY_ALIAS_FORMATS").toBe(
    0,
  );
  expect(readFileSync(join(dir, alias), "utf8")).toBe('export const port = "Ithaca";\n');

  const second = `${targetDir}/troy.ts`;
  writeFileSync(join(dir, target), input);
  writeFileSync(join(dir, second), "export const   port='Troy';\n");
  git(dir, ["add", "--", second]);
  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] })).toBe(1);
  expect(readFileSync(join(dir, alias), "utf8")).toBe('export const port = "Ithaca";\n');
  expect(readFileSync(join(dir, second), "utf8")).toBe("export const   port='Troy';\n");
});

test.each(["fixtures", ".git/fixtures"])(
  "a directory link to a separate tree protects enrolled source bytes linked under %s",
  (fixtureDirectory) => {
    const dir = fixtureRepo();
    const corpus = mkdtempSync(join(tmpdir(), "odysseus-fixtures-"));
    dirs.push(corpus);
    const source = "packages/core/src/ithaca.ts";
    const independent = "packages/core/src/troy.ts";
    const alias = "packages/core/test-data";
    const input = "export const   port='Ithaca';\n";
    writeFileSync(join(dir, source), input);
    writeFileSync(join(dir, independent), "export const   port='Troy';\n");
    const fixture = join(fixtureDirectory, "ithaca.ts");
    mkdirSync(join(corpus, fixtureDirectory), { recursive: true });
    symlinkSync(join(dir, source), join(corpus, fixture), "file");
    symlinkSync(corpus, join(dir, alias), "dir");
    git(dir, ["add", "--", source, independent, alias]);

    const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
    expect(
      { status, contents: readFileSync(join(dir, alias, fixture), "utf8") },
      "EXTERNAL_FIXTURE_ALIAS_INTACT",
    ).toEqual({ status: 1, contents: input });
    expect(
      readFileSync(join(dir, independent), "utf8"),
      "INDEPENDENT_SOURCE_FORMATTED_NEXT_TO_EXTERNAL_FIXTURE",
    ).toBe('export const port = "Troy";\n');
    rmSync(join(dir, alias));
    expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] })).toBe(0);
    expect(readFileSync(join(dir, source), "utf8")).toBe('export const port = "Ithaca";\n');
  },
);

test.skipIf(process.platform !== "linux")(
  "fixture lookups use the resolved directory when a directory alias reaches the symlink limit",
  () => {
    const dir = fixtureRepo();
    const corpus = mkdtempSync(join(tmpdir(), "odysseus-corpus-"));
    dirs.push(corpus);
    const target = "packages/core/src/ithaca.ts";
    const independent = "packages/core/src/troy.ts";
    const aliases = "packages/core/fixtures";
    const fixtures = join(corpus, "fixtures");
    const input = "export const   port='Ithaca';\n";
    mkdirSync(fixtures);
    mkdirSync(join(dir, aliases));
    writeFileSync(join(dir, target), input);
    writeFileSync(join(dir, independent), "export const   port='Troy';\n");
    symlinkSync(join(dir, target), join(fixtures, "ithaca.ts"), "file");

    for (const name of ["harbor", "voyage"]) {
      symlinkSync(join(corpus, name), join(dir, aliases, name), "dir");
    }
    const [short, long] = readdirSync(join(dir, aliases), { withFileTypes: true }).map(
      (entry) => entry.name,
    );
    symlinkSync(fixtures, join(corpus, short!), "dir");
    let destination = fixtures;
    // The checkout link and the corpus entry account for two of Linux's 40 links.
    for (let hop = 0; hop < 38; hop++) {
      const link = join(corpus, "voyage-" + hop);
      symlinkSync(destination, link, "dir");
      destination = link;
    }
    symlinkSync(destination, join(corpus, long!), "dir");
    expect(realpathSync(join(dir, aliases, long!))).toBe(realpathSync(fixtures));
    const fixture = join(dir, aliases, short!, "ithaca.ts");
    expect(readFileSync(fixture, "utf8")).toBe(input);
    git(dir, ["add", "--", target, independent]);

    const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
    expect(
      { status, contents: readFileSync(fixture, "utf8") },
      "RESOLVED_FIXTURE_DIRECTORY_PRESERVES_LINKED_BYTES",
    ).toEqual({ status: 1, contents: input });
    expect(readFileSync(join(dir, independent), "utf8")).toBe('export const port = "Troy";\n');
  },
);

test("an empty linked directory permits formatting independent sources", () => {
  const dir = fixtureRepo();
  const empty = mkdtempSync(join(tmpdir(), "odysseus-empty-voyage-"));
  dirs.push(empty);
  const source = "packages/core/src/ithaca.ts";
  const alias = "packages/core/voyage";
  writeFileSync(join(dir, source), "export const   port='Ithaca';\n");
  writeFileSync(join(dir, ".gitignore"), `/${alias}\n`);
  symlinkSync(empty, join(dir, alias), "dir");
  git(dir, ["add", "--", source]);
  expect(git(dir, ["check-ignore", "--", alias], { trim: true })).toBe(alias);

  const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
  expect(
    { status, contents: readFileSync(join(dir, source), "utf8") },
    "EMPTY_LINKED_DIRECTORY_PERMITS_FORMATTING",
  ).toEqual({ status: 0, contents: 'export const port = "Ithaca";\n' });
});

test.each([
  ["unreadable", 0o000],
  ["readable", 0o400],
] as const)(
  "a %s ignored directory without search access permits formatting independent sources",
  (_access, mode) => {
    const dir = fixtureRepo();
    const source = "packages/core/src/ithaca.ts";
    const ignored = "tmp/voyage";
    mkdirSync(join(dir, ignored), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "/tmp/\n");
    writeFileSync(join(dir, source), "export const   port='Ithaca';\n");
    writeFileSync(join(dir, ignored, "troy.txt"), "Troy\n");
    symlinkSync("./troy.txt", join(dir, ignored, "odysseus.txt"), "file");
    git(dir, ["add", "--", source]);
    expect(git(dir, ["check-ignore", "--", ignored], { trim: true })).toBe(ignored);

    chmodSync(join(dir, ignored), mode);
    try {
      const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
      expect(
        { status, contents: readFileSync(join(dir, source), "utf8") },
        "UNSEARCHABLE_IGNORED_DIRECTORY_PERMITS_FORMATTING",
      ).toEqual({ status: 0, contents: 'export const port = "Ithaca";\n' });
    } finally {
      chmodSync(join(dir, ignored), 0o755);
    }
  },
);

test.each(["fixtures", "harbor/fixtures"])(
  "a search-only ignored directory protects the link under %s",
  (location) => {
    const dir = fixtureRepo();
    const target = "packages/core/src/ithaca.ts";
    const independent = "packages/core/src/troy.ts";
    const parent = "tmp/voyage";
    const fixtures = `${parent}/${location}`;
    const alias = `${fixtures}/odysseus.ts`;
    const input = "export const   port='Ithaca';\n";
    const independentInput = "export const   port='Troy';\n";
    mkdirSync(join(dir, fixtures), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "/tmp/\n");
    writeFileSync(join(dir, target), input);
    writeFileSync(join(dir, independent), independentInput);
    symlinkSync(relative(fixtures, target), join(dir, alias), "file");
    git(dir, ["add", "--", target, independent]);
    expect(git(dir, ["check-ignore", "--", alias], { trim: true })).toBe(alias);

    chmodSync(join(dir, parent), 0o100);
    try {
      let listingAllowed = true;
      try {
        readdirSync(join(dir, parent));
      } catch (error) {
        expect(["EACCES", "EPERM"]).toContain((error as NodeJS.ErrnoException).code ?? "");
        listingAllowed = false;
      }
      const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
      expect(
        { status, contents: readFileSync(join(dir, alias), "utf8") },
        "SEARCH_ONLY_DIRECTORY_FIXTURE_INTACT",
      ).toEqual({ status: 1, contents: input });
      expect(readFileSync(join(dir, independent), "utf8"), "DIRECTORY_ACCESS_SCOPES_WRITES").toBe(
        listingAllowed ? 'export const port = "Troy";\n' : independentInput,
      );
    } finally {
      chmodSync(join(dir, parent), 0o755);
    }
  },
);

test("an unsearchable fixture directory protects its linked source", () => {
  const dir = fixtureRepo();
  const target = "packages/core/src/ithaca.ts";
  const fixtures = "packages/core/src/fixtures";
  const alias = `${fixtures}/odysseus.ts`;
  const input = "export const   port='Ithaca';\n";
  mkdirSync(join(dir, fixtures));
  writeFileSync(join(dir, target), input);
  symlinkSync("../ithaca.ts", join(dir, alias), "file");
  git(dir, ["add", "--", target, alias]);

  chmodSync(join(dir, fixtures), 0o400);
  try {
    const status = runOxfmt(dir, "write", { binary: [OXFMT_BIN] });
    expect(
      { status, contents: readFileSync(join(dir, target), "utf8") },
      "UNSEARCHABLE_FIXTURE_TARGET_INTACT",
    ).toEqual({ status: 1, contents: input });
  } finally {
    chmodSync(join(dir, fixtures), 0o755);
  }
  expect(readFileSync(join(dir, alias), "utf8")).toBe(input);
  rmSync(join(dir, alias));
  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] })).toBe(0);
  expect(readFileSync(join(dir, target), "utf8")).toBe('export const port = "Ithaca";\n');
});

test("a target stays intact when its enrolled alias cannot be staged", () => {
  const dir = fixtureRepo();
  const base = "packages/core/src";
  const aliasParent = `${base}/aliases`;
  const target = `${base}/ithaca.ts`;
  const alias = `${aliasParent}/odysseus.tsx`;
  const independent = `${base}/troy.ts`;
  const generic = "export const identity = <T,>(arg: T) => arg;\n";
  mkdirSync(join(dir, aliasParent));
  writeFileSync(join(dir, target), generic);
  writeFileSync(join(dir, independent), "export const   port='Troy';\n");
  symlinkSync("../ithaca.ts", join(dir, alias), "file");
  git(dir, ["add", "--", target, alias, independent]);

  mkdirSync(join(dir, "fixtures"));
  const wrapper = join(dir, "fixtures/formatter.ts");
  writeFileSync(
    wrapper,
    `
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args[0] === "--write") writeFileSync(${JSON.stringify(aliasParent)}, "Ithaca");
      const result = Bun.spawnSync([${JSON.stringify(OXFMT_BIN)}, ...args]);
      process.exit(result.exitCode ?? 1);
    `,
  );

  const status = runOxfmt(dir, "write", { binary: [process.execPath, wrapper] });
  expect(
    { status, contents: readFileSync(join(dir, alias), "utf8") },
    "UNSTAGED_ALIAS_TARGET_INTACT",
  ).toEqual({ status: 1, contents: generic });
  expect(readFileSync(join(dir, independent), "utf8")).toBe('export const port = "Troy";\n');
});

test.each(["dangling", "live"] as const)(
  "missing tracked children of a %s directory alias are reported",
  (kind) => {
    const dir = fixtureRepo();
    const source = "packages/core/src/ithaca.ts";
    const directory = "packages/core/src/voyage";
    const child = `${directory}/port.ts`;
    mkdirSync(join(dir, directory));
    writeFileSync(join(dir, source), 'export const port = "Ithaca";\n');
    writeFileSync(join(dir, child), 'export const port = "Troy";\n');
    git(dir, ["add", "--", source, child]);
    rmSync(join(dir, directory), { recursive: true });
    const destination = "packages/core/src/fixtures/voyage";
    if (kind === "live") mkdirSync(join(dir, destination), { recursive: true });
    symlinkSync("./fixtures/voyage", join(dir, directory), "dir");

    expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "MISSING_ALIASED_CHILD_REPORTED").toBe(
      1,
    );
  },
);

test("a target edited during an alias check is refused", () => {
  const dir = fixtureRepo();
  const target = "packages/core/src/ithaca.ts";
  const alias = "packages/core/src/odysseus.ts";
  const edited = "export const   port='Troy';\n";
  writeFileSync(join(dir, target), 'export const port = "Ithaca";\n');
  symlinkSync("./ithaca.ts", join(dir, alias), "file");
  git(dir, ["add", "--", target, alias]);

  mkdirSync(join(dir, "fixtures"));
  const wrapper = join(dir, "fixtures/formatter.ts");
  writeFileSync(
    wrapper,
    `
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.some((argument) => argument.endsWith(${JSON.stringify("/" + alias)}))) {
        writeFileSync(${JSON.stringify(join(dir, target))}, ${JSON.stringify(edited)});
      }
      const result = Bun.spawnSync([${JSON.stringify(OXFMT_BIN)}, ...args]);
      process.exit(result.exitCode ?? 1);
    `,
  );

  const status = runOxfmt(dir, "check", { binary: [process.execPath, wrapper] });
  expect(status, "ALIAS_TARGET_EDIT_REFUSED").toBe(1);
  expect(readFileSync(join(dir, target), "utf8")).toBe(edited);
});

test.each(["style", "read error"] as const)(
  "%s diagnostics name the source in the checkout",
  (kind) => {
    const dir = fixtureRepo();
    const file = "packages/core/src/ithaca.ts";
    const input = kind === "style" ? "export const   port='Ithaca';\n" : Buffer.from([0xff]);
    writeFileSync(join(dir, file), input);
    git(dir, ["add", "--", file]);
    const module = pathToFileURL(join(ROOT, "scripts/checks/check-oxfmt.ts")).href;
    const source = `
    const { runOxfmt } = await import(${JSON.stringify(module)});
    process.exit(runOxfmt(${JSON.stringify(dir)}, "check", { binary: [${JSON.stringify(OXFMT_BIN)}] }));
  `;
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", source], { cwd: ROOT });

    expect(child.exitCode ?? 0).toBeGreaterThan(0);
    const stdout = stripVTControlCharacters(child.stdout.toString());
    const stderr = stripVTControlCharacters(child.stderr.toString());
    if (kind === "style") {
      expect(
        stdout.split("\n").some((line) => line.startsWith(`${file} `)),
        "CHECKOUT_FORMAT_DIAGNOSTIC",
      ).toBe(true);
    } else {
      expect(stdout + stderr, "CHECKOUT_READ_DIAGNOSTIC").toContain(`Failed to read file: ${file}`);
    }
  },
);

test("a writable source can be formatted inside a read-only directory", () => {
  const dir = fixtureRepo();
  const parent = join(dir, "packages/core/src");
  const file = "packages/core/src/ithaca.ts";
  const path = join(dir, file);
  const input = "export const   port='Ithaca';\n";
  const expected = 'export const port = "Ithaca";\n';
  writeFileSync(path, input);
  git(dir, ["add", "--", file]);
  chmodSync(parent, 0o555);
  try {
    const direct = Bun.spawnSync(
      [OXFMT_BIN, "--write", "--config", join(dir, ".oxfmtrc.json"), file],
      { cwd: dir },
    );
    expect(direct.exitCode, "PINNED_FORMATTER_WRITES_IN_READ_ONLY_DIRECTORY").toBe(0);
    expect(readFileSync(path, "utf8")).toBe(expected);
    writeFileSync(path, input);
    expect(
      {
        status: runOxfmt(dir, "write", { binary: [OXFMT_BIN] }),
        contents: readFileSync(path, "utf8"),
      },
      "WRITABLE_SOURCE_IN_READ_ONLY_DIRECTORY",
    ).toEqual({ status: 0, contents: expected });
  } finally {
    chmodSync(parent, 0o755);
  }
});

test.each([
  ["invalid", "export const port =", 0],
  ["truncated", "", 2],
] as const)(
  "%s formatter output leaves an independently formatted file usable",
  (_kind, partial, exit) => {
    const dir = fixtureRepo();
    const failed = "packages/core/src/troy.ts";
    const healthy = "packages/core/src/ithaca.ts";
    const input = "export const   port='Ithaca';\n";
    for (const file of [failed, healthy]) writeFileSync(join(dir, file), input);
    git(dir, ["add", "--", failed, healthy]);
    mkdirSync(join(dir, "fixtures"));
    const wrapper = join(dir, "fixtures/formatter.ts");
    writeFileSync(
      wrapper,
      `
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const result = Bun.spawnSync([${JSON.stringify(OXFMT_BIN)}, ...args]);
      if (args[0] === "--write") {
        const path = args.find((argument) => argument.endsWith(${JSON.stringify("/" + failed)}));
        if (path) {
          writeFileSync(path, ${JSON.stringify(partial)});
          if (${exit}) process.exit(${exit});
        }
      }
      process.exit(result.exitCode ?? 1);
    `,
    );

    const status = runOxfmt(dir, "write", { binary: [process.execPath, wrapper] });
    expect(status, "UNVERIFIED_COPY_REFUSED").toBe(2);
    expect(readFileSync(join(dir, failed), "utf8"), "INCOMPLETE_OUTPUT_NOT_PUBLISHED").toBe(input);
    expect(readFileSync(join(dir, healthy), "utf8"), "INDEPENDENT_VERIFIED_FILE_PUBLISHED").toBe(
      'export const port = "Ithaca";\n',
    );
  },
);

test("generated TypeScript uses Bun when Node is absent from PATH", () => {
  const dir = fixtureRepo();
  const module = pathToFileURL(join(ROOT, "scripts/checks/check-oxfmt.ts")).href;
  const source = `const { formatGeneratedTypeScript } = await import(${JSON.stringify(module)});
    process.stdout.write(formatGeneratedTypeScript(${JSON.stringify(ROOT)}, "odysseus.ts", "export const   port='Ithaca';\\n"));`;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", source], {
    cwd: ROOT,
    env: { ...process.env, PATH: dir },
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(child.exitCode, "BUN_FORMATTER_EXIT").toBe(0);
  expect(child.stdout.toString()).toBe('export const port = "Ithaca";\n');
});

test("batches preserve listing order and stay within the byte limit", () => {
  const files = [
    "ithaca/a.ts",
    "ithaca/b.ts",
    "troy/c.ts",
    "a-very-long-path-to-the-wine-dark-sea.ts",
    "d.ts",
  ];
  const split = batches(files, 24);
  expect(split.flat(), "ORDER_KEPT").toEqual(files);
  expect(split, "BATCHES").toEqual([
    ["ithaca/a.ts", "ithaca/b.ts"],
    ["troy/c.ts"],
    ["a-very-long-path-to-the-wine-dark-sea.ts"],
    ["d.ts"],
  ]);
  expect(batches([]), "NO_FILES_NO_BATCH").toEqual([]);
});

test("config, lint registration, and .git-blame-ignore-revs stay wired", () => {
  const config = JSON.parse(readFileSync(join(ROOT, ".oxfmtrc.json"), "utf8")) as Record<
    string,
    unknown
  >;
  expect(config.printWidth, "PRINT_WIDTH").toBe(100);
  expect(config.tabWidth, "TAB_WIDTH").toBe(2);
  expect(config.semi, "SEMI").toBe(true);
  expect(config.singleQuote, "SINGLE_QUOTE").toBe(false);
  expect(config.trailingComma, "TRAILING_COMMA").toBe("all");
  expect(config.sortPackageJson, "SORT_PACKAGE_JSON_OFF").toBe(false);
  expect(config.ignorePatterns, "IGNORE_PATTERNS").toEqual([
    "**/dist/**",
    "**/node_modules/**",
    "**/fixtures/**",
  ]);
  expect(OXFMT_EXCLUSIONS.map(({ pattern }) => pattern).sort(), "GATE_IGNORE_PATTERNS").toEqual(
    (config.ignorePatterns as string[]).toSorted(),
  );

  expect(readFileSync(join(ROOT, "scripts/lint.ts"), "utf8"), "LINT_REGISTERED").toContain(
    '"checks/check-oxfmt.ts"',
  );

  const blame = git(ROOT, [
    "blame",
    "--ignore-revs-file",
    ".git-blame-ignore-revs",
    "-L",
    "1,1",
    "package.json",
  ]);
  expect(blame.length, "BLAME_IGNORE_REVS_READABLE").toBeGreaterThan(0);
});
