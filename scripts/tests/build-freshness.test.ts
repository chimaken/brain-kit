import { expect, test } from "bun:test";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BUILD_INPUTS, copyScriptClosure } from "../../tests/helpers/script-closure";
import { installFixtureTypescript } from "../../tests/helpers/test-invocation-fixture";

const repo = join(import.meta.dir, "../..");
function write(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
function fixture(owned: string[]) {
  const outer = mkdtempSync(join(tmpdir(), "odysseus-build-freshness-"));
  owned.push(outer);
  const root = join(outer, "checkout");
  mkdirSync(root);
  expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
  write(
    root,
    ".gitignore",
    "node_modules/\npackages/*/dist/\npackages/*/tsconfig.build.fingerprint.json\ntmp/\n",
  );
  write(root, "package.json", JSON.stringify({ name: "odysseus-workspace", private: true }));
  write(root, "bun.lock", "{}\n");
  write(
    root,
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ES2019",
        module: "ESNext",
        moduleResolution: "Bundler",
        types: [],
        skipLibCheck: true,
      },
    }),
  );
  mkdirSync(join(root, "scripts"));
  copyScriptClosure(root, ["scripts/build.ts"], BUILD_INPUTS);
  const compiler = installFixtureTypescript(repo, root);
  expect(lstatSync(join(compiler, "lib/_tsc.js")).ino).not.toBe(
    lstatSync(join(repo, "node_modules/typescript/lib/_tsc.js")).ino,
  );
  for (const name of ["ithaca", "troy"]) {
    write(
      root,
      `packages/${name}/package.json`,
      JSON.stringify({ name: `@odysseus/${name}`, version: "1.0.0", type: "module" }),
    );
    write(
      root,
      `packages/${name}/src/index.ts`,
      'export const cargo = 1; export const harbour = (value?: { name?: string }) => value?.name ?? "Ithaca";\n',
    );
    write(
      root,
      `packages/${name}/tsconfig.build.json`,
      JSON.stringify({
        extends: "../../tsconfig.json",
        compilerOptions: { outDir: "dist", rootDir: "src", declaration: true },
        include: ["src"],
      }),
    );
  }
  return { root, outer, compiler };
}
async function build(root: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, "scripts/build.ts", ...args], {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, `ORDINARY_BUILD_COMPLETES\n${out}\n${err}`).toBe(0);
  const names = readdirSync(join(root, "tmp")).filter((name) =>
    /^build-.*-probe\.json$/.test(name),
  );
  expect(names).toHaveLength(1);
  const receipt = JSON.parse(readFileSync(join(root, "tmp", names[0]!), "utf8"));
  for (const name of names) rmSync(join(root, "tmp", name));
  return { out, receipt };
}
type ReceiptPackage = {
  name: string;
  state: string;
  reused?: boolean;
  children: { compiler: string; code: number }[];
};
/** Every selected package compiled (`names`), or reused when its fingerprint matched (`reused`), in receipt order. */
function compiled(
  result: Awaited<ReturnType<typeof build>>,
  names = ["ithaca", "troy"],
  reused: string[] = [],
) {
  expect(result.receipt.success).toBe(true);
  expect(
    result.receipt.packages.map((pkg: ReceiptPackage) => ({
      name: pkg.name,
      state: pkg.state,
      reused: pkg.reused === true,
      children: pkg.children.map((child) => `${child.compiler}:${child.code}`),
    })),
    "CHANGED_INPUTS_RUN_ACTUAL_COMPILERS",
  ).toEqual(
    ["ithaca", "troy"]
      .filter((name) => names.includes(name) || reused.includes(name))
      .map((name) =>
        reused.includes(name)
          ? { name, state: "complete", reused: true, children: [] }
          : { name, state: "complete", reused: false, children: ["tsc:0"] },
      ),
  );
}
function output(root: string) {
  return readFileSync(join(root, "packages/ithaca/dist/index.js"), "utf8");
}
function consume(root: string): number {
  const child = Bun.spawnSync(
    [
      "node",
      "--input-type=module",
      "-e",
      `import {cargo} from ${JSON.stringify(join(root, "packages/ithaca/dist/index.js"))}; console.log(cargo);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(child.exitCode, new TextDecoder().decode(child.stderr)).toBe(0);
  return Number(new TextDecoder().decode(child.stdout).trim());
}

async function withOwned<T>(fn: (owned: string[]) => Promise<T>): Promise<T> {
  const owned: string[] = [];
  try {
    return await fn(owned);
  } finally {
    for (const dir of owned) rmSync(dir, { recursive: true, force: true });
  }
}

test.concurrent(
  "effective aliased compiler configuration is rebuilt before consuming output",
  () =>
    withOwned(async (owned) => {
      const { root, outer } = fixture(owned);
      const config = join(outer, "compiler.json");
      writeFileSync(config, readFileSync(join(root, "tsconfig.json")));
      rmSync(join(root, "tsconfig.json"));
      symlinkSync("../compiler.json", join(root, "tsconfig.json"));
      compiled(await build(root));
      const warm = output(root);
      expect(warm).not.toContain("?.");
      const original = readFileSync(config, "utf8");
      try {
        writeFileSync(config, original.replace("ES2019", "ES2022"));
        const changed = await build(root);
        expect(output(root), "EFFECTIVE_CONFIG_ALIAS_CHANGE_REACHES_EMITTED_OUTPUT").toContain(
          "?.",
        );
        compiled(changed);
        expect(consume(root)).toBe(1);
      } finally {
        writeFileSync(config, original);
      }
      compiled(await build(root));
      expect(output(root), "RESTORED_CONFIG_RESTORES_OUTPUT").toBe(warm);
    }),
  60_000,
);

test.concurrent(
  "an unchanged repeat reuses every package (#5257)",
  () =>
    withOwned(async (owned) => {
      const { root } = fixture(owned);
      compiled(await build(root, "--jobs=2"));
      const warm = output(root);
      compiled(await build(root, "--jobs=2"), [], ["ithaca", "troy"]);
      expect(output(root)).toBe(warm);
      compiled(await build(root), [], ["ithaca", "troy"]);
      expect(consume(root)).toBe(1);
      // Git metadata is no build input: without it an unchanged tree is still reused.
      rmSync(join(root, ".git"), { recursive: true });
      compiled(await build(root), [], ["ithaca", "troy"]);
    }),
  60_000,
);

test.concurrent(
  "effective installed compiler changes reach the ordinary built consumer",
  () =>
    withOwned(async (owned) => {
      const { root, compiler } = fixture(owned);
      compiled(await build(root));
      expect(consume(root)).toBe(1);
      const warm = output(root);
      const entry = join(compiler, "lib/_tsc.js"),
        original = readFileSync(entry, "utf8");
      const anchor = "function emitNumericOrBigIntLiteral(node) {";
      expect(original.split(anchor)).toHaveLength(2);
      const version = readFileSync(join(compiler, "package.json"), "utf8");
      try {
        writeFileSync(
          entry,
          original.replace(
            anchor,
            anchor + '\n    if (node.text === "1") { writeStringLiteral("2"); return; }',
          ),
        );
        const changed = await build(root);
        expect(consume(root), "INSTALLED_COMPILER_CHANGE_REACHES_REAL_CONSUMER").toBe(2);
        compiled(changed);
        expect(readFileSync(join(compiler, "package.json"), "utf8")).toBe(version);
      } finally {
        writeFileSync(entry, original);
      }
      compiled(await build(root));
      expect(consume(root)).toBe(1);
      expect(output(root), "RESTORED_COMPILER_RESTORES_OUTPUT").toBe(warm);
    }),
  60_000,
);

test.concurrent(
  "unqualified repeats, damaged output, source and producer changes keep ordinary compilation",
  () =>
    withOwned(async (owned) => {
      const { root } = fixture(owned);
      compiled(await build(root, "--jobs=2"));
      const warm = output(root);
      for (const [label, damage] of [
        ["DELETED_OUTPUT", () => rmSync(join(root, "packages/ithaca/dist/index.js"))],
        ["EDITED_OUTPUT", () => write(root, "packages/ithaca/dist/index.js", "stale")],
        ["ADDED_OUTPUT", () => write(root, "packages/ithaca/dist/extra.js", "stale")],
        [
          "EDITED_BUILD_INFO",
          () => write(root, "packages/ithaca/tsconfig.build.tsbuildinfo", "{}"),
        ],
        [
          "MALFORMED_FINGERPRINT",
          () => write(root, "packages/ithaca/tsconfig.build.fingerprint.json", "{"),
        ],
        [
          "MISSING_FINGERPRINT",
          () => rmSync(join(root, "packages/ithaca/tsconfig.build.fingerprint.json")),
        ],
      ] as const) {
        damage();
        const result = await build(root);
        expect(
          result.receipt.packages.find((pkg: ReceiptPackage) => pkg.name === "ithaca")?.reused,
          label,
        ).toBeUndefined();
        compiled(result, ["ithaca"], ["troy"]);
        expect(output(root)).toBe(warm);
        expect(Bun.file(join(root, "packages/ithaca/dist/extra.js")).size).toBe(0);
      }
      write(root, "packages/troy/src/index.ts", "export const cargo = 3;\n");
      compiled(await build(root), ["troy"], ["ithaca"]);
      expect(readFileSync(join(root, "packages/troy/dist/index.js"), "utf8")).toContain(
        "cargo = 3",
      );
      write(root, "packages/troy/src/new.ts", 'export const voyage = "Ithaca";\n');
      compiled(await build(root), ["troy"], ["ithaca"]);
      expect(Bun.file(join(root, "packages/troy/dist/new.js")).size).toBeGreaterThan(0);
      write(
        root,
        "packages/troy/package.json",
        JSON.stringify({ name: "@odysseus/troy", version: "1.0.1", type: "module" }),
      );
      compiled(await build(root), ["troy"], ["ithaca"]);
      write(
        root,
        "packages/troy/tsconfig.build.json",
        JSON.stringify({
          extends: "../../tsconfig.json",
          compilerOptions: {
            outDir: "dist",
            rootDir: "src",
            declaration: true,
            removeComments: true,
          },
          include: ["src"],
        }),
      );
      compiled(await build(root), ["troy"], ["ithaca"]);
      write(root, "bun.lock", '{"lockfileVersion":2}\n');
      compiled(await build(root));
      write(
        root,
        "scripts/build-receipt.ts",
        readFileSync(join(root, "scripts/build-receipt.ts"), "utf8") +
          "\n// Odysseus observed the next voyage.\n",
      );
      compiled(await build(root));
      compiled(await build(root, "--force"));
      compiled(await build(root, "--for", "ithaca"), [], ["ithaca"]);
      compiled(await build(root, "--force", "--for", "ithaca"), ["ithaca"]);
      // Old/foreign admission records are inert: only the fingerprint beside the build info is read.
      write(
        root,
        "node_modules/.cache/brain-build/ithaca.json",
        JSON.stringify({ version: 1, input: "old", output: "old" }),
      );
      compiled(await build(root), [], ["ithaca", "troy"]);
      // Missing output in another checkout rebuilds.
      const copied = fixture(owned);
      cpSync(join(root, "node_modules/.cache"), join(copied.root, "node_modules/.cache"), {
        recursive: true,
      });
      compiled(await build(copied.root));
    }),
  60_000,
);
