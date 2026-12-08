import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../../packages/core/tests/git-fixture";
import { manifestProblems, pack, unpack } from "../workspace-build-artifact";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** Two packages, one with a bin, committed; the "build" writes their dist/ and build info. */
function workspace() {
  const outer = mkdtempSync(join(tmpdir(), "odysseus-workspace-build-"));
  roots.push(outer);
  const root = join(outer, "ithaca");
  mkdirSync(root);
  git(root, "init", "-q");
  write(root, ".gitignore", "dist/\n*.tsbuildinfo\n*.fingerprint.json\ntmp/\n");
  write(
    root,
    "packages/raft/package.json",
    JSON.stringify({ name: "@odysseus/raft", version: "1.0.0", bin: { raft: "./dist/cli.js" } }),
  );
  write(
    root,
    "packages/oar/package.json",
    JSON.stringify({
      name: "@odysseus/oar",
      version: "1.0.0",
      dependencies: { "@odysseus/raft": "1.0.0" },
    }),
  );
  git(root, "add", ".");
  git(root, "commit", "-qm", "Record the raft and the oar");
  return { outer, root };
}
function build(root: string) {
  for (const dir of ["raft", "oar"]) {
    write(root, `packages/${dir}/dist/index.js`, `export const vessel = ${JSON.stringify(dir)};\n`);
    write(root, `packages/${dir}/tsconfig.build.tsbuildinfo`, "{}\n");
    write(root, `packages/${dir}/tsconfig.build.fingerprint.json`, "{}\n");
  }
  write(root, "packages/raft/dist/cli.js", "#!/usr/bin/env node\nconsole.log('Ithaca');\n");
  chmodSync(join(root, "packages/raft/dist/cli.js"), 0o755);
}
function clone(outer: string, root: string, name: string) {
  const target = join(outer, name);
  git(dirname(target), "clone", "-q", root, target);
  return target;
}

test("a checkout of the same commit unpacks dist/, build info and executable bins", async () => {
  const { outer, root } = workspace();
  build(root);
  const archive = join(outer, "workspace-build.tar");
  await pack(root, archive);
  const shard = clone(outer, root, "shard");
  expect(existsSync(join(shard, "packages/raft/dist")), "FRESH_CHECKOUT_HAS_NO_OUTPUT").toBe(false);
  await unpack(shard, archive);
  for (const path of [
    "packages/raft/dist/index.js",
    "packages/oar/dist/index.js",
    "packages/raft/tsconfig.build.tsbuildinfo",
    "packages/oar/tsconfig.build.tsbuildinfo",
    "packages/raft/tsconfig.build.fingerprint.json",
  ]) {
    expect(readFileSync(join(shard, path), "utf8"), path).toBe(
      readFileSync(join(root, path), "utf8"),
    );
  }
  expect(
    statSync(join(shard, "packages/raft/dist/cli.js")).mode & 0o111,
    "BIN_STAYS_EXECUTABLE",
  ).toBe(0o111);
});

test("pack refuses a package without dist/, build info or an executable bin", async () => {
  for (const [label, damage, problem] of [
    [
      "NO_DIST",
      (root: string) => rmSync(join(root, "packages/oar/dist"), { recursive: true }),
      "packages/oar/dist is missing",
    ],
    [
      "NO_BUILD_INFO",
      (root: string) => rmSync(join(root, "packages/oar/tsconfig.build.tsbuildinfo")),
      "packages/oar/tsconfig.build.tsbuildinfo is missing",
    ],
    [
      "NO_FINGERPRINT",
      (root: string) => rmSync(join(root, "packages/oar/tsconfig.build.fingerprint.json")),
      "packages/oar/tsconfig.build.fingerprint.json is missing",
    ],
    [
      "BIN_NOT_EXECUTABLE",
      (root: string) => chmodSync(join(root, "packages/raft/dist/cli.js"), 0o644),
      "packages/raft/dist/cli.js: mode 644 is not executable",
    ],
  ] as const) {
    const { outer, root } = workspace();
    build(root);
    damage(root);
    await expect(pack(root, join(outer, "workspace-build.tar")), label).rejects.toThrow(problem);
  }
});

test("unpack refuses an archive of another commit, existing output, and an archive missing a package", async () => {
  const { outer, root } = workspace();
  build(root);
  const archive = join(outer, "workspace-build.tar");
  await pack(root, archive);

  const later = clone(outer, root, "later");
  write(later, "packages/oar/README.md", "The oar outlived the voyage.\n");
  git(later, "add", ".");
  git(later, "commit", "-qm", "Describe the oar");
  await expect(unpack(later, archive), "OTHER_COMMIT").rejects.toThrow("not this checkout");

  const built = clone(outer, root, "built");
  write(built, "packages/raft/dist/stale.js", "stale\n");
  await expect(unpack(built, archive), "EXISTING_OUTPUT").rejects.toThrow(
    "Refusing to unpack over existing build output: packages/raft/dist",
  );

  // An archive of the right commit whose tar lost one package's outputs.
  const partial = join(outer, "partial.tar");
  expect(
    Bun.spawnSync(
      [
        "tar",
        "-cf",
        partial,
        "tmp/workspace-build.json",
        "packages/raft/dist",
        "packages/raft/tsconfig.build.tsbuildinfo",
      ],
      { cwd: root },
    ).exitCode,
  ).toBe(0);
  await expect(unpack(clone(outer, root, "partial"), partial), "MISSING_PACKAGE").rejects.toThrow(
    "packages/oar/dist is missing",
  );
});

test("the manifest must name this checkout's commit, tree, schema and package set", () => {
  const expected = {
    schemaVersion: 1,
    commit: "a".repeat(40),
    tree: "b".repeat(40),
    packages: ["raft", "oar"],
  };
  expect(manifestProblems(expected, expected)).toEqual([]);
  expect(manifestProblems({ ...expected, tree: "c".repeat(40) }, expected)[0]).toContain(
    "not this checkout",
  );
  expect(manifestProblems({ ...expected, packages: ["raft"] }, expected)[0]).toContain(
    "differ from this checkout's",
  );
  expect(manifestProblems({ ...expected, schemaVersion: 2 }, expected)[0]).toBe(
    "unknown manifest schema 2",
  );
});
