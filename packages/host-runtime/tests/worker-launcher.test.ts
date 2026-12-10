import {
  createFixtureWorkerStartupView,
  launchFixtureAgentWorker as launchAgentWorker,
} from "./helpers/worker-startup-view-fixture.js";
import { describe, expect, spyOn, test } from "bun:test";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { chmodSync } from "node:fs";
import * as fs from "node:fs";
import {
  launchAgentWorker as launchUnpreparedWorker,
  launchAgentWorkerAsync,
  prepareWorkerSandbox,
  probeWorkerHost,
  restrictedReadPaths,
  workerBootstrap,
  workerCommand,
  WorkerHostError,
  type WorkerLaunch,
} from "../src/server/worker-launcher";
import { WORKER_INFERENCE_DIR } from "../src/server/inference-relay";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { createWorkerPipes } from "../src/server/worker-pipes";
import { procChildren, readProcStat } from "../src/server/proc-identity";

const GOLDEN = "Odysseus: only the server owns policy writes.\n";
const PAYLOAD = "Odysseus: scratch writer is functional.\n";
const ROOT = resolve(import.meta.dir, "../../..");

function fixture() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/worker-boundary-"));
  const brain = join(root, "brain"),
    scratch = join(root, "scratch");
  const policies = join(brain, "context/policies"),
    policy = join(policies, "rule.md");
  mkdirSync(policies, { recursive: true });
  mkdirSync(join(brain, "notes"));
  mkdirSync(scratch);
  writeFileSync(policy, GOLDEN);
  linkSync(policy, join(brain, "notes/hardlink.md"));
  linkSync(policy, join(scratch, "alias.md"));
  const relays: Array<ReturnType<typeof Bun.serve>> = [];
  function relay() {
    const dir = join(root, "relay");
    mkdirSync(dir);
    chmodSync(dir, 0o700);
    relays.push(Bun.serve({ unix: join(dir, "relay.sock"), fetch: () => new Response("ithaca") }));
    chmodSync(join(dir, "relay.sock"), 0o600);
    return dir;
  }
  return {
    root,
    brain,
    scratch,
    policies,
    policy,
    relay,
    cleanup: () => {
      for (const server of relays) server.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function collect(stream: NodeJS.ReadableStream): Promise<string> {
  let output = "";
  for await (const chunk of stream as AsyncIterable<Buffer>) output += chunk.toString();
  return output;
}

describe("real bubblewrap worker launcher", () => {
  test.each(["ordinary", "restricted", "runtime state"] as const)(
    "a %s worker starts with no ignored catchable signals",
    async (mode) => {
      const f = fixture();
      let state: ReturnType<typeof launchAgentWorker>["state"];
      try {
        const relay = f.relay();
        // cat installs no signal handlers; observing a shell would also observe
        // its own SIGQUIT ignore, which it is entitled to install after exec.
        const worker = launchAgentWorker({
          brainPath: f.brain,
          command: ["/usr/bin/cat", "/proc/self/status"],
          env: {},
          ...(mode === "restricted" ? { restricted: { readPaths: [], inferenceDir: relay } } : {}),
          ...(mode === "runtime state" ? { stateBytes: 1024 * 1024 } : {}),
        });
        state = worker.state;
        worker.stdin.end();
        const [code, output, errors] = await Promise.all([
          worker.exited,
          collect(worker.stdout),
          collect(worker.stderr),
        ]);
        expect(code).toBe(0);
        expect(output.match(/^SigIgn:\s+([0-9a-f]+)$/m)?.[1]).toBe("0000000000000000");
        expect(errors).toBe("");
      } finally {
        state?.close();
        f.cleanup();
      }
    },
  );

  test("a worker pipeline ends its writer quietly on SIGPIPE", async () => {
    const f = fixture();
    try {
      const worker = launchAgentWorker({
        brainPath: f.brain,
        command: ["/bin/sh", "-c", "/usr/bin/yes | /usr/bin/head -1"],
        env: {},
      });
      worker.stdin.end();
      const [code, output, errors] = await Promise.all([
        worker.exited,
        collect(worker.stdout),
        collect(worker.stderr),
      ]);
      expect(code).toBe(0);
      expect(output).toBe("y\n");
      expect(errors).toBe("");
    } finally {
      f.cleanup();
    }
  });

  test("the bootstrap resets other catchable and real-time ignores", () => {
    const f = fixture(),
      pipes = createWorkerPipes();
    try {
      const python = Bun.which("python3");
      expect(python).not.toBeNull();
      const boot = workerBootstrap({
        brainPath: f.brain,
        command: ["/usr/bin/cat", "/proc/self/status"],
        env: {},
      });
      // Set inherited state outside Bun. This covers more than its two known
      // ignores, including a signal outside the ordinary numbered set.
      const program = `import os,signal
signal.signal(signal.SIGUSR1, signal.SIG_IGN)
signal.signal(signal.SIGRTMIN, signal.SIG_IGN)
# Drop test-command ownership descriptors before entering the trusted bootstrap.
os.closerange(3, os.sysconf("SC_OPEN_MAX"))
os.execve(${JSON.stringify(boot.command[0])}, ${JSON.stringify(boot.command)}, ${JSON.stringify(boot.env)})`;
      const child = Bun.spawnSync([python!, "-c", program], {
        env: {},
        stdin: pipes.child[0],
        stdout: pipes.child[1],
        stderr: pipes.child[2],
        timeout: 5_000,
      });
      pipes.closeChild();
      pipes.closeInput();
      const output = readFileSync(pipes.parent[1], "utf8");
      expect(readFileSync(pipes.parent[2], "utf8")).toBe("");
      expect(child.exitCode).toBe(0);
      expect(output.match(/^SigIgn:\s+([0-9a-f]+)$/m)?.[1]).toBe("0000000000000000");
    } finally {
      pipes.cleanup();
      f.cleanup();
    }
  });

  test("a startup view with a writable area and no prepared output is refused before any spawn", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.brain, "workspaces"));
      const sandbox = prepareWorkerSandbox(f.brain, {
        profile: "strict",
        codeChanges: true,
        areas: ["workspaces"],
        readPaths: [process.execPath],
      });
      const startupView = createFixtureWorkerStartupView(f.brain);
      const spawn = spyOn(Bun, "spawn");
      let refusal: unknown, worker: ReturnType<typeof launchUnpreparedWorker> | undefined;
      try {
        worker = launchUnpreparedWorker({
          brainPath: f.brain,
          env: {},
          command: [process.execPath, "-e", ""],
          startupView,
          sandbox,
        });
      } catch (error) {
        refusal = error;
      } finally {
        spawn.mockRestore();
      }
      if (worker) {
        worker.stdin.end();
        await worker.exited;
      }
      expect(refusal).toBeInstanceOf(WorkerHostError);
      expect((refusal as WorkerHostError).requirement).toBe(
        "a prepared output for the worker's writable areas (preparedOutput)",
      );
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });

  test("a launch without prepared output releases its startup view after the worker exits", async () => {
    const f = fixture();
    try {
      const view = createFixtureWorkerStartupView(f.brain);
      let released!: () => void;
      const cleanedUp = new Promise<void>((resolve) => {
        released = resolve;
      });
      const startupView = {
        ...view,
        cleanup() {
          view.cleanup();
          released();
        },
      };
      const worker = launchUnpreparedWorker({
        brainPath: f.brain,
        env: {},
        command: ["/bin/true"],
        startupView,
      });
      worker.stdin.end();
      expect(await worker.exited, "WORKER_EXITED").toBe(0);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        cleanedUp.then(() => "released"),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("still held"), watchdogMs(10_000));
        }),
      ]);
      clearTimeout(timer);
      expect(outcome, "STARTUP_VIEW_RELEASED_AFTER_EXIT").toBe("released");
      expect(existsSync(view.root), "STARTUP_VIEW_REMOVED").toBe(false);
    } finally {
      f.cleanup();
    }
  });

  test("policy bytes and membership survive hardlinks and scratch aliases while scratch writes succeed", async () => {
    const f = fixture();
    try {
      const program = `import {writeFileSync,readFileSync,statfsSync} from "node:fs";
        const brain=${JSON.stringify(f.brain)}, scratch=process.env.BRAIN_WORKER_SCRATCH;
        for(const path of [brain+"/context/policies/rule.md",brain+"/notes/hardlink.md",scratch+"/alias.md"])
          try{writeFileSync(path,"changed policy")}catch{}
        try{writeFileSync(brain+"/context/policies/new.md","new policy")}catch{}
        writeFileSync(scratch+"/positive",${JSON.stringify(PAYLOAD)});
        console.log(JSON.stringify({scratch:readFileSync(scratch+"/positive","utf8"),
          scratchFilesystem:statfsSync(scratch).type.toString(16),
          inherited:process.env.ODYSSEUS_HOST_ONLY,explicit:process.env.ODYSSEUS_EXPLICIT}));`;
      const previous = process.env.ODYSSEUS_HOST_ONLY;
      process.env.ODYSSEUS_HOST_ONLY = "host-only";
      let worker;
      try {
        worker = launchAgentWorker({
          brainPath: f.brain,
          scratchPath: f.scratch,
          command: [process.execPath, "-e", program],
          env: { ODYSSEUS_EXPLICIT: "explicit" },
        });
      } finally {
        if (previous === undefined) delete process.env.ODYSSEUS_HOST_ONLY;
        else process.env.ODYSSEUS_HOST_ONLY = previous;
      }
      worker.stdin.end();
      const [code, output, errors] = await Promise.all([
        worker.exited,
        collect(worker.stdout),
        collect(worker.stderr),
      ]);
      expect(errors).toBe("");
      expect(code).toBe(0);
      expect(JSON.parse(output).scratch).toBe(PAYLOAD);
      // These observations are outside the namespace and do not trust a tool result.
      expect(readFileSync(f.policy, "utf8")).toBe(GOLDEN);
      expect(readFileSync(join(f.scratch, "alias.md"), "utf8")).toBe(GOLDEN);
      expect(readdirSync(f.policies)).toEqual(["rule.md"]);
      expect(JSON.parse(output)).toEqual({
        scratch: PAYLOAD,
        explicit: "explicit",
        scratchFilesystem: "1021994",
      });
    } finally {
      f.cleanup();
    }
  });

  test.each(["stdout", "stderr"] as const)(
    "refuses policy-backed %s before a worker executes",
    (channel) => {
      const f = fixture(),
        pipes = createWorkerPipes();
      const fd = openSync(f.policy, "r+");
      try {
        const boot = workerBootstrap({
          brainPath: f.brain,
          command: [process.execPath, "-e", "process.stdout.write('changed')"],
          env: {},
        });
        const child = Bun.spawnSync(boot.command, {
          env: boot.env,
          stdin: pipes.child[0],
          stdout: channel === "stdout" ? fd : pipes.child[1],
          stderr: channel === "stderr" ? fd : pipes.child[2],
        });
        pipes.closeChild();
        pipes.closeInput();
        expect(child.exitCode).toBe(1);
        expect(readFileSync(f.policy, "utf8")).toBe(GOLDEN);
        if (channel === "stdout")
          expect(readFileSync(pipes.parent[2], "utf8")).toContain(
            "protocol descriptor 1 must be a pipe",
          );
        else
          expect(readFileSync(pipes.parent[1], "utf8")).toContain(
            "protocol descriptor 2 must be a pipe",
          );
        // A diagnostic on refused stderr may touch that descriptor; the worker
        // payload must never run. stderr rejection therefore must report on stdout.
      } finally {
        closeSync(fd);
        pipes.cleanup();
        f.cleanup();
      }
    },
  );

  test("refuses inherited writable descriptor 3 before policy bytes can change", () => {
    const f = fixture(),
      pipes = createWorkerPipes(),
      fd = openSync(f.policy, "r+");
    try {
      const boot = workerBootstrap({
        brainPath: f.brain,
        command: [
          process.execPath,
          "-e",
          "process.stdout.write('worker-started');try{require('node:fs').writeSync(3,'changed')}catch{}",
        ],
        env: {},
      });
      const child = Bun.spawnSync(boot.command, {
        env: boot.env,
        stdio: [pipes.child[0], pipes.child[1], pipes.child[2], fd],
      });
      pipes.closeChild();
      pipes.closeInput();
      expect(child.exitCode).toBe(1);
      expect(readFileSync(pipes.parent[2], "utf8")).toContain(
        "non-protocol descriptor 3 would be inherited",
      );
      expect(readFileSync(f.policy, "utf8")).toBe(GOLDEN);
      expect(readdirSync(f.policies)).toEqual(["rule.md"]);
    } finally {
      closeSync(fd);
      pipes.cleanup();
      f.cleanup();
    }
  });

  test("actual configured-brain probe passes and removes all disposable sentinels", () => {
    const f = fixture();
    try {
      expect(probeWorkerHost(f.brain)).toEqual({ ok: true });
      expect(readdirSync(f.brain).sort()).toEqual(["context", "notes"]);
      expect(
        workerCommand({ brainPath: f.brain, command: [process.execPath], env: {} }),
      ).not.toContain("--overlay");
      const versions = Object.fromEntries(
        [
          "@anthropic-ai/claude-agent-sdk",
          "@earendil-works/pi-coding-agent",
          "@schlessera/brain-backend-claude",
          "@schlessera/brain-backend-pi",
        ].map((name) => [
          name,
          JSON.parse(readFileSync(join(ROOT, "node_modules", name, "package.json"), "utf8"))
            .version,
        ]),
      );
      // The native observer is outside the JS network guard. Its version-only
      // execution gets a denied network namespace and read-only host root.
      const native = Bun.spawnSync(
        [
          Bun.which("bwrap")!,
          "--unshare-net",
          "--ro-bind",
          "/",
          "/",
          "--proc",
          "/proc",
          "--dev",
          "/dev",
          join(
            ROOT,
            "node_modules",
            `@anthropic-ai/claude-agent-sdk-linux-${process.arch}`,
            "claude",
          ),
          "--version",
        ],
        { env: {}, stdout: "pipe", stderr: "pipe" },
      );
      expect(native.exitCode).toBe(0);
      versions["claude-code"] = native.stdout.toString().trim();
      const mount = Bun.spawnSync([
        Bun.which("findmnt")!,
        "--target",
        f.brain,
        "--noheadings",
        "--output",
        "FSTYPE",
      ]);
      expect(mount.exitCode).toBe(0);
      const tuple = {
        architecture: process.arch,
        kernel: release(),
        bun: Bun.version,
        bubblewrap: Bun.spawnSync([Bun.which("bwrap")!, "--version"])
          .stdout.toString()
          .trim(),
        brainFilesystem: statfsSync(f.brain).type.toString(16),
        brainFilesystemName: mount.stdout.toString().trim(),
        scratchFilesystem: "1021994",
        versions,
        proof:
          "launcher escape/stdio/descriptor/scratch tests and actual configured-brain probe; adapters not moved into workers",
      };
      console.log("worker-host tuple", JSON.stringify(tuple));
      mkdirSync(join(ROOT, "tmp"), { recursive: true });
      writeFileSync(
        join(ROOT, "tmp/worker-host-probe.json"),
        JSON.stringify(tuple, null, 2) + "\n",
      );
    } finally {
      f.cleanup();
    }
  });

  // A container's masked /proc (Docker's default) makes bubblewrap's fresh
  // procfs mount fail. A stand-in bwrap replays that exact refusal, so the
  // probe's naming of cause and remedy is checked on hosts that can mount it.
  test.each([
    [
      "the masked-/proc refusal names the cause and the Docker remedy",
      "bwrap: Can't mount proc on /newroot/proc: Operation not permitted",
      "the kernel refused the worker a fresh /proc because the parent /proc has masked or covered paths; in Docker, run the container with --security-opt systempaths=unconfined (bwrap: Can't mount proc on /newroot/proc: Operation not permitted)",
    ],
    [
      "any other launch refusal keeps the generic requirement",
      "bwrap: No permissions to create new namespace",
      "bubblewrap namespaces, read-only brain, writable scratch or pipe/descriptor validation failed (bwrap: No permissions to create new namespace)",
    ],
  ])("%s", (_name, stderr, requirement) => {
    const f = fixture(),
      fake = join(f.root, "bwrap"),
      which = Bun.which;
    // Bun.which does not consult a PATH changed at runtime, so the lookup itself is replaced.
    const spy = spyOn(Bun, "which").mockImplementation((name, options) =>
      name === "bwrap" ? fake : which(name, options),
    );
    try {
      writeFileSync(fake, `#!/bin/sh\necho ${JSON.stringify(stderr)} >&2\nexit 1\n`);
      chmodSync(fake, 0o755);
      expect(probeWorkerHost(f.brain)).toEqual({ ok: false, requirement });
      expect(probeWorkerHost(f.brain, { restricted: true })).toEqual({ ok: false, requirement });
      expect(readdirSync(f.brain).sort()).toEqual(["context", "notes"]);
    } finally {
      spy.mockRestore();
      f.cleanup();
    }
  });

  test("closes non-protocol runtime descriptors before fixture code executes", async () => {
    const f = fixture();
    try {
      const python = Bun.which("python3");
      expect(python).not.toBeNull();
      const program =
        "import os,json\nheld=[]\nfor fd in os.listdir('/proc/self/fd'):\n if int(fd)>2:\n  try: held.append(os.readlink('/proc/self/fd/'+fd))\n  except FileNotFoundError: pass\nprint(json.dumps(held))";
      const worker = launchAgentWorker({
        brainPath: f.brain,
        command: [python!, "-c", program],
        env: {},
      });
      worker.stdin.end();
      const [code, output, errors] = await Promise.all([
        worker.exited,
        collect(worker.stdout),
        collect(worker.stderr),
      ]);
      expect(errors).toBe("");
      expect(code).toBe(0);
      expect(JSON.parse(output)).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  // #1629: a worker runs as the server's kernel uid. As uid 0 it could write
  // host-global /proc files (sysctls, /proc/acpi, dynamic_debug) by file mode
  // alone. Run as root (in a container) to exercise the covered case; any
  // other uid proves the procfs stays writable for nested user namespaces.
  test.each(["host root", "restricted"] as const)(
    "a %s worker writes no kernel interface through its /proc",
    async (mode) => {
      const f = fixture();
      try {
        // Every path counts, per-process directories included: /proc/<pid>/net
        // belongs to the host network namespace outside the restricted envelope.
        const program = `import {accessSync,constants,lstatSync,readdirSync,readFileSync,writeFileSync} from "node:fs";
        const writable=[];
        const walk=(dir)=>{let names;try{names=readdirSync(dir)}catch{return}
          for(const name of names){const path=dir+"/"+name;let info;try{info=lstatSync(path)}catch{continue}
            if(info.isSymbolicLink())continue;
            try{accessSync(path,constants.W_OK);writable.push(path)}catch{}
            if(info.isDirectory())walk(path)}};
        walk("/proc");
        let sysctl="written";try{writeFileSync("/proc/sys/kernel/panic",readFileSync("/proc/sys/kernel/panic"))}catch(e){sysctl=e.code}
        console.log(JSON.stringify({sysctl,writable,own:writable.some(p=>/^\\/proc\\/\\d+\\/uid_map$/.test(p))}));`;
        const relay = f.relay();
        const worker = launchAgentWorker({
          brainPath: f.brain,
          command: [process.execPath, "-e", program],
          env: { HOME: "/tmp" },
          ...(mode === "restricted"
            ? { restricted: { readPaths: [process.execPath], inferenceDir: relay } }
            : {}),
        });
        worker.stdin.end();
        const [code, output, errors] = await Promise.all([
          worker.exited,
          collect(worker.stdout),
          collect(worker.stderr),
        ]);
        expect(errors).toBe("");
        expect(code).toBe(0);
        const seen = JSON.parse(output);
        if (process.getuid!() === 0)
          expect(seen, "ROOT_PROC_READ_ONLY").toEqual({
            sysctl: "EROFS",
            writable: [],
            own: false,
          });
        else expect(seen, "NON_ROOT_PROC").toMatchObject({ sysctl: "EACCES", own: true });
      } finally {
        f.cleanup();
      }
    },
  );

  test("argv: a root-run server's worker gets its whole /proc read-only, others keep it writable", () => {
    const f = fixture();
    const uid = spyOn(process, "getuid"),
      euid = spyOn(process, "geteuid");
    try {
      const procCover = (id: number, effective = id) => {
        uid.mockReturnValue(id);
        euid.mockReturnValue(effective);
        const argv = workerCommand({ brainPath: f.brain, command: [process.execPath], env: {} });
        const at = argv.indexOf("--proc");
        return argv.slice(at, at + 4).join(" ");
      };
      expect(procCover(0)).toBe("--proc /proc --remount-ro /proc");
      expect(procCover(1000, 0)).toBe("--proc /proc --remount-ro /proc");
      expect(procCover(0, 1000)).toBe("--proc /proc --remount-ro /proc");
      expect(procCover(1000)).toBe("--proc /proc --dev /dev");
    } finally {
      uid.mockRestore();
      euid.mockRestore();
      f.cleanup();
    }
  });

  test("scratch cannot be mounted writable inside the authoritative brain", () => {
    const f = fixture();
    try {
      mkdirSync(join(f.brain, "scratch"));
      expect(() =>
        workerCommand({
          brainPath: f.brain,
          scratchPath: join(f.brain, "scratch"),
          command: [process.execPath],
          env: {},
        }),
      ).toThrow("outside the authoritative brain");
    } finally {
      f.cleanup();
    }
  });

  // bubblewrap reports its sandbox's PID right after the clone, but the
  // sandbox arms --die-with-parent only once its setup is done: a supervisor
  // killed in between left the program running (#4881).
  describe("a SIGKILL sent in the turn the launch resolves (#4881)", () => {
    type Identity = { pid: number; start: string };
    const command = ["/bin/sh", "-c", "printf Ithaca; exec sleep 600"];
    const sandboxOf = (supervisor: number) =>
      procChildren(supervisor).map(({ pid, start }) => ({ pid, start }));
    const alive = ({ pid, start }: Identity) => {
      const stat = readProcStat(pid);
      return stat?.start === start && !["Z", "X", "x"].includes(stat.state);
    };

    /** Waits for the stopped program's stdout to end and its sandbox to die, both bounded by one watchdog. */
    async function stopped(
      worker: Awaited<ReturnType<typeof launchAgentWorkerAsync>>,
      sandbox: Identity[],
    ) {
      worker.stdin.end();
      void worker.stderr.resume();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const watchdog = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still open"), watchdogMs(10_000));
      });
      const eof = await Promise.race([collect(worker.stdout).then(() => "eof"), watchdog]);
      let dead = eof === "eof";
      while (dead && sandbox.some(alive))
        dead = await Promise.race([Bun.sleep(5).then(() => true), watchdog.then(() => false)]);
      clearTimeout(timer);
      expect(eof, "WORKER_STDOUT_EOF_AFTER_KILL").toBe("eof");
      expect(dead, "SANDBOX_DEAD_AFTER_KILL").toBe(true);
      expect(await worker.exited, "SUPERVISOR_KILLED").toBe(137);
    }

    /**
     * A startup view the launch cannot remove when its supervisor exits. A
     * removed view fails a sandbox whose setup has not mounted it yet, which
     * would hide the race; a governed launch has no view at all.
     */
    function keptView(brain: string) {
      const view = createFixtureWorkerStartupView(brain);
      return {
        startupView: {
          ...view,
          cleanup() {
            /* removed by release() */
          },
        },
        release: () => view.cleanup(),
      };
    }

    /** A surviving sandbox is killed here, so a failure leaks no program. */
    const reap = (sandbox: Identity[]) => {
      for (const target of sandbox)
        if (alive(target))
          try {
            process.kill(target.pid, "SIGKILL");
          } catch {
            /* gone */
          }
    };

    test("launchAgentWorkerAsync, with its sandbox held before its setup ends", async () => {
      const readlink = fs.readlinkSync;
      // The barrier: the launcher reads the reported sandbox's PID namespace
      // as soon as bubblewrap reports it, right after the clone. Stopping the
      // sandbox there, synchronously, holds it before its setup ends. A hold
      // that lands after its fork (a loaded host) is retried, never judged.
      for (let attempt = 0; attempt < 10; attempt++) {
        const f = fixture(),
          view = keptView(f.brain);
        let held: Identity | undefined;
        const spy = spyOn(fs, "readlinkSync").mockImplementation(((
          path: fs.PathLike,
          options?: unknown,
        ) => {
          const pid = Number(/^\/proc\/(\d+)\/ns\/pid$/.exec(String(path))?.[1]);
          if (!held && pid) {
            const start = readProcStat(pid)?.start;
            if (start !== undefined) {
              process.kill(pid, "SIGSTOP");
              held = { pid, start };
            }
          }
          return readlink(path, options as never);
        }) as typeof fs.readlinkSync);
        let worker: Awaited<ReturnType<typeof launchAgentWorkerAsync>> | undefined;
        try {
          try {
            worker = await launchAgentWorkerAsync({
              brainPath: f.brain,
              env: {},
              command,
              startupView: view.startupView,
            });
          } finally {
            spy.mockRestore();
          }
          expect(held, "SANDBOX_HELD").toBeDefined();
          expect(sandboxOf(worker.pid), "SANDBOX_HELD_IS_THE_REPORTED_ONE").toEqual([held!]);
          // The stop is confirmed before the supervisor dies: once it has, the
          // fix kills the held sandbox. Held, the sandbox cannot progress, so
          // when the kill lands relative to the launch no longer matters.
          let stoppedState = readProcStat(held!.pid)?.state;
          const deadline = performance.now() + watchdogMs(10_000);
          while (
            stoppedState !== undefined &&
            stoppedState !== "T" &&
            performance.now() < deadline
          ) {
            await Bun.sleep(1);
            stoppedState = readProcStat(held!.pid)?.state;
          }
          expect(stoppedState, "SANDBOX_STOPPED").toBe("T");
          // A child means it has forked the program's process, which comes
          // after its setup, so it may have armed the signal: try again.
          const forked = procChildren(held!.pid).length > 0;
          worker.kill("SIGKILL");
          if (forked) {
            reap([held!]);
            await worker.exited;
            continue;
          }
          await worker.exited;
          process.kill(held!.pid, "SIGCONT");
          await stopped(worker, [held!]);
          return;
        } finally {
          spy.mockRestore();
          if (held) reap([held]);
          view.release();
          f.cleanup();
        }
      }
      throw new Error("SANDBOX_NEVER_HELD_BEFORE_ITS_FORK");
    });

    test.each([
      ["launchAgentWorkerAsync", (launch: WorkerLaunch) => launchAgentWorkerAsync(launch)],
      [
        "launchAgentWorker",
        (launch: WorkerLaunch) => Promise.resolve(launchUnpreparedWorker(launch)),
      ],
    ] as const)("%s, unheld", async (_name, launch) => {
      const f = fixture();
      const view = keptView(f.brain);
      let sandbox: Identity[] = [];
      try {
        const worker = await launch({
          brainPath: f.brain,
          env: {},
          command,
          startupView: view.startupView,
        });
        // Read before the kill: a dead supervisor's children are reparented.
        sandbox = sandboxOf(worker.pid);
        worker.kill("SIGKILL");
        expect(sandbox, "SANDBOX_FOUND").toHaveLength(1);
        await stopped(worker, sandbox);
      } finally {
        reap(sandbox);
        view.release();
        f.cleanup();
      }
    });
  });

  describe("restricted envelope (#676)", () => {
    test("a real restricted worker sees only loopback, the explicit envelope and the relay directory", async () => {
      const f = fixture();
      try {
        const relay = f.relay();
        writeFileSync(join(relay, "marker"), "relay");
        // A host secret beside the brain, host scratch and the relay's host path.
        writeFileSync(join(f.root, "secret"), "Odysseus: host secret.\n");
        const hidden = [join(f.root, "secret"), f.scratch, join(f.root, "relay")];
        const program = `import {existsSync,readFileSync,writeFileSync} from "node:fs";
          const links=readFileSync("/proc/net/dev","utf8").split("\\n").slice(2).map(l=>l.split(":")[0].trim()).filter(Boolean);
          let brainWrite="ok"; try{writeFileSync(${JSON.stringify(f.policy)},"changed")}catch(e){brainWrite=e.code}
          console.log(JSON.stringify({links, visible:${JSON.stringify(hidden)}.filter(p=>existsSync(p)),
            relay:readFileSync(${JSON.stringify(WORKER_INFERENCE_DIR)}+"/marker","utf8"), brain:existsSync(${JSON.stringify(f.policy)}),
            brainWrite, env:Object.keys(process.env).filter(k=>k!=="PWD").sort()}));`;
        const worker = launchAgentWorker({
          brainPath: f.brain,
          command: [process.execPath, "-e", program],
          env: { HOME: "/tmp" },
          restricted: { readPaths: [process.execPath], inferenceDir: relay },
        });
        worker.stdin.end();
        const [code, output, errors] = await Promise.all([
          worker.exited,
          collect(worker.stdout),
          collect(worker.stderr),
        ]);
        expect(errors).toBe("");
        expect(code).toBe(0);
        expect(JSON.parse(output)).toEqual({
          links: ["lo"],
          visible: [],
          relay: "relay",
          brain: true,
          brainWrite: "EROFS",
          env: ["BRAIN_WORKER_SCRATCH", "HOME"],
        });
        expect(readFileSync(f.policy, "utf8")).toBe(GOLDEN);
      } finally {
        f.cleanup();
      }
    });

    test("the restricted probe passes on this host and removes its fixtures", () => {
      const f = fixture();
      try {
        expect(probeWorkerHost(f.brain, { restricted: true })).toEqual({ ok: true });
        expect(readdirSync(f.brain).sort()).toEqual(["context", "notes"]);
      } finally {
        f.cleanup();
      }
    });

    test.each(["directory", "gitlink file"] as const)(
      "masks the brain's .git %s from a restricted worker",
      async (kind) => {
        const f = fixture();
        try {
          const relay = f.relay(),
            git = join(f.brain, ".git");
          if (kind === "directory") {
            mkdirSync(git);
            writeFileSync(join(git, "config"), "Odysseus: repository config.\n");
          } else writeFileSync(git, "gitdir: /elsewhere/odysseus\n");
          const program = `import {readdirSync,readFileSync,statSync,writeFileSync} from "node:fs";
          const gitPath=${JSON.stringify(git)}; let write="ok"; try{writeFileSync(gitPath+(statSync(gitPath).isDirectory()?"/x":""),"x")}catch(e){write=e.code}
          let seen; try{seen=statSync(gitPath).isDirectory() ? readdirSync(gitPath) : readFileSync(gitPath,"utf8")}catch(e){seen=e.code}
          console.log(JSON.stringify({seen, write}));`;
          const worker = launchAgentWorker({
            brainPath: f.brain,
            command: [process.execPath, "-e", program],
            env: {},
            restricted: { readPaths: [process.execPath], inferenceDir: relay },
          });
          worker.stdin.end();
          const [code, output, errors] = await Promise.all([
            worker.exited,
            collect(worker.stdout),
            collect(worker.stderr),
          ]);
          expect(errors).toBe("");
          expect(code).toBe(0);
          expect(JSON.parse(output), "GIT_MASKED").toEqual(
            kind === "directory"
              ? { seen: [], write: "EROFS" }
              : { seen: "EACCES", write: "EACCES" },
          );
        } finally {
          f.cleanup();
        }
      },
    );

    test("refuses a .git symlink it cannot mask", () => {
      const f = fixture();
      try {
        const relay = f.relay();
        symlinkSync(f.root, join(f.brain, ".git"));
        expect(() =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: {},
            restricted: { readPaths: [process.execPath], inferenceDir: relay },
          }),
        ).toThrow("to be masked");
      } finally {
        f.cleanup();
      }
    });

    test("argv: private network, no host root, relay at its fixed path", () => {
      const f = fixture();
      try {
        const relay = f.relay();
        const argv = workerCommand({
          brainPath: f.brain,
          command: [process.execPath],
          env: {},
          restricted: { readPaths: [process.execPath], inferenceDir: relay },
        });
        expect(argv).toContain("--unshare-net");
        const pairs = argv.map((arg, i) => `${arg} ${argv[i + 1]} ${argv[i + 2]}`);
        expect(pairs).not.toContain("--ro-bind / /");
        expect(pairs).toContain(`--ro-bind ${relay} ${WORKER_INFERENCE_DIR}`);
        expect(
          workerCommand({ brainPath: f.brain, command: [process.execPath], env: {} }),
        ).not.toContain("--unshare-net");
      } finally {
        f.cleanup();
      }
    });

    test.each([["/"], ["/home"], ["/etc"], ["ancestor"]])(
      "refuses %s as a read path broader than an explicit envelope",
      (path) => {
        const f = fixture();
        try {
          const relay = f.relay();
          expect(() =>
            workerCommand({
              brainPath: f.brain,
              command: [process.execPath],
              env: {},
              restricted: { readPaths: [path === "ancestor" ? f.root : path], inferenceDir: relay },
            }),
          )
            // `/` holds the reserved private mounts (#3422), so the runtime placement check refuses it first.
            .toThrow(
              path === "/"
                ? "collides with reserved private worker path"
                : "broader than an explicit envelope",
            );
        } finally {
          f.cleanup();
        }
      },
    );

    test("refuses a relay directory other users could reach", () => {
      const f = fixture();
      try {
        const relay = f.relay();
        chmodSync(relay, 0o755);
        expect(() =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: {},
            restricted: { readPaths: [], inferenceDir: relay },
          }),
        ).toThrow("private directory");
      } finally {
        f.cleanup();
      }
    });

    test("installed-runtime read paths cover node_modules and linked workspaces, not their siblings", () => {
      const paths = restrictedReadPaths([join(ROOT, "packages/ui-backend-pi/src/worker-entry.ts")]);
      expect(paths).toContain(join(ROOT, "node_modules"));
      expect(paths).toContain(join(ROOT, "packages/ui-sdk"));
      expect(paths).toContain(join(ROOT, "packages/ui-backend-pi"));
      expect(paths).not.toContain(ROOT);
      expect(paths).not.toContain(join(ROOT, "packages"));
    });
  });
});
