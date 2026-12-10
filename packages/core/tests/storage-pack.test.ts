import { expect, test } from "bun:test";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTempBrain, cleanup, keylessEnv, runCli } from "./cli-harness";
import { git } from "./git-fixture";

// Fixture commits disable signing at command scope, so no ambient or
// environment-scoped signing configuration reaches them (#3485).
test("storage pack uses existing non-destructive maintenance and preserves history and refs", async () => {
  const root = makeTempBrain();
  try {
    git(root, "init");
    git(root, "add", ".");
    git(
      root,
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Ithaca",
    );
    writeFileSync(join(root, "chart.bin"), Buffer.alloc(8192, 7));
    git(root, "add", "chart.bin");
    git(
      root,
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Voyage",
    );
    git(root, "tag", "departure", "HEAD~1");
    const refs = git(root, "show-ref"),
      history = git(root, "log", "--all", "--format=%H"),
      reflog = git(root, "reflog", "--all", "--format=%H");
    const result = await runCli(root, ["storage", "pack", "--json"]);
    expect(result.code, "STORAGE_PACK_NARROW_COMMAND").toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      schema_version: 1,
      action: "pack",
      state: "complete",
      headroom: { requiredBytes: null },
      garbage: { count: 0, bytes: 0 },
    });
    expect(git(root, "show-ref"), "STORAGE_PACK_REFS_PRESERVED").toBe(refs);
    expect(git(root, "log", "--all", "--format=%H")).toBe(history);
    expect(git(root, "reflog", "--all", "--format=%H")).toBe(reflog);
    expect(git(root, "show", "HEAD:chart.bin")).toHaveLength(8192);
  } finally {
    cleanup(root);
  }
});

test("storage pack on a repository with no objects yet is complete, not unavailable maintenance (#3375)", async () => {
  const root = makeTempBrain();
  try {
    git(root, "init");
    expect(git(root, "count-objects", "-v")).toContain("packs: 0\n");
    const result = await runCli(root, ["storage", "pack", "--json"]);
    expect(JSON.parse(result.stdout), "STORAGE_PACK_OBJECTLESS_COMPLETE").toMatchObject({
      state: "complete",
      packed: 0,
      reason: null,
    });
    expect(result.code).toBe(0);
  } finally {
    cleanup(root);
  }
});

test("packing on a genuinely full private tmpfs refuses before maintenance and preserves recovery bytes", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"),
    { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "odysseus-packing-full-"));
  const cli = join(import.meta.dir, "../src/cli/brain.ts");
  const source = `import {writeFileSync,openSync,writeSync,closeSync,existsSync,statfsSync} from "node:fs";
const root=${JSON.stringify(root)};
const env={...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1",GIT_OPTIONAL_LOCKS:"0"};
function git(...args){const p=Bun.spawnSync(["git","-C",root,...args],{env,stdout:"pipe",stderr:"pipe"});if(p.exitCode)throw Error(p.stderr.toString());return p.stdout.toString();}
writeFileSync(root+"/brain.config.ts","export default {};\\n");writeFileSync(root+"/recovery.txt","Odysseus retains the chart.");git("init");git("add",".");git("-c","user.name=Odysseus","-c","user.email=odysseus@example.invalid","-c","commit.gpgsign=false","commit","-m","Ithaca");const before=git("show-ref");
const fd=openSync(root+"/occupied","wx");try{for(let i=0;i<4096;i++)writeSync(fd,Buffer.alloc(4096));}catch(error){if(error.code!=="ENOSPC")throw error;}finally{closeSync(fd);}
if(statfsSync(root).bavail!==0)throw Error("volume did not fill");
const p=Bun.spawnSync([process.execPath,${JSON.stringify(cli)},"storage","pack","--json"],{env:{...env,BRAIN_ROOT:root},stdout:"pipe",stderr:"pipe"});
console.log(JSON.stringify({code:p.exitCode,out:p.stdout.toString(),err:p.stderr.toString(),sameRefs:before===git("show-ref"),retained:existsSync(root+"/recovery.txt")}));`;
  try {
    const child = Bun.spawn(
      [
        "bwrap",
        "--unshare-user",
        "--unshare-net",
        "--bind",
        "/",
        "/",
        "--size",
        "1048576",
        "--tmpfs",
        root,
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        process.execPath,
        "--config=/dev/null",
        "--no-env-file",
        "-e",
        source,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code, err).toBe(0);
    const result = JSON.parse(out) as {
      code: number;
      out: string;
      err: string;
      sameRefs: boolean;
      retained: boolean;
    };
    expect(result.code, result.err).toBe(2);
    expect(JSON.parse(result.out), "STORAGE_PACK_ZERO_SPACE_REFUSAL").toMatchObject({
      state: "refused",
      reason: "no_space",
      packed: null,
      headroom: { availableBytes: 0 },
    });
    expect(result.sameRefs).toBe(true);
    expect(result.retained).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Git words its own pack-write refusal "Out of diskspace", not ENOSPC (#3357).
test("a git pack write that runs out of space is no_space, not unavailable maintenance", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"),
    { tmpdir } = await import("node:os");
  const root = makeTempBrain(),
    bin = mkdtempSync(join(tmpdir(), "odysseus-git-enospc-"));
  try {
    const init = Bun.spawnSync(["git", "-C", root, "init", "-q"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(init.exitCode, init.stderr.toString()).toBe(0);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = maintenance ]; then
    echo "fatal: sha1 file '.git/objects/pack/tmp_pack_Ithaca' write error. Out of diskspace" >&2
    exit 128
  fi
done
exec '${Bun.which("git")}' "$@"
`,
      { mode: 0o755 },
    );
    const result = await runCli(root, ["storage", "pack", "--json"], {
      PATH: `${bin}:${keylessEnv(root).PATH}`,
    });
    expect(result.code, result.stderr).toBe(2);
    expect(JSON.parse(result.stdout), "STORAGE_PACK_GIT_OUT_OF_DISKSPACE").toMatchObject({
      state: "partial",
      reason: "no_space",
    });
  } finally {
    cleanup(root);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("storage packing dry run reports its plan and garbage without packing", async () => {
  const root = makeTempBrain();
  try {
    git(root, "init", "-q");
    const blob = Bun.spawnSync(["git", "-C", root, "hash-object", "-w", "--stdin"], {
      stdin: Buffer.from("Ithaca"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(blob.exitCode).toBe(0);
    const before = git(root, "count-objects", "-v");
    const result = await runCli(root, ["storage", "pack", "--dry-run", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: "complete",
      packed: null,
      garbage: { count: 0, bytes: 0 },
      headroom: { requiredBytes: null, packingRequiredBytes: expect.any(Number) },
    });
    expect(git(root, "count-objects", "-v"), "PACK_DRY_RUN_WRITES_NOTHING").toBe(before);
  } finally {
    cleanup(root);
  }
});

test("a loose-only Git repository may create its pack directory during maintenance", async () => {
  const root = makeTempBrain();
  try {
    expect(Bun.spawnSync(["git", "-C", root, "init", "-q"]).exitCode).toBe(0);
    const object = Bun.spawnSync(["git", "-C", root, "hash-object", "-w", "--stdin"], {
      stdin: Buffer.from("Ithaca harbour"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(object.exitCode).toBe(0);
    rmSync(join(root, ".git/objects/pack"), { recursive: true });
    const result = await runCli(root, ["storage", "pack", "--json"]);
    expect(result.code, "LOOSE_ONLY_PACK_DIRECTORY_CREATED").toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ state: "complete", packed: 1 });
  } finally {
    cleanup(root);
  }
});
test("human packing dry run describes the plan", async () => {
  const root = makeTempBrain();
  try {
    expect(Bun.spawnSync(["git", "-C", root, "init", "-q"]).exitCode).toBe(0);
    const result = await runCli(root, ["storage", "pack", "--dry-run", "--human"]);
    expect(result.code).toBe(0);
    expect(result.stdout, "PACK_DRY_RUN_DESCRIBES_PLAN").toMatch(
      /Packing plan: requires \d+ bytes; available \d+ bytes. No packing performed/,
    );
    expect(result.stdout).not.toContain("Packed null");
  } finally {
    cleanup(root);
  }
});
