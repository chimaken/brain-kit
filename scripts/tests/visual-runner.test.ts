import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { diagramSourceSetup, diagramSourceDomains } from "../diagram-export-source.mjs";
import { DIAGRAM_EXPORT_SPEC, selectDiagramExportProjects } from "../diagram-export-producer.mjs";
import { verifySharedDiagramProducerReceipt } from "../../packages/ui-react/tests/browser/diagram-export-command.ts";

const roots: string[] = [];
const node = Bun.which("node");
if (!node) throw new Error("visual runner tests require Node, as does the pinned browser image");
const projects = [
  "storybook",
  "storybook-light",
  "visual",
  "rank-footer-touch",
  "module-settings",
  "subjects",
  "dictation",
  "rail-fine",
  "rail-coarse",
  "rail-mixed",
  "keyboard-hints-live",
  "diagrams-chromium",
  "diagrams-webkit",
];
type Call = { command: string; args: string[]; cwd: string };

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function invoke(
  args: string[],
  exit = 0,
  imageState: "warm" | "cold" | "drift" = "warm",
  nativeExit = 0,
  nativeOutput: "complete" | "missing-origin-pdf" = "complete",
  options: {
    vitestList?: Array<{ projectName: string; file: string }> | "empty" | "malformed" | "fail";
    shardCosts?: Record<string, number>;
    repeatPlanJson?: string;
  } = {},
) {
  const root = await mkdtemp(resolve(tmpdir(), "brain-visual-runner-"));
  roots.push(root);
  for (const path of ["scripts/captures", "packages/ui-kit", "node_modules/vitest", "commands"]) {
    await mkdir(resolve(root, path), { recursive: true });
  }
  // Run the real source preparer as well as the wrapper. Its tiny tracked
  // fixture owns every Git/configuration input. Docker below records routing;
  // actual native exports have separate pinned-container runtime proof.
  for (const file of [
    ...diagramSourceSetup,
    ...diagramSourceDomains.map((name) => `packages/${name}/package.json`),
  ]) {
    await mkdir(dirname(resolve(root, file)), { recursive: true });
    await copyFile(resolve(import.meta.dir, "../..", file), resolve(root, file));
  }
  // Host-only modules loaded dynamically outside the container.
  await copyFile(
    resolve(import.meta.dir, "../host-admission.mjs"),
    resolve(root, "scripts/host-admission.mjs"),
  );
  await copyFile(
    resolve(import.meta.dir, "../browser-shards.mjs"),
    resolve(root, "scripts/browser-shards.mjs"),
  );
  if (options.shardCosts) {
    await writeFile(
      resolve(root, "scripts/browser-shard-costs.json"),
      JSON.stringify({ seconds: options.shardCosts }),
    );
  }
  if (options.repeatPlanJson !== undefined) {
    const planFlag = args
      .find((a) => a.startsWith("--repeat-plan="))
      ?.slice("--repeat-plan=".length);
    if (planFlag) {
      await mkdir(dirname(resolve(root, planFlag)), { recursive: true });
      await writeFile(resolve(root, planFlag), options.repeatPlanJson);
    }
  }
  for (const domain of diagramSourceDomains) {
    const manifest = JSON.parse(
      await readFile(resolve(root, `packages/${domain}/package.json`), "utf8"),
    );
    const alias = resolve(root, "node_modules", manifest.name);
    await mkdir(dirname(alias), { recursive: true });
    await symlink(resolve(root, "packages", domain), alias);
  }
  const git = Bun.which("git");
  if (!git) throw new Error("visual runner source preparation requires Git");
  await symlink(git, resolve(root, "commands/git"));
  const gitEnv = {
    PATH: resolve(root, "commands"),
    HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: resolve(root, "template"),
  };
  await mkdir(resolve(root, "template"));
  for (const args of [
    ["init", "-q"],
    ["add", "scripts", "packages", "package.json", "bun.lock", "tsconfig.json", "bunfig.toml"],
    [
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "owned wrapper source fixture",
    ],
  ]) {
    const result = Bun.spawnSync([git, ...args], {
      cwd: root,
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode) throw Error(result.stderr.toString());
  }
  const flock = Bun.which("flock");
  if (!flock) throw new Error("visual runner tests require flock");
  await symlink(flock, resolve(root, "commands/flock"));
  const tar = Bun.which("tar");
  if (!tar) throw new Error("visual runner volume transport requires tar");
  await symlink(tar, resolve(root, "commands/tar"));
  await writeFile(resolve(root, "scripts/captures/font-lock.json"), "{}\n");
  await writeFile(
    resolve(root, "node_modules/vitest/package.json"),
    JSON.stringify({ name: "vitest", version: "1.0.0" }),
  );
  const log = resolve(root, "calls.jsonl");
  const record = `import { appendFileSync } from "node:fs";
    appendFileSync(process.env.RUNNER_LOG, JSON.stringify({command: COMMAND,
      args: process.argv.slice(2), cwd: process.cwd()}) + "\\n");`;
  const vitestListSpec =
    options.vitestList === undefined
      ? "fail"
      : Array.isArray(options.vitestList)
        ? options.vitestList.map((entry) => ({
            projectName: entry.projectName,
            file: entry.file.startsWith("/") ? entry.file : resolve(root, entry.file),
          }))
        : options.vitestList;
  const vitestListHandler = `import { writeFileSync as vitestWriteFileSync } from "node:fs";
    if (process.argv[2] === "list") {
      const jsonArg = process.argv.find((a) => a.startsWith("--json="));
      const spec = ${JSON.stringify(vitestListSpec)};
      if (spec === "fail" || !jsonArg) process.exit(1);
      const outPath = jsonArg.slice("--json=".length);
      if (spec === "malformed") { vitestWriteFileSync(outPath, "{bad"); process.exit(0); }
      if (spec === "empty") { vitestWriteFileSync(outPath, "[]"); process.exit(0); }
      vitestWriteFileSync(outPath, JSON.stringify(spec));
      process.exit(0);
    }
    `;
  await writeFile(
    resolve(root, "node_modules/vitest/vitest.mjs"),
    vitestListHandler +
      record.replace("COMMAND", '"vitest"') +
      "process.exit(Number(process.env.RUNNER_EXIT));",
  );
  // A stand-in for the container side of the browser repetition gate (#4163), recorded like Vitest.
  await writeFile(
    resolve(root, "scripts/browser-determinism-inside.mjs"),
    record.replace("COMMAND", '"repeat"') + "process.exit(Number(process.env.RUNNER_EXIT));",
  );
  for (const command of ["bun", "docker"]) {
    const script = resolve(root, "commands", command);
    const docker =
      command === "docker"
        ? `
      import { spawnSync } from "node:child_process";
      import { dirname, resolve } from "node:path";
      const argv = process.argv.slice(2);
      const image = argv.findIndex((arg) => arg.startsWith("mcr.microsoft.com/playwright@sha256:"));
      let entry = image + 1;
      if (argv[entry] === "python3" && argv[entry + 1] === "-c") entry += 5;
      if (image < 0 || argv[entry] !== "node" || argv[entry + 1] !== "scripts/visual.mjs") process.exit(91);
      const child = spawnSync(process.execPath,
        [resolve(process.env.RUNNER_ROOT, "scripts/visual.mjs"), ...argv.slice(entry + 2)],
        {env: process.env, stdio: "inherit"});
      process.exit(child.status ?? 92);`
        : "";
    const nativeRouting =
      command === "docker"
        ? `
      import * as nativeFs from "node:fs";
      import {join as nativeJoin} from "node:path";
      import {spawnSync as nativeSpawn} from "node:child_process";
      import assert from "node:assert/strict";
      const nativeArgs=process.argv.slice(2), nativeRoot=process.env.RUNNER_ROOT;
      const store=nativeJoin(nativeRoot,"docker-state");
      const volumePath=name=>{assert(/^brain-kit-native-[a-z0-9-]+$/.test(name));return nativeJoin(store,"volumes",name);};
      const containerPath=name=>{assert(/^brain-kit-native-[a-z0-9-]+$/.test(name));return nativeJoin(store,"containers",name);};
      const nativeRecord=()=>nativeFs.appendFileSync(nativeJoin(nativeRoot,"native-calls.jsonl"),JSON.stringify(nativeArgs)+"\\n");
      const mounts=()=>nativeArgs.flatMap((arg,index)=>arg==="--mount"?[Object.fromEntries(nativeArgs[index+1].split(",").map(part=>part.split("=")))]:[]);
      const finish=()=>{nativeRecord();process.exit(0);};
      if(nativeArgs[0]==="volume"){
        const location=volumePath(nativeArgs[2]);
        if(nativeArgs[1]==="create")nativeFs.mkdirSync(location,{recursive:true});
        else {assert.equal(nativeArgs[1],"rm");nativeFs.rmSync(location,{recursive:true});}
        finish();
      }
      if(nativeArgs[0]==="run"&&nativeArgs.includes("/inputs")){
        for(const flag of ["--rm","--interactive","--pull=never","--network=none","--read-only"])assert(nativeArgs.includes(flag));
        const [mount]=mounts();assert.equal(mount.type,"volume");assert.equal(mount.target,"/inputs");
        assert(nativeArgs.includes(imageRef));
        const unpack=nativeSpawn("tar",["-xf","-","-C",volumePath(mount.source)],{stdio:[0,"pipe","pipe"]});
        assert.equal(unpack.status,0,unpack.stderr?.toString());finish();
      }
      if(nativeArgs[0]==="create"){
        for(const flag of ["--pull=never","--network=none","--read-only","--user","--tmpfs"])assert(nativeArgs.includes(flag));
        assert(nativeArgs.includes(imageRef));assert(nativeArgs.includes("/native-runtime/bun"));
        const mounted=mounts();assert.equal(mounted.length,4);
        for(const mount of mounted){assert.equal(mount.type,"volume");assert(nativeFs.statSync(volumePath(mount.source)).isDirectory());}
        const source=mounted.find(mount=>mount.target===nativeArgs[nativeArgs.indexOf("-w")+1]);
        const runtime=mounted.find(mount=>mount.target==="/native-runtime");
        const modules=mounted.find(mount=>mount.target===nativeJoin(nativeRoot,"node_modules"));
        assert(source&&runtime&&modules);for(const mount of [source,runtime,modules])assert("readonly" in mount);
        assert(nativeFs.readFileSync(nativeJoin(volumePath(source.source),"scripts/visual.mjs")).equals(nativeFs.readFileSync(nativeJoin(nativeRoot,"scripts/visual.mjs"))));
        assert(!nativeFs.existsSync(nativeJoin(volumePath(source.source),"README.md")));
        assert(!nativeFs.existsSync(nativeJoin(volumePath(source.source),"ambient-canary")));
        assert(nativeFs.readFileSync(nativeJoin(volumePath(runtime.source),"bun")).equals(nativeFs.readFileSync(nativeJoin(nativeRoot,"commands/bun"))));
        assert.equal(JSON.parse(nativeFs.readFileSync(nativeJoin(volumePath(modules.source),"vitest/package.json"))).name,"vitest");
        const name=nativeArgs[nativeArgs.indexOf("--name")+1];
        nativeFs.mkdirSync(nativeJoin(store,"containers"),{recursive:true});
        nativeFs.writeFileSync(containerPath(name),JSON.stringify({mounted,exit:null}));finish();
      }
      if(["start","inspect","cp","rm"].includes(nativeArgs[0])){
        const name=nativeArgs[0]==="cp"?nativeArgs[1].split(":")[0]:nativeArgs.at(-1);
        const location=containerPath(name),state=JSON.parse(nativeFs.readFileSync(location));
        const output=volumePath(state.mounted.find(mount=>mount.target==="/proof").source);
        if(nativeArgs[0]==="start"){
          assert.deepEqual(nativeArgs.slice(0,2),["start","--attach"]);
          for(const format of ["svg","png","pdf"])nativeFs.writeFileSync(nativeJoin(output,"release."+format),"owned volume output "+format);
          for(const format of ["svg","png","pdf"]){
            if(format!=="pdf"||${JSON.stringify(nativeOutput)}!=="missing-origin-pdf")nativeFs.writeFileSync(nativeJoin(output,"origin."+format),"owned origin volume output "+format);
          }
          const release=["png","pdf"].map(format=>({format,bytes:Buffer.byteLength("owned volume output "+format)}));
          const origin=["svg","png","pdf"].map(format=>({format,bytes:Buffer.byteLength("owned origin volume output "+format)}));
          state.exit=Number(process.env.NATIVE_EXIT);nativeFs.writeFileSync(location,JSON.stringify(state));console.log(JSON.stringify({release,origin}));
        }else if(nativeArgs[0]==="inspect"){
          assert.equal(nativeArgs[2],"{{.State.ExitCode}}");assert.notEqual(state.exit,null);console.log(state.exit);
        }else if(nativeArgs[0]==="cp"){
          assert.equal(nativeArgs[1],name+":/proof/.");assert.notEqual(state.exit,null);
          nativeFs.cpSync(output,nativeArgs[2],{recursive:true});
        }else {assert.equal(nativeArgs[1],"--force");nativeFs.rmSync(location);}
        finish();
      }
    `
        : "";
    const bootstrap =
      command === "docker"
        ? `
      import * as imageFs from "node:fs";
      const imageArgs=process.argv.slice(2),imageRef="mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27";
      const recordImage=()=>imageFs.appendFileSync(process.env.RUNNER_ROOT+"/image-bootstrap.jsonl",JSON.stringify(imageArgs)+"\\n");
      if(imageArgs[0]==="image"&&imageArgs[1]==="inspect"){
        recordImage();
        if(${JSON.stringify(imageState)}==="cold"&&!imageFs.existsSync(process.env.RUNNER_ROOT+"/image-acquired"))process.exit(1);
        console.log(JSON.stringify([${JSON.stringify(imageState)}==="drift"?"mcr.microsoft.com/playwright@sha256:"+"0".repeat(64):imageRef]));process.exit(0);
      }
      if(imageArgs[0]==="pull"){
        recordImage();if(imageArgs[1]!==imageRef)process.exit(95);
        imageFs.writeFileSync(process.env.RUNNER_ROOT+"/image-acquired","acquired");process.exit(0);
      }
    `
        : "";
    await writeFile(
      script,
      `#!${node}\n` +
        bootstrap +
        nativeRouting +
        record.replace("COMMAND", JSON.stringify(command)) +
        docker,
    );
    await chmod(script, 0o755);
  }
  const child = Bun.spawn([node!, resolve(root, "scripts/visual.mjs"), ...args], {
    cwd: root,
    env: {
      ...gitEnv,
      RUNNER_ROOT: root,
      RUNNER_LOG: log,
      RUNNER_EXIT: String(exit),
      NATIVE_EXIT: String(nativeExit),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  let calls: Call[] = [];
  try {
    calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let bootstrapCalls: string[][] = [];
  try {
    bootstrapCalls = (await readFile(resolve(root, "image-bootstrap.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  } catch {
    /* Inside mode has no image bootstrap. */
  }
  return { root, code, stdout, stderr, calls, bootstrapCalls };
}

test("inside default serializes browser files in every configured project", async () => {
  const result = await invoke(["--inside"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.calls).toHaveLength(1);
  expect(result.calls[0]!.command).toBe("vitest");
  expect(result.calls[0]!.args).toEqual([
    "run",
    ...projects.map((project) => `--project=${project}`),
    "--browser.fileParallelism=false",
  ]);
  expect(result.calls[0]!.cwd).toBe(resolve(result.root, "packages/ui-kit"));
});

test("a repeat plan enters the same container and runs the repetition runner there in place of vitest run (#4163)", async () => {
  const plan = "--repeat-plan=tmp/browser-determinism/plan.json";
  const inside = await invoke(["--inside", "--project=rail-fine", plan], 7);
  // The runner's exit status is the launcher's, and Vitest's CLI is never started: the runner drives Vitest in-process.
  expect(inside.code, inside.stderr).toBe(7);
  expect(inside.calls).toEqual([
    {
      command: "repeat",
      args: ["tmp/browser-determinism/plan.json"],
      cwd: resolve(inside.root, "packages/ui-kit"),
    },
  ]);
  const local = await invoke(["--project=ui-react-layout", "--project=visual", plan]);
  expect(local.code, local.stderr).toBe(0);
  expect(
    local.calls.map((call) => call.command),
    "SAME_HOST_PATH_AS_ANY_BROWSER_RUN",
  ).toEqual(["bun", "docker", "repeat"]);
  const docker = local.calls[1]!.args;
  expect(docker.slice(docker.indexOf("--inside"))).toEqual([
    "--inside",
    "--project=ui-react-layout",
    "--project=visual",
    plan,
  ]);
  // The selected projects decide the network exactly as for an ordinary run of them.
  expect(docker, "LAYOUT_STAYS_OFFLINE").toContain("--network=none");
  expect(docker, "LAYOUT_KEEPS_ITS_OFFLINE_SIGNAL").not.toContain("--cap-add=NET_ADMIN");
  const visual = (await invoke(["--project=visual", plan])).calls[1]!.args;
  expect(visual, "VISUAL_STAYS_NETWORK_ISOLATED").toContain("--network=none");
  expect(visual, "VISUAL_KEEPS_ITS_ONLINE_SIGNAL_WITHOUT_EGRESS").toContain("--cap-add=NET_ADMIN");
});

test("a repeat plan names its projects and a file under tmp/, and nothing else that chooses files", async () => {
  const plan = "--repeat-plan=tmp/browser-determinism/plan.json";
  for (const args of [
    [plan],
    ["--project=visual", plan, "--shard=1/2"],
    ["--project=visual", plan, "--update"],
    ["--project=visual", plan, "--filter=Composer"],
    ["--project=visual", plan, plan],
    ["--project=visual", "--repeat-plan=packages/plan.json"],
    ["--project=visual", "--repeat-plan=tmp/../plan.json"],
  ]) {
    const refused = await invoke(args);
    expect([refused.code, refused.calls], args.join(" ")).toEqual([1, []]);
    expect(refused.stderr).toContain(
      "use --repeat-plan=tmp/<plan>.json once, with --project and no --update, --shard, --filter, --proof-report or scheduling override",
    );
  }
});

test("hosted proof adds project-aware case receipts while retaining human output and the runner failure", async () => {
  const result = await invoke(["--inside", "--project=ui-react-endurance", "--proof-report"], 7);
  expect(result.code, result.stderr).toBe(7);
  expect(result.calls[0]!.args).toEqual([
    "run",
    "--project=ui-react-endurance",
    "--browser.fileParallelism=false",
    "--reporter=default",
    `--reporter=${resolve(result.root, "scripts/proof-case-report.mjs")}`,
  ]);
});

test("local container path reaches the same default and preserves project, shard and update", async () => {
  const result = await invoke(["--project=visual", "--shard=1/2", "--update"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.calls.map((call) => call.command)).toEqual(["bun", "docker", "vitest"]);
  expect(result.calls[0]!.args).toEqual(["scripts/capture.ts", "--prepare-fonts"]);
  expect(result.calls[1]!.args).toContain("--inside");
  expect(result.calls[2]!.args).toEqual([
    "run",
    "--project=visual",
    "--browser.fileParallelism=false",
    "--update",
    "--shard=1/2",
  ]);
});

for (const inside of [true, false]) {
  test(`${inside ? "inside" : "local"} forwards an explicit parallel-file diagnostic override and exit status`, async () => {
    const result = await invoke(
      [...(inside ? ["--inside"] : []), "--browser.fileParallelism=true", "--shard=2/2"],
      7,
    );
    expect(result.code, result.stderr).toBe(7);
    const call = result.calls.at(-1)!;
    expect(call.command).toBe("vitest");
    expect(call.args).toEqual([
      "run",
      ...projects.map((project) => `--project=${project}`),
      "--browser.fileParallelism=true",
      "--shard=2/2",
    ]);
  });
}

test("an explicit sequential-file control is forwarded once", async () => {
  const result = await invoke(["--inside", "--browser.fileParallelism=false"]);
  expect(result.code, result.stderr).toBe(0);
  expect(
    result.calls[0]!.args.filter((arg) => arg.startsWith("--browser.fileParallelism")),
  ).toEqual(["--browser.fileParallelism=false"]);
});

for (const args of [
  ["--browser.fileParallelism"],
  ["--browser.fileParallelism=maybe"],
  ["--browser.fileParallelism=false", "--browser.fileParallelism=true"],
]) {
  test(`rejects ambiguous scheduling before starting any command: ${args.join(" ")}`, async () => {
    const result = await invoke(args);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain(
      "use --browser.fileParallelism=true or --browser.fileParallelism=false once",
    );
    expect(result.calls).toEqual([]);
  });
}

for (const inside of [true, false]) {
  test(`${inside ? "inside" : "local"} forwards focused file filters and preserves failing exit`, async () => {
    const result = await invoke(
      [
        ...(inside ? ["--inside"] : []),
        "--project=storybook",
        "--project=storybook-light",
        "--filter=Composer.stories",
        "--filter=ComposerRow.stories",
      ],
      7,
    );
    expect(result.code, result.stderr).toBe(7);
    expect(result.calls.at(-1)!.args).toEqual([
      "run",
      "--project=storybook",
      "--project=storybook-light",
      "--browser.fileParallelism=false",
      "Composer.stories",
      "ComposerRow.stories",
    ]);
  });
}
for (const filter of ["--filter", "--filter=", "--filter=--passWithNoTests"]) {
  test(`rejects empty or option-like file filter: ${filter}`, async () => {
    const result = await invoke([filter]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("use --filter=<nonempty file path fragment>");
    expect(result.calls).toEqual([]);
  });
}

test("cold execution provisions the exact manifest before either native or browser consumption", async () => {
  const result = await invoke(["--project=diagrams-chromium"], 0, "cold");
  expect(result.code, result.stderr).toBe(0);
  expect(
    result.bootstrapCalls.map((args) => args.slice(0, 2)),
    "COLD_IMAGE_IS_ACQUIRED_BEFORE_CONSUMPTION",
  ).toEqual([
    ["image", "inspect"],
    [
      "pull",
      "mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27",
    ],
    ["image", "inspect"],
  ]);
});
test("a mismatching manifest is refused before native source preparation", async () => {
  const result = await invoke(["--project=diagrams-chromium"], 0, "drift");
  expect(result.code).not.toBe(0);
  expect(result.stderr, "IMAGE_DRIFT_REFUSED_BEFORE_PRODUCER").toContain(
    "PINNED_VISUAL_IMAGE_DIGEST_MISMATCH",
  );
  expect(result.calls).toEqual([]);
  expect(await Bun.file(resolve(result.root, "tmp/diagram-export-source.json")).exists()).toBe(
    false,
  );
});

test("native volume handoff shares one Chromium producer across engines and drains only owned resources (#5181)", async () => {
  const result = await invoke(["--project=diagrams-chromium", "--project=diagrams-webkit"]);
  expect(result.code, result.stderr).toBe(0);
  const prepared = resolve(result.root, "tmp/diagram-export-native-prepared");
  const [session] = await readdir(prepared);
  expect(await readdir(resolve(prepared, session!)), "SHARED_PRODUCER_SINGLE_DIR").toEqual([
    "shared",
  ]);
  const output = resolve(prepared, session!, "shared");
  const receipt = JSON.parse(await readFile(resolve(output, "producer.json"), "utf8"));
  expect(receipt.version, "SHARED_PRODUCER_VERSION").toBe(2);
  expect(receipt.producer, "SHARED_PRODUCER_BROWSER").toBe("chromium");
  expect(receipt.engines, "SHARED_PRODUCER_ENGINES").toEqual(["chromium", "webkit"]);
  expect(receipt.artifacts.map((artifact: { format: string }) => artifact.format)).toEqual([
    "png",
    "pdf",
  ]);
  expect(receipt.origin.map((artifact: { format: string }) => artifact.format)).toEqual([
    "svg",
    "png",
    "pdf",
  ]);
  for (const format of ["svg", "png", "pdf"]) {
    const bytes = await readFile(resolve(output, `release.${format}`));
    expect(bytes.toString(), "COPIED_VOLUME_OUTPUT_REACHES_BROWSER_RECEIPT").toBe(
      `owned volume output ${format}`,
    );
    expect(receipt.files[`release.${format}`]).toBe(
      new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    );
    const origin = await readFile(resolve(output, `origin.${format}`));
    expect(origin.toString(), "ORIGIN_VOLUME_OUTPUT_REACHES_BROWSER_RECEIPT").toBe(
      `owned origin volume output ${format}`,
    );
    expect(receipt.files[`origin.${format}`], "ORIGIN_RECEIPT_HASH_BINDS_ACTUAL_COPIED_BYTES").toBe(
      new Bun.CryptoHasher("sha256").update(origin).digest("hex"),
    );
  }
  const nativeCalls = (await readFile(resolve(result.root, "native-calls.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(
    nativeCalls.filter((args) => args[0] === "create"),
    "SINGLE_SHARED_PRODUCER_CONTAINER",
  ).toHaveLength(1);
  expect(
    nativeCalls.filter((args) => args[0] === "start"),
    "SINGLE_SHARED_PRODUCER_START",
  ).toHaveLength(1);
  // Both browser engines accept the shared-producer receipt fail-closed.
  for (const engine of ["chromium", "webkit"]) {
    expect(verifySharedDiagramProducerReceipt(output, session!, engine).receipt.engines).toEqual([
      "chromium",
      "webkit",
    ]);
  }
  expect(result.calls.at(-1)!.command).toBe("vitest");
  expect(await readdir(resolve(result.root, "docker-state/volumes"))).toEqual([]);
  expect(await readdir(resolve(result.root, "docker-state/containers"))).toEqual([]);
});

test("shard and repeat-plan selection skips the producer when zero diagram-export specs are assigned, and fails closed on incomplete discovery (#5181)", async () => {
  const shardSpecs = [
    { projectName: "visual (chromium)", file: "packages/ui-kit/tests/visual/a.visual.tsx" },
    {
      projectName: "diagrams-chromium (chromium)",
      file: "packages/ui-react/tests/browser/diagrams-axis.layout.tsx",
    },
    { projectName: "diagrams-chromium (chromium)", file: DIAGRAM_EXPORT_SPEC },
    { projectName: "diagrams-webkit (webkit)", file: DIAGRAM_EXPORT_SPEC },
  ];
  // Balance weights place heavy visual spec alone on shard 1/3, webkit export on shard 2/3, chromium export on shard 3/3.
  const shardCosts = {
    "visual::packages/ui-kit/tests/visual/a.visual.tsx": 200,
    [`diagrams-webkit::${DIAGRAM_EXPORT_SPEC}`]: 80,
    [`diagrams-chromium::${DIAGRAM_EXPORT_SPEC}`]: 60,
    "diagrams-chromium::packages/ui-react/tests/browser/diagrams-axis.layout.tsx": 10,
  };
  const shardArgs = [
    "--project=visual",
    "--project=diagrams-chromium",
    "--project=diagrams-webkit",
  ];

  // Shard 1/3 owns zero diagram-export specs -> skips source prep and producer completely.
  const shard1 = await invoke([...shardArgs, "--shard=1/3"], 0, "warm", 0, "complete", {
    vitestList: shardSpecs,
    shardCosts,
  });
  expect(shard1.code, shard1.stderr).toBe(0);
  expect(
    await Bun.file(resolve(shard1.root, "tmp/diagram-export-source.json")).exists(),
    "SHARD_WITHOUT_EXPORT_SKIPS_SOURCE_PREP",
  ).toBe(false);
  expect(
    await Bun.file(resolve(shard1.root, "native-calls.jsonl")).exists(),
    "SHARD_WITHOUT_EXPORT_SKIPS_PRODUCER",
  ).toBe(false);
  expect(
    shard1.calls
      .find((c) => c.command === "docker")!
      .args.some((a) => a.startsWith("BRAIN_NATIVE_DIAGRAM_PREPARED=")),
    "NO_PRODUCER_ENV_ON_SKIPPED_SHARD",
  ).toBe(false);

  // Shard 2/3 owns only diagrams-webkit's export spec -> runs one Chromium producer attesting only ["webkit"].
  const shard2 = await invoke([...shardArgs, "--shard=2/3"], 0, "warm", 0, "complete", {
    vitestList: shardSpecs,
    shardCosts,
  });
  expect(shard2.code, shard2.stderr).toBe(0);
  const [s2] = await readdir(resolve(shard2.root, "tmp/diagram-export-native-prepared"));
  const r2 = JSON.parse(
    await readFile(
      resolve(shard2.root, "tmp/diagram-export-native-prepared", s2!, "shared/producer.json"),
      "utf8",
    ),
  );
  expect(r2.producer).toBe("chromium");
  expect(r2.engines, "SHARD2_ONLY_WEBKIT_ATTESTED").toEqual(["webkit"]);
  expect(
    () =>
      verifySharedDiagramProducerReceipt(
        resolve(shard2.root, "tmp/diagram-export-native-prepared", s2!, "shared"),
        s2!,
        "chromium",
      ),
    "UNATTESTED_ENGINE_REFUSED",
  ).toThrow("NATIVE_EXPORT_PRODUCER_ENGINE");

  // Repeat plan without diagrams-export.layout.tsx skips producer completely.
  const repeatSkip = await invoke(
    ["--project=diagrams-chromium", "--project=diagrams-webkit", "--repeat-plan=tmp/plan.json"],
    0,
    "warm",
    0,
    "complete",
    {
      repeatPlanJson: JSON.stringify({
        pairs: [
          {
            project: "diagrams-chromium",
            file: "packages/ui-react/tests/browser/diagrams-axis.layout.tsx",
          },
        ],
      }),
    },
  );
  expect(repeatSkip.code, repeatSkip.stderr).toBe(0);
  expect(
    await Bun.file(resolve(repeatSkip.root, "native-calls.jsonl")).exists(),
    "REPEAT_PLAN_WITHOUT_EXPORT_SKIPS_PRODUCER",
  ).toBe(false);

  // Fail-closed: broken/empty discovery or unreadable repeat-plan falls back to running the shared producer for all requested diagram engines.
  for (const [label, args, opts] of [
    ["vitest-fail", [...shardArgs, "--shard=1/3"], { vitestList: "fail" as const, shardCosts }],
    ["vitest-empty", [...shardArgs, "--shard=1/3"], { vitestList: "empty" as const, shardCosts }],
    [
      "vitest-malformed",
      [...shardArgs, "--shard=1/3"],
      { vitestList: "malformed" as const, shardCosts },
    ],
    ["missing-costs", [...shardArgs, "--shard=1/3"], { vitestList: shardSpecs }],
    [
      "malformed-repeat-plan",
      ["--project=diagrams-chromium", "--project=diagrams-webkit", "--repeat-plan=tmp/plan.json"],
      { repeatPlanJson: "{bad" },
    ],
  ] as const) {
    const res = await invoke([...args], 0, "warm", 0, "complete", opts);
    expect(res.code, `${label}: ${res.stderr}`).toBe(0);
    const [sess] = await readdir(resolve(res.root, "tmp/diagram-export-native-prepared"));
    const rec = JSON.parse(
      await readFile(
        resolve(res.root, "tmp/diagram-export-native-prepared", sess!, "shared/producer.json"),
        "utf8",
      ),
    );
    expect(rec.engines, `FAIL_CLOSED_${label}`).toEqual(["chromium", "webkit"]);
  }
});

test("verifySharedDiagramProducerReceipt fails closed on absent session, wrong version/producer/engine, checkout mismatch, or tampered bytes (#5181)", async () => {
  const dir = await mkdtemp(resolve(tmpdir(), "brain-diagram-receipt-"));
  roots.push(dir);
  const session = "11111111-2222-3333-4444-555555555555";
  const files: Record<string, string> = {};
  for (const format of ["svg", "png", "pdf"]) {
    const name = `release.${format}`,
      content = `artifact-${format}`;
    await writeFile(resolve(dir, name), content);
    files[name] = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  }
  const baseReceipt = {
    version: 2,
    session,
    producer: "chromium",
    engines: ["chromium", "webkit"],
    checkout: "abc123",
    artifacts: [],
    origin: [],
    files,
  };
  const writeReceipt = (r: Record<string, unknown>) =>
    writeFile(resolve(dir, "producer.json"), JSON.stringify(r));

  await writeReceipt(baseReceipt);
  expect(
    verifySharedDiagramProducerReceipt(dir, session, "chromium", "abc123").receipt.producer,
  ).toBe("chromium");
  expect(
    verifySharedDiagramProducerReceipt(dir, session, "webkit", "abc123").receipt.producer,
  ).toBe("chromium");

  expect(
    () => verifySharedDiagramProducerReceipt(dir, undefined, "chromium"),
    "MISSING_SESSION_REFUSED",
  ).toThrow("NATIVE_EXPORT_OWNED_PREPARATION_SESSION");
  expect(
    () => verifySharedDiagramProducerReceipt(dir, "not-a-uuid", "chromium"),
    "BAD_SESSION_REFUSED",
  ).toThrow("NATIVE_EXPORT_OWNED_PREPARATION_SESSION");
  expect(
    () => verifySharedDiagramProducerReceipt(dir, session, "chromium", "other-sha"),
    "CHECKOUT_MISMATCH_REFUSED",
  ).toThrow("NATIVE_EXPORT_ACTUAL_CHECKOUT");

  await writeReceipt({ ...baseReceipt, version: 1 });
  expect(
    () => verifySharedDiagramProducerReceipt(dir, session, "chromium"),
    "OLD_VERSION_REFUSED",
  ).toThrow("NATIVE_EXPORT_PRODUCER_RECEIPT");

  await writeReceipt({ ...baseReceipt, producer: "webkit" });
  expect(
    () => verifySharedDiagramProducerReceipt(dir, session, "webkit"),
    "NON_CHROMIUM_PRODUCER_REFUSED",
  ).toThrow("NATIVE_EXPORT_PRODUCER_BROWSER");

  await writeReceipt({ ...baseReceipt, engines: ["chromium"] });
  expect(
    () => verifySharedDiagramProducerReceipt(dir, session, "webkit"),
    "MISSING_ENGINE_REFUSED",
  ).toThrow("NATIVE_EXPORT_PRODUCER_ENGINE");

  await writeReceipt(baseReceipt);
  await writeFile(resolve(dir, "release.png"), "tampered");
  expect(
    () => verifySharedDiagramProducerReceipt(dir, session, "chromium"),
    "TAMPERED_ARTIFACT_REFUSED",
  ).toThrow("NATIVE_EXPORT_ARTIFACT_CHANGED");

  // Direct unit check on selectDiagramExportProjects for non-diagram runs.
  expect(await selectDiagramExportProjects(dir, ["visual", "storybook"])).toEqual([]);
});

test("native volume producer failure blocks browser execution and still drains resources", async () => {
  const result = await invoke(["--project=diagrams-chromium"], 0, "warm", 17);
  expect(result.code, "NATIVE_FAILURE_MUST_BLOCK_BROWSER").not.toBe(0);
  expect(result.stderr).toContain("Native diagram producer failed (17)");
  expect(result.calls.map((call) => call.command)).not.toContain("vitest");
  const calls = (await readFile(resolve(result.root, "native-calls.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(calls.map((args) => args[0])).not.toContain("cp");
  expect(await readdir(resolve(result.root, "docker-state/volumes"))).toEqual([]);
  expect(await readdir(resolve(result.root, "docker-state/containers"))).toEqual([]);
});

test("missing native origin PDF blocks receipt publication and browser execution while draining owned resources", async () => {
  const result = await invoke(["--project=diagrams-chromium"], 0, "warm", 0, "missing-origin-pdf");
  expect(result.code, result.stderr).not.toBe(0);
  expect(result.stderr, "MISSING_ORIGIN_PDF_MUST_REFUSE_PUBLICATION").toContain("ENOENT");
  expect(result.stderr).toContain("origin.pdf");
  expect(
    result.calls.map((call) => call.command),
    "INCOMPLETE_ORIGIN_MUST_BLOCK_BROWSER",
  ).not.toContain("vitest");
  const prepared = resolve(result.root, "tmp/diagram-export-native-prepared");
  const [session] = await readdir(prepared);
  expect(session, "FAILED_ORIGIN_OWNS_PREPARATION_SESSION").toBeDefined();
  expect(
    await readdir(resolve(prepared, session!)),
    "INCOMPLETE_ORIGIN_MUST_NOT_PUBLISH_RECEIPT",
  ).toEqual([]);
  expect(await readdir(resolve(result.root, "docker-state/volumes"))).toEqual([]);
  expect(await readdir(resolve(result.root, "docker-state/containers"))).toEqual([]);
});
