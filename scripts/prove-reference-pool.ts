/** Required offline reference-pool proof on owned Btrfs loop volumes (#2428); missing prerequisites fail. */
import { chmodSync, mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { NATIVE_PROOF_IMAGE } from "./prove-native-host.js";
import { repoArtifactMask } from "./native-proof/repo-artifact-mask.js";
import { gitResult } from "./lib/git.js";

/** `integrated` runs the app-level proof of #2751 on the same owned volumes, for the named backends. */
function referencePoolDockerArgs(
  root: string,
  artifact: string,
  apparmor: boolean,
  bun: string,
  integrated?: { backends: string[] },
  candidate?: string,
): string[] {
  return [
    "docker",
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--cap-drop=ALL",
    // The efficiency report (#3513) names the exact candidate it measured.
    ...(candidate ? [`--env=BRAIN_PROOF_CANDIDATE=${candidate}`] : []),
    ...(integrated
      ? [`--env=BRAIN_REFERENCE_INTEGRATION_BACKENDS=${integrated.backends.join(",")}`]
      : []),
    // SETUID/SETGID/SETFCAP (root maps uid 0) and unconfined system paths let the real transport workers (#2429) map their
    // user namespace and mount their own /proc, as in the native host proof.
    ...[
      "SYS_ADMIN",
      "MKNOD",
      "DAC_OVERRIDE",
      "FOWNER",
      "CHOWN",
      "KILL",
      "SETUID",
      "SETGID",
      "SETFCAP",
    ].map((value) => `--cap-add=${value}`),
    "--security-opt=no-new-privileges",
    `--security-opt=seccomp=${join(root, "scripts/native-proof/seccomp.json")}`,
    ...(apparmor ? ["--security-opt=apparmor=brain-kit-native-proof"] : []),
    "--security-opt=systempaths=unconfined",
    "--device=/dev/loop-control",
    "--device-cgroup-rule=b 7:2428 rwm",
    "--device-cgroup-rule=b 7:2429 rwm",
    "--mount",
    `type=bind,source=${dirname(artifact)},target=/proof-runs`,
    "--mount",
    `type=bind,source=${bun},target=/usr/local/bin/bun,readonly`,
    "--mount",
    `type=bind,source=${root},target=/repo,readonly`,
    ...repoArtifactMask(root, artifact),
    "--workdir=/repo",
    "--entrypoint=/bin/sh",
    NATIVE_PROOF_IMAGE,
    "/repo/scripts/native-proof/stable-run.sh",
    basename(artifact),
    "host",
    "python3",
    "/repo/scripts/native-proof/reference-pool-fixture.py",
    ...(integrated ? ["reference-integration.native.ts"] : []),
  ];
}

if (import.meta.main) {
  try {
    if (process.platform !== "linux" || process.arch !== "x64")
      throw Error("Reference pool proof requires its qualified Linux x86_64 runtime.");
    const selected = process.argv.slice(2);
    if (
      selected.some(
        (value) => !["--integrated", "--backend=claude", "--backend=pi"].includes(value),
      ) ||
      new Set(selected.map((value) => value.split("=")[0])).size !== selected.length ||
      (selected.some((value) => value.startsWith("--backend=")) &&
        !selected.includes("--integrated"))
    )
      throw Error("Usage: prove-reference-pool.ts [--integrated [--backend=claude|--backend=pi]]");
    const integrated = selected.includes("--integrated")
      ? {
          backends: [
            selected.find((value) => value.startsWith("--backend="))?.slice(10) ?? ["claude", "pi"],
          ].flat(),
        }
      : undefined;
    if (!Bun.which("docker"))
      throw Error(
        "Reference pool proof requires Docker; run scripts/ci-runtime-setup.sh --native before offline proof.",
      );
    const image = Bun.spawnSync(["docker", "image", "inspect", NATIVE_PROOF_IMAGE], {
      stdout: "ignore",
      stderr: "pipe",
    });
    if (image.exitCode !== 0)
      throw Error(
        "Native proof image is absent; prepare scripts/native-proof/Dockerfile before entering offline runtime.",
      );
    const security = Bun.spawnSync(["docker", "info", "--format", "{{json .SecurityOptions}}"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (security.exitCode !== 0)
      throw Error("Cannot inspect Docker runtime security prerequisites.");
    const apparmor = (JSON.parse(new TextDecoder().decode(security.stdout)) as string[]).some(
      (value) => value.startsWith("name=apparmor"),
    );
    const root = resolve(import.meta.dir, ".."),
      output = join(root, "tmp", "reference-pool-proof");
    mkdirSync(output, { recursive: true });
    const artifact = mkdtempSync(join(output, integrated ? "run-integrated-" : "run-pool-"));
    chmodSync(artifact, 0o755);
    console.log(`Reference pool proof artifacts: ${artifact}`);
    const head = gitResult(root, ["rev-parse", "HEAD"], { chdir: "flag", trim: true }).stdout;
    const dirty =
      gitResult(root, ["status", "--porcelain", "--untracked-files=no"], {
        chdir: "flag",
        trim: true,
      }).stdout !== "";
    const candidate = /^[0-9a-f]{40}$/.test(head) ? `${head}${dirty ? "+dirty" : ""}` : undefined;
    const child = Bun.spawn(
      referencePoolDockerArgs(
        root,
        artifact,
        apparmor,
        realpathSync(process.execPath),
        integrated,
        candidate,
      ),
      { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
    );
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, forward);
    const code = await child.exited;
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, forward);
    if (code !== 0)
      throw Error(`Reference pool proof failed with exit ${code}; inspect ${artifact}.`);
    console.log(
      integrated
        ? `Integrated reference proof passed (${integrated.backends.join(", ")}).`
        : "Reference pool proof passed.",
    );
  } catch (error) {
    console.error(String(error instanceof Error ? error.message : error));
    process.exitCode = 1;
  }
}
