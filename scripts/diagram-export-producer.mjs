/** Host-only native producer: its children never inherit the browser's mounts. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve } from "node:path";
import { materializeDiagramExportSource } from "./diagram-export-source.mjs";
import { diagramInstallationIdentity } from "./diagram-export-installation.mjs";
export const DIAGRAM_EXPORT_SPEC = "packages/ui-react/tests/browser/diagrams-export.layout.tsx";
export const diagramProducerImage = "mcr.microsoft.com/playwright:v1.63.0-noble";
// Qualified Linux x64 manifest reference: Docker launches this exact content.
export const diagramProducerImageIdentity =
  "mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27";
/** @type {(bytes:string|Uint8Array)=>string} */
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** @returns {{image:string,bun:string,executable:string,bytes:Uint8Array,sha256:string}} */
function diagramProducerRuntime() {
  const bun = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => resolve(dir, "bun"))
    .find((path) => {
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
  if (!bun) throw Error("Native diagram producer requires the installed Bun");
  const image = diagramProducerImageIdentity;
  const executable = realpathSync(bun),
    bytes = readFileSync(executable),
    identity = { image, bun: hash(bytes) };
  return { ...identity, executable, bytes, sha256: hash(Buffer.from(JSON.stringify(identity))) };
}
/** Private named volumes carry only audited inputs; no host path is mounted.
 * @param {string} repo
 * @param {string} source
 * @param {{image:string}} runtime
 * @param {{source:string,modules:string,output:string,runtime:string}} volumes
 * @param {string} container
 * @param {string} program
 * @returns {string[]} */
export function diagramNativeDockerArgs(repo, source, runtime, volumes, container, program) {
  return [
    "create",
    "--name",
    container,
    "--pull=never",
    "--read-only",
    "--network=none",
    "--shm-size=256m",
    "--user",
    `${/** @type {()=>number} */ (process.getuid)()}:${/** @type {()=>number} */ (process.getgid)()}`,
    "--tmpfs",
    "/tmp:rw,exec,nosuid,nodev,mode=1777",
    "--mount",
    `type=volume,source=${volumes.source},target=${source},readonly`,
    "--mount",
    `type=volume,source=${volumes.modules},target=${join(repo, "node_modules")},readonly`,
    "--mount",
    `type=volume,source=${volumes.output},target=/proof`,
    "--mount",
    `type=volume,source=${volumes.runtime},target=/native-runtime,readonly`,
    "-w",
    source,
    "-e",
    "HOME=/tmp/home",
    runtime.image,
    "/native-runtime/bun",
    "-e",
    program,
  ];
}
/**
 * @param {string[]} args
 * @param {Omit<import("node:child_process").SpawnSyncOptions,"encoding">} [options]
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function dockerChecked(args, options = {}) {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.status !== 0 || result.signal)
    throw Error(
      `Native diagram Docker operation failed (${args[0]}): ${result.error ?? result.signal ?? result.status}\n${result.stderr}\n${result.stdout}`,
    );
  return /** @type {import("node:child_process").SpawnSyncReturns<string>} */ (result);
}
/**
 * @param {string} directory
 * @param {string} volume
 * @param {string} image
 * @param {string} archive
 */
function fillPrivateVolume(directory, volume, image, archive) {
  const out = openSync(archive, "wx");
  try {
    const packed = spawnSync("tar", ["-C", directory, "-cf", "-", "."], {
      stdio: ["ignore", out, "pipe"],
      encoding: "utf8",
    });
    if (packed.error || packed.status !== 0)
      throw Error(`Native diagram input archive failed: ${packed.error ?? packed.stderr}`);
  } finally {
    closeSync(out);
  }
  const input = openSync(archive, "r");
  try {
    dockerChecked(
      [
        "run",
        "--rm",
        "--interactive",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--mount",
        `type=volume,source=${volume},target=/inputs`,
        image,
        "tar",
        "-xf",
        "-",
        "-C",
        "/inputs",
      ],
      { stdio: [input, "pipe", "pipe"] },
    );
  } finally {
    closeSync(input);
  }
}

/**
 * Determine which requested `diagrams-*` projects actually execute
 * `diagrams-export.layout.tsx` for this invocation (#5181).
 *
 * Fails closed: any unreadable plan, failed or empty Vitest discovery, missing
 * project in un-filtered discovery, missing cost table, or invalid shard falls
 * back to all requested `diagrams-*` projects so the producer is never skipped
 * without positive proof of zero assigned diagram-export specs.
 * @param {string} repo
 * @param {readonly string[]} projects
 * @param {{ shardArg?: string; filters?: readonly string[]; repeatPlan?: string }} [options]
 * @returns {Promise<string[]>}
 */
export async function selectDiagramExportProjects(repo, projects, options = {}) {
  const diagramProjects = [
    ...new Set(projects.filter((name) => name.startsWith("diagrams-"))),
  ].sort();
  if (!diagramProjects.length) return [];
  const { shardArg, filters = [], repeatPlan } = options;
  // Unsharded, unfiltered runs always execute every spec in every selected project.
  if (!repeatPlan && !shardArg && !filters.length) return diagramProjects;
  if (repeatPlan) {
    try {
      const plan = JSON.parse(readFileSync(resolve(repo, repeatPlan), "utf8"));
      if (
        !plan ||
        !Array.isArray(plan.pairs) ||
        plan.pairs.some(
          /** @param {unknown} p */ (p) =>
            !p ||
            typeof p !== "object" ||
            typeof (/** @type {{project?:unknown}} */ (p).project) !== "string" ||
            typeof (/** @type {{file?:unknown}} */ (p).file) !== "string",
        )
      ) {
        return diagramProjects;
      }
      return [
        ...new Set(
          /** @type {{project:string,file:string}[]} */ (plan.pairs)
            .filter(
              (pair) => diagramProjects.includes(pair.project) && pair.file === DIAGRAM_EXPORT_SPEC,
            )
            .map((pair) => pair.project),
        ),
      ].sort();
    } catch {
      return diagramProjects;
    }
  }
  const listDir = mkdtempSync(join(tmpdir(), "odysseus-diagram-select-"));
  const out = join(listDir, "vitest-list.json");
  try {
    const vitest = resolve(repo, "node_modules/vitest/vitest.mjs");
    const result = spawnSync(
      process.execPath,
      [
        vitest,
        "list",
        "--filesOnly",
        `--json=${out}`,
        ...projects.map((project) => `--project=${project}`),
        ...filters,
      ],
      {
        cwd: resolve(repo, "packages/ui-kit"),
        env: { ...process.env, CI: "true", STORYBOOK_DISABLE_TELEMETRY: "1" },
        encoding: "utf8",
        timeout: 30000,
      },
    );
    if (result.error || result.status !== 0 || result.signal) return diagramProjects;
    const raw = JSON.parse(readFileSync(out, "utf8"));
    if (!Array.isArray(raw) || !raw.length) return diagramProjects;
    /** @type {{project:string,file:string,key:string}[]} */
    const specs = [];
    for (const item of raw) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.file !== "string" ||
        typeof item.projectName !== "string"
      )
        return diagramProjects;
      const project = item.projectName.replace(/ \((?:chromium|webkit)\)$/, "");
      const file = relative(repo, item.file).replaceAll("\\", "/");
      if (!file || file.startsWith("../") || file === "..") return diagramProjects;
      specs.push({ project, file, key: `${project}::${file}` });
    }
    if (!filters.length) {
      const discovered = new Set(specs.map((spec) => spec.project));
      if (projects.some((project) => !discovered.has(project))) return diagramProjects;
    }
    let selected = specs;
    if (shardArg) {
      const match = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(shardArg);
      if (!match) return diagramProjects;
      const index = Number(match[1]),
        count = Number(match[2]);
      if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index > count)
        return diagramProjects;
      const { balanceBrowserSpecs, readBrowserCosts } = await import("./browser-shards.mjs");
      const costs = readBrowserCosts(resolve(repo, "scripts/browser-shard-costs.json"));
      selected = balanceBrowserSpecs(specs, count, costs)[index - 1] ?? specs;
    }
    return [
      ...new Set(
        selected
          .filter(
            (spec) => diagramProjects.includes(spec.project) && spec.file === DIAGRAM_EXPORT_SPEC,
          )
          .map((spec) => spec.project),
      ),
    ].sort();
  } catch {
    return diagramProjects;
  } finally {
    rmSync(listDir, { recursive: true, force: true });
  }
}

/** The complete mounted data is private source + filtered installed packages.
 * Readonly image files and Bun are identified separately. /tmp and /dev/shm
 * are fresh container-owned filesystems, not mounts of host state.
 * Runs one shared Chromium producer container per session attesting every
 * consuming diagram engine in `<session>/shared/producer.json` (#5181).
 * @param {string} repo
 * @param {string[]} projects
 * @returns {string|undefined} */
export function prepareDiagramNativeArtifacts(repo, projects) {
  const engines = [
    ...new Set(
      projects
        .filter((name) => name.startsWith("diagrams-"))
        .map((name) => name.slice("diagrams-".length)),
    ),
  ].sort();
  if (!engines.length) return;
  if (engines.some((name) => !["chromium", "webkit"].includes(name)))
    throw Error("Unsupported native diagram engine");
  const record = JSON.parse(readFileSync(join(repo, "tmp/diagram-export-source.json"), "utf8")),
    runtime = diagramProducerRuntime();
  const session = randomUUID(),
    base = join(repo, "tmp/diagram-export-native-prepared", session);
  mkdirSync(base, { recursive: true });
  const state = mkdtempSync(join(tmpdir(), "odysseus-native-producer-")),
    ownedVolumes = /** @type {string[]} */ ([]),
    ownedContainers = /** @type {string[]} */ ([]);
  let failure,
    failed = false;
  const cleanup = [];
  /** @type {(label:string)=>string} */
  const volume = (label) => {
    const name = `brain-kit-native-${session}-${label}`;
    dockerChecked(["volume", "create", name]);
    ownedVolumes.push(name);
    return name;
  };
  try {
    const runtimeInput = join(state, "runtime");
    mkdirSync(runtimeInput);
    const executable = join(runtimeInput, "bun");
    // Mount exactly the captured bytes identified by runtime.bun, rather than
    // rereading a host pathname after validation. The private file has no writer.
    writeFileSync(executable, runtime.bytes, { mode: 0o755, flag: "wx" });
    const canary = join(state, "ambient-canary");
    writeFileSync(canary, "Odysseus");
    const source = materializeDiagramExportSource(repo, state),
      installed = join(state, "installation"),
      modules = join(installed, "node_modules");
    mkdirSync(modules, { recursive: true });
    // Copy external package directories only. Hidden package-manager state and
    // unrelated workspace aliases never enter the container's filesystem.
    for (const top of readdirSync(join(repo, "node_modules")).sort()) {
      if (top.startsWith(".") || top === "@schlessera") continue;
      const names = top.startsWith("@")
        ? readdirSync(join(repo, "node_modules", top))
            .sort()
            .map((child) => `${top}/${child}`)
        : [top];
      for (const name of names) {
        const destination = join(modules, name);
        mkdirSync(resolve(destination, ".."), { recursive: true });
        cpSync(realpathSync(join(repo, "node_modules", name)), destination, {
          recursive: true,
          dereference: false,
          verbatimSymlinks: true,
        });
      }
    }
    if (
      JSON.stringify(diagramInstallationIdentity(installed)) !== JSON.stringify(record.installation)
    )
      throw Error("NATIVE_EXPORT_PRIVATE_INSTALL_CHANGED");
    const sourceVolume = volume("source"),
      modulesVolume = volume("modules"),
      runtimeVolume = volume("runtime");
    fillPrivateVolume(runtimeInput, runtimeVolume, runtime.image, join(state, "runtime.tar"));
    fillPrivateVolume(source, sourceVolume, runtime.image, join(state, "source.tar"));
    fillPrivateVolume(modules, modulesVolume, runtime.image, join(state, "modules.tar"));
    const destination = join(base, "shared");
    const output = join(state, "output-shared");
    mkdirSync(output);
    const program = `import assert from "node:assert/strict";import {chromium} from "playwright";import {mkdirSync,existsSync} from "node:fs";assert(!existsSync(${JSON.stringify(join(repo, "README.md"))}),"NATIVE_PRODUCER_ORIGINAL_REPO_UNMOUNTED");assert(!existsSync(${JSON.stringify(canary)}),"NATIVE_PRODUCER_HOST_STATE_UNMOUNTED");mkdirSync("/tmp/home",{recursive:true});mkdirSync("/tmp/work");const child=Bun.spawn(["/native-runtime/bun","--preload",${JSON.stringify(join(source, "scripts/test-network-child-preload.ts"))},${JSON.stringify(join(source, "packages/module-diagrams/tests/fixtures/export-artifact-probe.ts"))},"/proof"],{cwd:${JSON.stringify(source)},env:{PATH:"/native-runtime:/usr/local/bin:/usr/bin:/bin",LANG:"C.UTF-8",TZ:"UTC",HOME:"/tmp/home",TMPDIR:"/tmp/work",PUPPETEER_EXECUTABLE_PATH:chromium.executablePath()},stdout:"inherit",stderr:"inherit"});process.exitCode=await child.exited;`;
    const outputVolume = volume("output-shared");
    fillPrivateVolume(output, outputVolume, runtime.image, join(state, "output-shared.tar"));
    const container = `brain-kit-native-${session}-shared`;
    dockerChecked(
      diagramNativeDockerArgs(
        repo,
        source,
        runtime,
        {
          source: sourceVolume,
          modules: modulesVolume,
          output: outputVolume,
          runtime: runtimeVolume,
        },
        container,
        program,
      ),
    );
    ownedContainers.push(container);
    const result = dockerChecked(["start", "--attach", container]);
    const code = Number(
      dockerChecked(["inspect", "--format", "{{.State.ExitCode}}", container]).stdout.trim(),
    );
    if (code !== 0)
      throw Error(`Native diagram producer failed (${code})\n${result.stderr}\n${result.stdout}`);
    dockerChecked(["cp", `${container}:/proof/.`, output]);
    const results = /** @type {{release:{format:string}[],origin:{format:string}[]}} */ (
      JSON.parse(result.stdout)
    );
    if (
      !Array.isArray(results.release) ||
      results.release.map((item) => item.format).join(",") !== "png,pdf" ||
      !Array.isArray(results.origin) ||
      results.origin.map((item) => item.format).join(",") !== "svg,png,pdf"
    )
      throw Error("NATIVE_EXPORT_FIXED_RESULTS");
    const artifacts = results.release,
      origin = results.origin,
      files = Object.fromEntries(
        ["release", "origin"].flatMap((stem) =>
          ["svg", "png", "pdf"].map((format) => {
            const name = `${stem}.${format}`;
            return [name, hash(readFileSync(join(output, name)))];
          }),
        ),
      );
    // Publish only after both actual three-format sequences and all descendants
    // have drained successfully. The browser never manufactures this receipt.
    writeFileSync(
      join(output, "producer.json"),
      JSON.stringify({
        version: 2,
        session,
        producer: "chromium",
        engines,
        checkout: record.checkout,
        source: record.sourceIdentity,
        installation: record.installation.sha256,
        runtime: { image: runtime.image, bun: runtime.bun, sha256: runtime.sha256 },
        artifacts,
        origin,
        files,
      }),
    );
    const staged = mkdtempSync(join(base, "prepared-"));
    cpSync(output, staged, { recursive: true });
    renameSync(staged, destination);
  } catch (error) {
    failure = error;
    failed = true;
  } finally {
    for (const container of ownedContainers) {
      const result = spawnSync("docker", ["rm", "--force", container], { encoding: "utf8" });
      if (result.status !== 0 && !/No such container/.test(result.stderr ?? ""))
        cleanup.push(Error(`Native diagram container cleanup failed: ${container}`));
    }
    for (const name of ownedVolumes) {
      const result = spawnSync("docker", ["volume", "rm", name], { encoding: "utf8" });
      if (result.status !== 0) cleanup.push(Error(`Native diagram volume cleanup failed: ${name}`));
    }
    try {
      rmSync(state, { recursive: true, force: true });
    } catch (error) {
      cleanup.push(error);
    }
  }
  if (cleanup.length)
    throw new AggregateError(
      [...(failed ? [failure] : []), ...cleanup],
      "Native diagram owned-resource cleanup failed",
    );
  if (failed) throw failure;
  return session;
}
