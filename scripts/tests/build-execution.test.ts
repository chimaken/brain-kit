import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Composite build configs (#5255): a fixture workspace of two packages where
// "telemachus" references "ithaca" but lists it before it, as publish order
// does for core and its optional render-puppeteer peer.
function compositeWorkspace(): {
  root: string;
  run: (dirs: string[], jobs: 1 | 2) => Promise<{ code: number; out: string }>;
} {
  const dir = mkdtempSync(join(tmpdir(), "brain-build-composite-"));
  tempDirs.push(dir);
  const root = join(dir, "workspace");
  symlinkSync(
    join(ROOT, "node_modules"),
    (mkdirSync(root, { recursive: true }), join(root, "node_modules")),
    "dir",
  );
  writeFileSync(join(root, "bun.lock"), "{}\n");
  const write = (pkg: string, src: string, references: string[]) => {
    mkdirSync(join(root, "packages", pkg, "src"), { recursive: true });
    writeFileSync(
      join(root, "packages", pkg, "package.json"),
      JSON.stringify({ name: `@schlessera/brain-${pkg}`, version: "0.0.1", type: "module" }),
    );
    writeFileSync(
      join(root, "packages", pkg, "tsconfig.build.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          composite: true,
          incremental: true,
          outDir: "dist",
          rootDir: "src",
          declaration: true,
          tsBuildInfoFile: "tsconfig.build.tsbuildinfo",
          customConditions: [],
        },
        include: ["src/**/*.ts"],
        references: references.map((ref) => ({ path: `../${ref}/tsconfig.build.json` })),
      }),
    );
    writeFileSync(join(root, "packages", pkg, "src/index.ts"), src);
  };
  write("ithaca", 'export const island = "Ithaca";\n', []);
  write(
    "telemachus",
    'import { island } from "../../ithaca/src/index";\nexport const voyage = `home to ${island}`;\n',
    ["ithaca"],
  );
  const run = async (dirs: string[], jobs: 1 | 2) => {
    const runner = join(dir, "run.ts");
    writeFileSync(
      runner,
      `import { executeBuild } from ${JSON.stringify(join(ROOT, "scripts/build-execution.ts"))};
const dirs = ${JSON.stringify(dirs)};
const code = await executeBuild(${JSON.stringify(root)}, dirs.map(dir => ({ dir, name: "@schlessera/brain-" + dir, version: "0.0.1",
  manifest: { name: "@schlessera/brain-" + dir, version: "0.0.1" } })), ${jobs});
process.exit(code);
`,
    );
    const proc = Bun.spawn([process.execPath, runner], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out: stdout + stderr };
  };
  return { root, run };
}

describe("composite build configs (#5255)", () => {
  test("a package listed before a project it references still builds", async () => {
    const { root, run } = compositeWorkspace();
    const result = await run(["telemachus", "ithaca"], 1);
    expect(result.code, `REFERENCE_BUILT_FIRST: ${result.out}`).toBe(0);
    expect(existsSync(join(root, "packages/telemachus/dist/index.js")), "DEPENDENT_EMITTED").toBe(
      true,
    );
    expect(existsSync(join(root, "packages/ithaca/dist/index.d.ts")), "REFERENCE_EMITTED").toBe(
      true,
    );
  });

  test("a rebuild emits dist again although the previous build info survived", async () => {
    const { root, run } = compositeWorkspace();
    expect((await run(["ithaca"], 1)).code).toBe(0);
    expect(
      existsSync(join(root, "packages/ithaca/tsconfig.build.tsbuildinfo")),
      "BUILD_INFO_WRITTEN",
    ).toBe(true);
    const second = await run(["ithaca"], 1);
    expect(second.code, second.out).toBe(0);
    expect(existsSync(join(root, "packages/ithaca/dist/index.js")), "REBUILD_EMITTED").toBe(true);
  });

  test("a serial build rebuilds a later-listed reference whose dist is gone but whose build info survived", async () => {
    const { root, run } = compositeWorkspace();
    expect((await run(["ithaca"], 1)).code).toBe(0);
    rmSync(join(root, "packages/ithaca/dist"), { recursive: true, force: true });
    expect(
      existsSync(join(root, "packages/ithaca/tsconfig.build.tsbuildinfo")),
      "STALE_BUILD_INFO_LEFT",
    ).toBe(true);
    const result = await run(["telemachus", "ithaca"], 1);
    expect(result.code, `STALE_REFERENCE_REBUILT: ${result.out}`).toBe(0);
    expect(existsSync(join(root, "packages/telemachus/dist/index.js")), "DEPENDENT_EMITTED").toBe(
      true,
    );
  });

  test("a serial build rebuilds a later-listed reference whose stale declarations its build info still vouches for", async () => {
    const { root, run } = compositeWorkspace();
    expect((await run(["ithaca"], 1)).code).toBe(0);
    writeFileSync(
      join(root, "packages/ithaca/dist/index.d.ts"),
      "export declare const harbour: string;\n",
    );
    const result = await run(["telemachus", "ithaca"], 1);
    expect(result.code, `STALE_DECLARATIONS_REBUILT: ${result.out}`).toBe(0);
    expect(
      readFileSync(join(root, "packages/ithaca/dist/index.d.ts"), "utf8"),
      "REFERENCE_REEMITTED",
    ).toContain("island");
  });

  test("a build of only the dependent rebuilds an unselected reference whose build info outlived its dist", async () => {
    const { root, run } = compositeWorkspace();
    expect((await run(["ithaca"], 1)).code).toBe(0);
    rmSync(join(root, "packages/ithaca/dist"), { recursive: true, force: true });
    const result = await run(["telemachus"], 1);
    expect(result.code, `UNSELECTED_REFERENCE_REBUILT: ${result.out}`).toBe(0);
    expect(existsSync(join(root, "packages/ithaca/dist/index.d.ts")), "REFERENCE_EMITTED").toBe(
      true,
    );
  });

  const built = (out: string) =>
    [...out.matchAll(/^Building packages\/(\w+)\.\.\.$/gm)].map((match) => match[1]);
  const reusedPackages = (out: string) =>
    [...out.matchAll(/^Reusing packages\/(\w+):/gm)].map((match) => match[1]);

  test("an unchanged repeat reuses both projects, and a rebuilt reference rebuilds its dependent (#5257)", async () => {
    const { root, run } = compositeWorkspace();
    expect(built((await run(["telemachus", "ithaca"], 1)).out), "FIRST_BUILD").toEqual([
      "ithaca",
      "telemachus",
    ]);
    const repeat = await run(["telemachus", "ithaca"], 1);
    expect(repeat.code, repeat.out).toBe(0);
    expect([built(repeat.out), reusedPackages(repeat.out)], "UNCHANGED_REPEAT_REUSES").toEqual([
      [],
      ["ithaca", "telemachus"],
    ]);
    // A comment leaves ithaca's declarations alone; its dependent still compiles after it.
    writeFileSync(
      join(root, "packages/ithaca/src/index.ts"),
      'export const island = "Ithaca";\n// The long way home.\n',
    );
    expect(
      readFileSync(join(root, "packages/ithaca/dist/index.d.ts"), "utf8"),
      "DECLARATIONS_BEFORE",
    ).toContain("island");
    const edited = await run(["telemachus", "ithaca"], 2);
    expect(edited.code, edited.out).toBe(0);
    expect(built(edited.out), "DEPENDENT_OF_A_REBUILT_REFERENCE_REBUILDS").toEqual([
      "ithaca",
      "telemachus",
    ]);
  });

  test("a dependent rebuilds when a reference's declarations changed in an earlier build (#5257)", async () => {
    const { root, run } = compositeWorkspace();
    expect((await run(["telemachus", "ithaca"], 1)).code).toBe(0);
    writeFileSync(
      join(root, "packages/ithaca/src/index.ts"),
      'export const island = "Ithaca";\nexport const harbour = "Phorcys";\n',
    );
    expect(built((await run(["ithaca"], 1)).out), "REFERENCE_ALONE").toEqual(["ithaca"]);
    const next = await run(["telemachus", "ithaca"], 1);
    expect(
      [built(next.out), reusedPackages(next.out)],
      "CHANGED_DECLARATIONS_REBUILD_THE_DEPENDENT",
    ).toEqual([["telemachus"], ["ithaca"]]);
  });

  test("a compile that fails leaves no fingerprint to trust (#5257)", async () => {
    const { root, run } = compositeWorkspace();
    expect((await run(["ithaca"], 1)).code).toBe(0);
    expect(
      existsSync(join(root, "packages/ithaca/tsconfig.build.fingerprint.json")),
      "FINGERPRINT_RECORDED",
    ).toBe(true);
    writeFileSync(
      join(root, "packages/ithaca/src/index.ts"),
      'export const island: number = "Ithaca";\n',
    );
    expect((await run(["ithaca"], 1)).code, "TYPE_ERROR_FAILS").not.toBe(0);
    expect(
      existsSync(join(root, "packages/ithaca/tsconfig.build.fingerprint.json")),
      "FAILED_BUILD_FORGETS_FINGERPRINT",
    ).toBe(false);
  });

  test("--jobs=2 waits for a referenced project before building its dependent", async () => {
    const { run } = compositeWorkspace();
    const result = await run(["telemachus", "ithaca"], 2);
    expect(result.code, result.out).toBe(0);
    const order = [...result.out.matchAll(/^Building packages\/(\w+)\.\.\.$/gm)].map(
      (match) => match[1],
    );
    expect(order, "REFERENCE_SCHEDULED_FIRST").toEqual(["ithaca", "telemachus"]);
  });
});

describe("build-execution and typecheck ergonomics (#5157)", () => {
  test("executeBuild succeeds with PATH containing bun and node but no bunx", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-build-no-bunx-"));
    tempDirs.push(dir);
    const binDir = join(dir, "bin");
    const root = join(dir, "workspace");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(root, "packages/odysseus/src"), { recursive: true });

    symlinkSync(process.execPath, join(binDir, "bun"));
    const nodePath = Bun.which("node");
    if (nodePath) symlinkSync(nodePath, join(binDir, "node"));
    symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "dir");

    writeFileSync(
      join(root, "packages/odysseus/package.json"),
      JSON.stringify({ name: "@schlessera/brain-odysseus", version: "0.0.1", type: "module" }),
    );
    writeFileSync(
      join(root, "packages/odysseus/tsconfig.build.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          outDir: "./dist",
          rootDir: "./src",
          declaration: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    writeFileSync(
      join(root, "packages/odysseus/src/index.ts"),
      'export const island = "Ithaca";\n',
    );

    const runner = join(dir, "run.ts");
    writeFileSync(
      runner,
      `import { executeBuild } from ${JSON.stringify(join(ROOT, "scripts/build-execution.ts"))};
const code = await executeBuild(${JSON.stringify(root)}, [{
  dir: "odysseus",
  name: "@schlessera/brain-odysseus",
  manifest: { name: "@schlessera/brain-odysseus", version: "0.0.1" },
}], 1);
process.exit(code);
`,
    );

    const proc = Bun.spawn([join(binDir, "bun"), runner], {
      cwd: root,
      env: { PATH: binDir, HOME: dir, TMPDIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, `BUILD_WITHOUT_BUNX_FAILED: ${stdout}\n${stderr}`).toBe(0);
    expect(existsSync(join(root, "packages/odysseus/dist/index.js")), "DIST_EMITTED").toBe(true);
  });

  test("no script under scripts/ launches bunx or requires it on PATH (#5257)", () => {
    // build-repeat-observation.ts only observes the launcher for a receipt; a
    // missing bunx leaves that observation unknown and never fails a build.
    const observesOnly = new Set(["build-repeat-observation.ts"]);
    // Any string that is, or starts a shell command with, bunx: an argv entry,
    // a spawn or exec command name, or a `which` lookup. Comment lines are not code.
    const launches = /["'`]bunx(?:["'`]|\s)/;
    const code = (text: string) =>
      text
        .split("\n")
        .filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line))
        .join("\n");
    const offenders = [...new Bun.Glob("**/*.{ts,tsx,mjs,cjs,js}").scanSync(join(ROOT, "scripts"))]
      .filter((file) => !file.startsWith("tests/") && !observesOnly.has(file))
      .filter((file) => launches.test(code(readFileSync(join(ROOT, "scripts", file), "utf8"))));
    expect(offenders, "SCRIPTS_LAUNCH_BUNX").toEqual([]);
  });

  test("typecheck flags reach only the compilers that accept them (#5257)", async () => {
    const { PARTITIONS, typecheckRuns } = await import("../typecheck");
    const [checkJs, packages, ...partitions] = typecheckRuns([
      "--force",
      "--verbose",
      "--extendedDiagnostics",
    ]);
    expect(checkJs!.args, "CHECKJS_TAKES_NO_BUILD_FLAG").toEqual([
      "--noEmit",
      "-p",
      "scripts/tsconfig.mjs.json",
      "--extendedDiagnostics",
    ]);
    expect(packages!.args, "PACKAGES_TAKE_EVERY_FLAG").toEqual([
      "-b",
      "tsconfig.check.json",
      "--force",
      "--verbose",
      "--extendedDiagnostics",
    ]);
    // Two partitions run at once and share the package projects: neither may force a rebuild of them.
    expect(
      partitions.map((run) => run.args),
      "PARTITIONS_NEVER_FORCE",
    ).toEqual(PARTITIONS.map((config) => ["-b", config, "--verbose", "--extendedDiagnostics"]));
    // tsc -b trusts a package project whose own files did not change, missing installed-type and exports changes.
    expect(typecheckRuns([])[1]!.args, "PACKAGES_ALWAYS_REBUILT").toEqual([
      "-b",
      "tsconfig.check.json",
      "--force",
    ]);
  });

  test("every typecheck compiler is held to its heap cap, whatever the caller sets (#5257)", async () => {
    const { HEAP_MIB, typecheckNodeOptions } = await import("../typecheck");
    const options = typecheckNodeOptions("--max-old-space-size=6144");
    const node = Bun.which("node");
    if (!node) throw new Error("node is required to read the effective heap limit");
    const run = Bun.spawnSync(
      [node, "-e", "console.log(require('v8').getHeapStatistics().heap_size_limit / 1048576)"],
      { env: { ...process.env, NODE_OPTIONS: options }, stdout: "pipe" },
    );
    const limit = Number(new TextDecoder().decode(run.stdout).trim());
    expect(limit, "CALLER_6GIB_DOES_NOT_LIFT_THE_CAP").toBeLessThan(HEAP_MIB + 512);
    expect(limit).toBeGreaterThan(HEAP_MIB - 512);
  });

  test("root package.json typecheck runs the partitioned typecheck (#5257)", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.typecheck, "TYPECHECK_SCRIPT_IS_PARTITIONED").toBe(
      "bun scripts/typecheck.ts",
    );
  });
});
