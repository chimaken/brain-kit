#!/usr/bin/env node
/**
 * Runs `packages/ui-kit`'s browser test projects inside the pinned Playwright
 * image — both story themes, curated visual/subject baselines, and the isolated
 * ranking-footer and module-settings comparisons.
 *
 * ## Why the container, and why it is not optional
 *
 * D10: baselines are named `-chromium-linux.png` and browser rendering is not
 * reproducible across environments, so generation and comparison must happen in
 * the same one. That is not a precaution taken in advance — a host-generated
 * baseline compared inside the container did not merely differ, it hung the
 * matcher until the test timed out, so the failure did not even look like a
 * visual diff.
 *
 * ## Why one file rather than a local command and a CI step
 *
 * Because those drift, and a visual suite that drifts from what CI runs is
 * worse than none: it fails locally for reasons nobody can reproduce. Locally
 * this script starts the container; hosted proof uses this same launcher. The
 * inner process calls this script with `--inside`. Both paths reach the identical
 * vitest invocation, which is the point.
 *
 * ## Why `.mjs` when every other script in this repo is TypeScript run by bun
 *
 * The pinned Playwright image supplies Node and Chromium. Local proof mounts
 * the installed Bun for native server fixtures; CI installs its declared Bun
 * version. This orchestration runs under Node in both environments, so it is
 * plain node ESM that Bun also runs unchanged.
 *
 * Usage:
 *   node scripts/visual.mjs                    # all ten kit projects, in the container
 *   node scripts/visual.mjs --project=visual --project=subjects # curated kit baselines
 *   node scripts/visual.mjs --project=ui-react-layout # offline consumer measurements
 *   node scripts/visual.mjs --filter=Composer.stories --project=storybook # focused file
 *   node scripts/visual.mjs --update           # rewrite the baselines
 *   node scripts/visual.mjs --shard=1/2        # half the files of every project (CI)
 *   node scripts/visual.mjs --inside …         # already in the image (CI)
 *   node scripts/visual.mjs --project=… --repeat-plan=tmp/…json # repeated passes under load; written by scripts/browser-determinism.ts
 *   node scripts/visual.mjs --browser.fileParallelism=true  # diagnostic override
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureWorkspaceLease } from "./workspace-lease.mjs";
import { prepareDiagramExportSource } from "./prepare-diagram-export-source.mjs";
import {
  selectDiagramExportProjects,
  prepareDiagramNativeArtifacts,
  diagramProducerImageIdentity,
} from "./diagram-export-producer.mjs";

/** The pin. Must equal the `playwright` devDependency in `packages/ui-kit`, the
 * pinned offline browser image used by local proof, and D10. */
const IMAGE = diagramProducerImageIdentity;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KIT = "packages/ui-kit";

const argv = process.argv.slice(2);
const inside = argv.includes("--inside");
const update = argv.includes("--update");
const projectArgs = argv.filter((a) => a.startsWith("--project="));
const filters = argv
  .filter((arg) => arg.startsWith("--filter="))
  .map((arg) => arg.slice("--filter=".length));
if (
  argv.includes("--filter") ||
  filters.some((filter) => !filter.trim() || filter.startsWith("-"))
) {
  console.error("use --filter=<nonempty file path fragment>; repeat for multiple files");
  process.exit(1);
}
const shardArg = argv.find((a) => a.startsWith("--shard="));
const schedulingArgs = argv.filter((a) => a.startsWith("--browser.fileParallelism"));
if (
  schedulingArgs.length > 1 ||
  schedulingArgs.some((a) => !/^--browser\.fileParallelism=(true|false)$/.test(a))
) {
  console.error("use --browser.fileParallelism=true or --browser.fileParallelism=false once");
  process.exit(1);
}
const schedulingArg = schedulingArgs[0] ?? "--browser.fileParallelism=false";
// Changed specs repeated under CPU load (#4163): the same container, mounts and
// network as any run of the selected projects, entered by a different inner
// command. The plan names the exact project/file pairs, so nothing else that
// chooses files applies.
const repeatPlans = argv.filter((a) => a.startsWith("--repeat-plan="));
const repeatPlan = repeatPlans[0]?.slice("--repeat-plan=".length);
if (
  repeatPlans.length > 1 ||
  (repeatPlan !== undefined &&
    (!/^tmp\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.json$/.test(repeatPlan) ||
      repeatPlan.split("/").includes("..") ||
      !projectArgs.length ||
      update ||
      shardArg ||
      filters.length ||
      schedulingArgs.length ||
      argv.includes("--proof-report")))
) {
  console.error(
    "use --repeat-plan=tmp/<plan>.json once, with --project and no --update, --shard, --filter, --proof-report or scheduling override",
  );
  process.exit(1);
}
const gitCheckout = () => {
  const [sha, tree, ...parents] = execFileSync("git", ["show", "-s", "--format=%H %T %P", "HEAD"], {
    cwd: REPO,
    encoding: "utf8",
  })
    .trim()
    .split(" ");
  return JSON.stringify({ sha, tree, parents });
};
// Stories on dark and paper (D32), curated visual baselines, and the footer's
// isolated coarse-pointer context, and module Settings' consumer integration.
// Subject baselines also have their own browser so another file's failure
// screenshot cannot change their used monospace fallback (#879).
const projects = projectArgs.length
  ? projectArgs.map((arg) => arg.slice("--project=".length))
  : [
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

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (inside) {
  const privateHome = mkdtempSync(resolve(tmpdir(), "brain-visual-home-"));
  process.env.HOME = privateHome;
  process.env.CLAUDE_CONFIG_DIR = resolve(privateHome, ".claude");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  process.on("exit", () => rmSync(privateHome, { recursive: true, force: true }));
  // Lock inside the container: its mount shares the host lock inode, while a
  // Docker process cannot inherit a host descriptor. Separate worktrees keep
  // separate locks. Exclusive access also preserves project scheduling/captures.
  const coordinated = await ensureWorkspaceLease(REPO, "write");
  if (coordinated !== undefined) process.exit(coordinated);
  // Repeated passes run Vitest in-process, with their CPU burners beside it in this container.
  if (repeatPlan)
    process.exit(
      run(process.execPath, [resolve(REPO, "scripts/browser-determinism-inside.mjs"), repeatPlan], {
        cwd: resolve(REPO, KIT),
      }),
    );
  // Already in the image. Vitest is invoked through its own entry rather than
  // through a package script, because a package script would need bun.
  //
  // Run selected projects together, with one file per browser project by default.
  // Vitest 4's browser pools ignore the root maxWorkers control (#853); their
  // combined CPU-based defaults overcommit startup/capture on the full matrix.
  // `--shard` still splits the combined file list, keeping both CI shards busy.
  const vitest = resolve(REPO, "node_modules/vitest/vitest.mjs");
  const args = ["run", ...projects.map((project) => `--project=${project}`), schedulingArg];
  if (argv.includes("--proof-report")) {
    rmSync(resolve(REPO, "tmp/proof-cases.json"), { force: true });
    args.push("--reporter=default", `--reporter=${resolve(REPO, "scripts/proof-case-report.mjs")}`);
  }
  if (update) args.push("--update");
  if (shardArg) args.push(shardArg);
  args.push(...filters);
  process.exit(run(process.execPath, [vitest, ...args], { cwd: resolve(REPO, KIT) }));
}

// Local. `--ipc=host` because Chromium's default 64MB /dev/shm makes it crash
// on a large page in ways that look like a flaky test. `--user` because a
// container running as root writes root-owned baselines into the working tree,
// which the next `rm` then cannot remove.
const uid = typeof process.getuid === "function" ? process.getuid() : 0;
const gid = typeof process.getgid === "function" ? process.getgid() : 0;

// Browser proof is a heavy local command: separate worktrees share the host's
// admission slots (#2943). The container cannot see the host ledger, so the
// host side holds the slot for the whole container run.
// Loaded here, not statically: the container never imports it, so it is not
// part of the pinned native diagram source.
{
  const { ensureHostAdmission } = await import("./host-admission.mjs");
  const admitted = await ensureHostAdmission(`browser proof (${projects.join(", ")})`);
  if (admitted !== undefined) process.exit(admitted);
}

// Execution bootstrap owns acquisition. Metadata lookup and the network-disabled
// native producer never pull; both consumers launch this exact manifest digest.
const inspectImage = () =>
  spawnSync("docker", ["image", "inspect", IMAGE, "--format", "{{json .RepoDigests}}"], {
    encoding: "utf8",
  });
let image = inspectImage();
if (image.error || image.status !== 0 || image.signal) {
  const acquired = run("docker", ["pull", IMAGE]);
  if (acquired !== 0) process.exit(acquired);
  image = inspectImage();
}
let digests;
try {
  digests = JSON.parse(image.stdout);
} catch {
  /* Missing evidence is refused below. */
}
if (
  image.error ||
  image.status !== 0 ||
  image.signal ||
  !Array.isArray(digests) ||
  !digests.includes(IMAGE)
) {
  throw new Error("PINNED_VISUAL_IMAGE_DIGEST_MISMATCH");
}

// The ranking footer proves layout with the actual preview faces. Prepare public
// pinned inputs before the browser runs; the test command only reads this cache.
const fontStatus = run("bun", ["scripts/capture.ts", "--prepare-fonts"], { cwd: REPO });
if (fontStatus !== 0) process.exit(fontStatus);
const fontHash = createHash("sha256")
  .update(readFileSync(resolve(REPO, "scripts/captures/font-lock.json")))
  .digest("hex");
const fontCache = resolve(tmpdir(), "brain-kit-feature-capture-fonts", fontHash);

// C5 layout proof drives the real Bun server inside the offline container.
// Mount the already installed executable; the pinned Chromium image stays unchanged.
const bunExecutable = (process.env.PATH ?? "")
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
if (!bunExecutable) throw new Error("Bun is required for offline server fixtures");
const scratch = tmpdir();
// Each native invocation materializes these tracked inputs in its own state,
// gated on whether this shard/filter/repeat-plan actually executes
// diagrams-export.layout.tsx (#5181).
let nativePrepared;
if (projects.some((project) => project.startsWith("diagrams-"))) {
  const diagramProjects = await selectDiagramExportProjects(REPO, projects, {
    shardArg,
    filters,
    repeatPlan,
  });
  if (diagramProjects.length) {
    prepareDiagramExportSource(REPO, argv.includes("--proof-report"));
    nativePrepared = prepareDiagramNativeArtifacts(REPO, diagramProjects);
  } else {
    console.log(
      `Skipping native diagram producer: no diagrams-export.layout.tsx spec selected (${[shardArg, repeatPlan ? `--repeat-plan=${repeatPlan}` : undefined, ...filters.map((f) => `--filter=${f}`)].filter(Boolean).join(" ") || "selection"}).`,
    );
  }
}
// Worktree .git indirection points outside the container mount. Capture on the
// host and check again after exit; the reporter must not guess an identity.
const proofCheckout = argv.includes("--proof-report") ? gitCheckout() : undefined;
const onlineIndicator = !projects.some((project) =>
  ["ui-react-layout", "ui-react-endurance"].includes(project),
);
const status = run("docker", [
  "run",
  "--rm",
  "--ipc=host",
  "--network=none",
  // Preserve main's offline layout/endurance signal. Other projects used a
  // connected Docker interface; replace it with a route-free indicator.
  ...(onlineIndicator
    ? [
        "--sysctl=net.ipv6.conf.default.disable_ipv6=1",
        "--user",
        "0:0",
        "--cap-drop=ALL",
        "--cap-add=NET_ADMIN",
        "--cap-add=SETUID",
        "--cap-add=SETGID",
        "--cap-add=SETPCAP",
      ]
    : ["--user", `${uid}:${gid}`]),
  "-v",
  `${REPO}:/repo`,
  "-v",
  `${fontCache}:/tmp/brain-kit-feature-capture-fonts/${fontHash}:ro`,
  "-v",
  `${realpathSync(bunExecutable)}:/usr/local/bin/bun:ro`,
  "-v",
  `${scratch}:${scratch}`,
  "-e",
  `TMPDIR=${scratch}`,
  "-w",
  "/repo",
  "-e",
  "HOME=/tmp",
  ...(proofCheckout
    ? [
        "-e",
        `BRAIN_PROOF_CASE_CHECKOUT=${proofCheckout}`,
        "-e",
        "GITHUB_RUN_ID",
        "-e",
        "GITHUB_RUN_ATTEMPT",
        "-e",
        "GITHUB_JOB",
      ]
    : []),
  ...(nativePrepared ? ["-e", `BRAIN_NATIVE_DIAGRAM_PREPARED=${nativePrepared}`] : []),
  IMAGE,
  // Capture public setup source before switching UID; a local checkout may be mode 0700.
  ...(onlineIndicator
    ? [
        "python3",
        "-c",
        readFileSync(resolve(REPO, "scripts/browser-offline-entry.py"), "utf8"),
        String(uid),
        String(gid),
      ]
    : []),
  "node",
  "scripts/visual.mjs",
  "--inside",
  ...argv.filter((a) => a !== "--inside"),
]);

if (proofCheckout && gitCheckout() !== proofCheckout)
  throw new Error("Checkout changed during browser case reporting");
process.exit(status);
