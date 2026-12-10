import { expect, test } from "bun:test";
import { until } from "../../tests/helpers/until";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUILD_INPUTS, copyScriptClosure } from "../../tests/helpers/script-closure";

const repo = resolve(import.meta.dir, "../..");
function receipts(root: string) {
  const directory = join(root, "tmp");
  return existsSync(directory)
    ? readdirSync(directory)
        .filter((name) => /^build-\d+-[0-9a-f-]{36}-probe\.json$/.test(name))
        .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")))
    : [];
}

type StorageFailure = "startup" | "after-spawn";
function storageFailurePreload(root: string, point?: StorageFailure): string[] {
  if (!point) return [];
  const path = join(root, "receipt-storage-preload.ts");
  writeFileSync(
    path,
    `import fs from "node:fs";
import {mock} from "bun:test";
let launched=false, blocked=false;
const spawn=Bun.spawn;Bun.spawn=(...args)=>{const child=spawn(...args);if(Array.isArray(args[0]) && args[0].includes("tsc"))launched=true;return child};
const write=fs.writeFileSync;mock.module("node:fs",()=>({...fs,writeFileSync:(path,...args)=>{
  if(!blocked && /^build-[0-9]+-[0-9a-f-]{36}-probe[.]json[.]writing$/.test(String(path).split("/").at(-1) ?? "") && (${JSON.stringify(point)}==="startup" || launched)) {
    blocked=true;fs.mkdirSync(path); // Actual EISDIR on the original filesystem write.
  }
  return write(path,...args);
}}));
`,
  );
  return ["--preload", path];
}

/** Actual installed compiler, fixed fixture barrier after the successful peer compile. */
async function compilerDrain(storageFailure?: StorageFailure) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-compiler-drain-"));
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  const release = join(root, "release");
  try {
    mkdirSync(join(root, "scripts"));
    copyScriptClosure(root, ["scripts/build.ts"], BUILD_INPUTS);
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    const wrapper = join(root, "node_modules/.bin/tsc");
    writeFileSync(
      wrapper,
      `#!${process.execPath}
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
const args=process.argv.slice(2), directory=dirname(args[args.indexOf("-p")+1]), name=basename(directory);
// Publish contents before existence signals that a PID or exit code is readable.
const started=join(${JSON.stringify(root)},name+"-started");
writeFileSync(started+".writing", String(process.pid));
renameSync(started+".writing",started);
const compiler=Bun.spawn([process.execPath,${JSON.stringify(join(repo, "node_modules/typescript/bin/tsc"))},...args],{stdout:"inherit",stderr:"inherit"});
const code=await compiler.exited;
const exited=join(${JSON.stringify(root)},name+"-exited");
writeFileSync(exited+".writing",String(code));
renameSync(exited+".writing",exited);
if(name==="beta" && code===0){writeFileSync(join(${JSON.stringify(root)},"peer-ready"),"");while(!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);writeFileSync(join(${JSON.stringify(root)},"peer-drained"),"");}
process.exitCode=code;
`,
    );
    chmodSync(wrapper, 0o755);
    for (const name of ["alpha", "beta", "gamma"]) {
      const directory = join(root, "packages", name);
      mkdirSync(join(directory, "src"), { recursive: true });
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({
          name: `@fixture/${name}`,
          version: "1.0.0",
          ...(name === "gamma"
            ? { optionalDependencies: { "@fixture/alpha": "workspace:*" } }
            : {}),
        }),
      );
      writeFileSync(
        join(directory, "tsconfig.build.json"),
        JSON.stringify({
          compilerOptions: {
            rootDir: "src",
            outDir: "dist",
            target: "ESNext",
            module: "ESNext",
            types: [],
            declaration: true,
            skipLibCheck: true,
          },
          include: ["src"],
        }),
      );
      writeFileSync(
        join(directory, "src/index.ts"),
        name === "alpha" ? "export const value: string = 1;\n" : "export const value = 1;\n",
      );
    }
    child = Bun.spawn(
      [
        process.execPath,
        ...storageFailurePreload(root, storageFailure),
        "scripts/build.ts",
        "--jobs=2",
      ],
      { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const output = new Response(child.stdout).text(),
      error = new Response(child.stderr).text();
    let exited = false;
    void child.exited.then(() => {
      exited = true;
    });
    await until(
      () => existsSync(join(root, "peer-ready")) || exited,
      "peer-ready or early exit",
      15_000,
    );
    const peerReady = existsSync(join(root, "peer-ready"));
    if (!peerReady && exited) writeFileSync(release, "");
    expect(
      peerReady,
      `REAL_COMPILER_PEER_REACHED_RELEASE_BARRIER${exited ? (await output) + (await error) : ""}`,
    ).toBe(true);
    if (!storageFailure) {
      const running = receipts(root);
      expect(running.length, "EXACTLY_ONE_EXECUTING_BUILD_OWNER_RECEIPT").toBe(1);
      expect(running[0].state, "LIVE_PEER_RECEIPT_REMAINS_PARTIAL").toBe("running");
      expect(
        running[0].packages.find((pkg: { name: string }) => pkg.name === "beta").children[0].code,
      ).toBeUndefined();
    }
    // The window starts only once alpha's compiler has actually failed, so it
    // always follows the error it is about.
    await until(
      () => existsSync(join(root, "alpha-exited")) || exited,
      "alpha-exited or early exit",
      15_000,
    );
    expect(
      existsSync(join(root, "alpha-exited")) && readFileSync(join(root, "alpha-exited"), "utf8"),
      "FAILING_COMPILER_EXITED_BEFORE_WINDOW",
    ).toBe("2");
    // Kept real time: a negative observation. A build that stopped waiting for
    // its live peer would report alpha's failure and exit as a process. Correct
    // code never exits here, so nothing marks the moment; 300 ms is the window
    // in which that exit would be observed.
    await Bun.sleep(300);
    expect(exited, "PARALLEL_BUILD_WAITS_LIVE_COMPILER_PEER_AFTER_ERROR").toBe(false);
    writeFileSync(release, "");
    const code = await child.exited;
    const [out, err] = await Promise.all([output, error]);
    expect(code, err).toBe(2);
    expect(out).toContain("TS2322");
    expect(err).toContain("packages/alpha: compiler exited 2");
    expect(existsSync(join(root, "peer-drained"))).toBe(true);
    expect(
      existsSync(join(root, "gamma-started")),
      "DEPENDENT_NOT_STARTED_AFTER_COMPILER_FAILURE",
    ).toBe(false);
    expect(readFileSync(join(root, "packages/beta/dist/index.js"), "utf8")).toContain(
      "export const value",
    );
    if (storageFailure) {
      expect(
        err.split('"kind":"workspace-build-receipt-unavailable"').length - 1,
        "FAILED_COMPILER_EXIT_AND_PEER_DRAIN_SURVIVE_RECEIPT_IO_FAILURE",
      ).toBe(1);
    } else {
      const [receipt] = receipts(root);
      expect(receipt.state).toBe("complete");
      expect(receipt.success).toBe(false);
      expect(receipt.code).toBe(2);
      expect(receipt.jobs).toBe(2);
      expect(receipt.mode).toBe("full");
      expect(
        receipt.packages.map((pkg: { name: string; state: string }) => [pkg.name, pkg.state]),
      ).toEqual([
        ["alpha", "failed"],
        ["beta", "complete"],
        ["gamma", "pending"],
      ]);
      expect(
        receipt.packages.flatMap((pkg: { children: { code: number }[] }) =>
          pkg.children.map((child) => child.code),
        ),
      ).toEqual([2, 0]);
    }
  } finally {
    writeFileSync(release, "");
    if (child) await child.exited;
    // An early-exit mutation must also release and observe the owned peer,
    // rather than remove its fixture while the compiler wrapper is alive.
    const peer = join(root, "beta-started");
    if (existsSync(peer)) {
      const pid = Number(readFileSync(peer, "utf8"));
      const proc = `/proc/${pid}/stat`;
      const identity = () => {
        try {
          return readFileSync(proc, "utf8").split(") ").at(-1)!.split(" ");
        } catch {
          return undefined;
        }
      };
      const start = identity()?.[19];
      let current = identity();
      await until(
        () => {
          current = identity();
          return !current || current[19] !== start || current[0] === "Z";
        },
        "OWNED_COMPILER_PEER_EXIT_CONFIRMED",
        5_000,
      );
      expect(
        !current || current[19] !== start || current[0] === "Z",
        "OWNED_COMPILER_PEER_EXIT_CONFIRMED",
      ).toBe(true);
    }
    rmSync(root, { recursive: true, force: true });
  }
}

async function successfulBuild(storageFailure?: StorageFailure) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-compiler-levels-"));
  try {
    mkdirSync(join(root, "scripts"));
    copyScriptClosure(root, ["scripts/build.ts"], BUILD_INPUTS);
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    const wrapper = join(root, "node_modules/.bin/tsc");
    // The optional dependency holds until a peer has finished and its slot has
    // been refilled. Correct order refills it with the other peer; a consumer
    // started there instead compiles, and fails, before the dependency's output
    // exists. Both peers are ready from the start, so with two jobs a correct
    // order never waits on the consumer.
    writeFileSync(
      wrapper,
      `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
const args=process.argv.slice(2), name=basename(dirname(args[args.indexOf("-p")+1]));
const marker=(package_,state)=>join(${JSON.stringify(root)},package_+"-"+state);
writeFileSync(marker(name,"started"),"");
if(name==="z-dependency"){
  const peers=["b-peer","c-peer"];
  // Bounded by the owning test process: once it is gone, this hold ends.
  while(!(peers.some(peer=>existsSync(marker(peer,"done"))) && (peers.every(peer=>existsSync(marker(peer,"started"))) || existsSync(marker("a-consumer","done"))))){
    if(!existsSync("/proc/${process.pid}")){console.error("NO_PEER_SLOT_REFILLED_BEFORE_THE_DEPENDENCY");process.exit(3);}
    await Bun.sleep(5);
  }
}
const compiler=Bun.spawn([process.execPath,${JSON.stringify(join(repo, "node_modules/typescript/bin/tsc"))},...args],{stdout:"inherit",stderr:"inherit"});
process.exitCode=await compiler.exited;
writeFileSync(marker(name,"done"),String(process.exitCode));
`,
    );
    chmodSync(wrapper, 0o755);
    for (const name of ["a-consumer", "b-peer", "c-peer", "z-dependency"]) {
      const directory = join(root, "packages", name);
      mkdirSync(join(directory, "src"), { recursive: true });
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({
          name: `@fixture/${name}`,
          version: "1.0.0",
          ...(name === "a-consumer"
            ? { optionalDependencies: { "@fixture/z-dependency": "workspace:*" } }
            : {}),
          ...(name === "z-dependency" ? { peerDependencies: { "@fixture/a-consumer": "*" } } : {}),
        }),
      );
      writeFileSync(
        join(directory, "tsconfig.build.json"),
        JSON.stringify({
          compilerOptions: {
            rootDir: "src",
            outDir: "dist",
            target: "ESNext",
            module: "ESNext",
            moduleResolution: "Bundler",
            types: [],
            declaration: true,
            skipLibCheck: true,
          },
          include: ["src"],
        }),
      );
      writeFileSync(
        join(directory, "src/index.ts"),
        name === "a-consumer"
          ? 'export { value } from "../../z-dependency/dist/index.js";\n'
          : "export const value = 1;\n",
      );
    }
    const dry = Bun.spawn([process.execPath, "scripts/build.ts", "--dry-run"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [dryCode, , dryError] = await Promise.all([
      dry.exited,
      new Response(dry.stdout).text(),
      new Response(dry.stderr).text(),
    ]);
    expect(dryCode, dryError).toBe(0);
    expect(receipts(root), "DRY_RUN_HAS_NO_BUILD_OWNER_RECEIPT").toHaveLength(0);
    const child = Bun.spawn(
      [
        process.execPath,
        ...storageFailurePreload(root, storageFailure),
        "scripts/build.ts",
        "--for",
        "a-consumer,b-peer,c-peer",
        "--jobs=2",
      ],
      { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, `OPTIONAL_DEPENDENCY_FINISHED_BEFORE_CONSUMER\n${out}\n${err}`).toBe(0);
    expect(readFileSync(join(root, "packages/a-consumer/dist/index.d.ts"), "utf8")).toContain(
      "z-dependency/dist",
    );
    expect(existsSync(join(root, "packages/b-peer/dist/index.js"))).toBe(true);
    if (storageFailure) {
      expect(
        err.split('"kind":"workspace-build-receipt-unavailable"').length - 1,
        "SUCCESSFUL_BUILD_EXIT_SURVIVES_RECEIPT_IO_FAILURE",
      ).toBe(1);
    } else {
      const completed = receipts(root);
      expect(completed.length, "EXACTLY_ONE_EXECUTING_BUILD_OWNER_RECEIPT").toBe(1);
      expect(completed[0].success).toBe(true);
      expect(completed[0].state).toBe("complete");
      expect(completed[0].jobs).toBe(2);
      expect(completed[0].mode).toBe("subset");
      expect(
        completed[0].packages
          .map((pkg: { name: string; state: string; children: { code: number }[] }) => [
            pkg.name,
            pkg.state,
            pkg.children.map((child) => child.code),
          ])
          .sort(),
        "EVERY_BUILT_PACKAGE_COMPLETES_WITH_ONE_SUCCESSFUL_COMPILER",
      ).toEqual([
        ["a-consumer", "complete", [0]],
        ["b-peer", "complete", [0]],
        ["c-peer", "complete", [0]],
        ["z-dependency", "complete", [0]],
      ]);
      expect(JSON.stringify(completed), "BUILD_RECEIPT_OMITS_HOST_PATHS").not.toContain(root);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("parallel build preserves named compiler exit 2 and drains its started peer", () =>
  compilerDrain());
test("parallel optional dependency finishes before a lexical-first consumer, despite a peer cycle", () =>
  successfulBuild());
for (const point of ["startup", "after-spawn"] as const) {
  test(`receipt storage failure at ${point} preserves the compiler error and held peer drain`, () =>
    compilerDrain(point));
  test(`receipt storage failure at ${point} preserves a successful actual compiler build`, () =>
    successfulBuild(point));
}

test("dynamic DAG queue starts a ready dependent without waiting for an unrelated slow peer", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-dynamic-dag-"));
  try {
    mkdirSync(join(root, "scripts"));
    copyScriptClosure(root, ["scripts/build.ts"], BUILD_INPUTS);
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    const wrapper = join(root, "node_modules/.bin/tsc");
    // `slow-root` waits until `fast-child` (which depends only on `fast-root`) has started.
    // A level-barrier scheduler cannot start `fast-child` until `slow-root` finishes, so it
    // would deadlock until the parent exits; the dynamic DAG queue starts `fast-child` as
    // soon as `fast-root` finishes and overlaps it with `slow-root`.
    writeFileSync(
      wrapper,
      `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
const args=process.argv.slice(2), name=basename(dirname(args[args.indexOf("-p")+1]));
const marker=(pkg,state)=>join(${JSON.stringify(root)},pkg+"-"+state);
writeFileSync(marker(name,"started"),"");
if(name==="slow-root"){
  while(!existsSync(marker("fast-child","started"))){
    if(!existsSync("/proc/${process.pid}")){console.error("DEPENDENT_STALLED_ON_LEVEL_BARRIER");process.exit(3);}
    await Bun.sleep(5);
  }
}
const compiler=Bun.spawn([process.execPath,${JSON.stringify(join(repo, "node_modules/typescript/bin/tsc"))},...args],{stdout:"inherit",stderr:"inherit"});
process.exitCode=await compiler.exited;
writeFileSync(marker(name,"done"),String(process.exitCode));
`,
    );
    chmodSync(wrapper, 0o755);
    for (const [name, deps] of [
      ["fast-root", {}],
      ["slow-root", {}],
      ["fast-child", { "@fixture/fast-root": "workspace:*" }],
    ] as const) {
      const directory = join(root, "packages", name);
      mkdirSync(join(directory, "src"), { recursive: true });
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({ name: `@fixture/${name}`, version: "1.0.0", dependencies: deps }),
      );
      writeFileSync(
        join(directory, "tsconfig.build.json"),
        JSON.stringify({
          compilerOptions: {
            rootDir: "src",
            outDir: "dist",
            target: "ESNext",
            module: "ESNext",
            types: [],
            declaration: true,
            skipLibCheck: true,
          },
          include: ["src"],
        }),
      );
      writeFileSync(join(directory, "src/index.ts"), "export const value = 1;\n");
    }
    const child = Bun.spawn([process.execPath, "scripts/build.ts", "--jobs=2"], {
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
    expect(code, `DYNAMIC_DAG_OVERLAPPED_DEPENDENT\n${out}\n${err}`).toBe(0);
    expect(existsSync(join(root, "fast-child-done"))).toBe(true);
    expect(existsSync(join(root, "slow-root-done"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
