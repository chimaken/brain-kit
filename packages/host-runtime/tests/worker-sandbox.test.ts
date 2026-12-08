import {
  launchFixtureAgentWorker as launchAgentWorker,
  prepareFixtureWorkerSandbox,
  createFixtureMaintenanceHost,
} from "./helpers/worker-startup-view-fixture.js";
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { workerCommand } from "../src/server/worker-launcher";
import {
  resolveScratchMount,
  resolveWorkspacesMount,
  WORKER_XDG_DIRS,
  workerSandboxNote,
  workerSandboxWarnings,
  type WorkerSandbox,
} from "../src/server/worker-sandbox";

// The historical writable-area cases exercise the explicit code-changes mode.
const prepareCodeChangesSandbox = (
  brain: string,
  options: Parameters<typeof prepareFixtureWorkerSandbox>[1] = {},
) => prepareFixtureWorkerSandbox(brain, { codeChanges: true, ...options });

const GOLDEN = "Odysseus: only the server owns policy writes.\n";
const ROOT = resolve(import.meta.dir, "../../..");

function fixture({ workspaces = true }: { workspaces?: boolean } = {}) {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/worker-sandbox-"));
  const brain = join(root, "brain"),
    home = join(root, "home");
  const policy = join(brain, "context/policies/rule.md");
  mkdirSync(join(brain, "context/policies"), { recursive: true });
  mkdirSync(join(brain, "notes"));
  mkdirSync(home);
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Penelope\n");
  writeFileSync(policy, GOLDEN);
  if (workspaces) mkdirSync(join(brain, "workspaces/ithaca/palace"), { recursive: true });
  return {
    root,
    brain,
    home,
    policy,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function collect(stream: NodeJS.ReadableStream): Promise<string> {
  let output = "";
  for await (const chunk of stream as AsyncIterable<Buffer>) output += chunk.toString();
  return output;
}

async function run(brain: string, sandbox: WorkerSandbox, program: string, home: string) {
  const worker = launchAgentWorker({
    brainPath: brain,
    command: [process.execPath, "-e", program],
    env: { HOME: home },
    sandbox,
  });
  worker.stdin.end();
  const [code, output, errors] = await Promise.all([
    worker.exited,
    collect(worker.stdout),
    collect(worker.stderr),
  ]);
  expect(errors).toBe("");
  expect(code).toBe(0);
  return JSON.parse(output);
}

/** Every area path bound read-write, and whether $HOME is overlaid, read straight from the argv. */
function mountsIn(argv: string[]) {
  const binds = argv.flatMap((arg, i) => (arg === "--bind" ? [argv[i + 1]!] : []));
  return { binds, overlay: argv.includes("--tmp-overlay"), xdg: argv.includes("XDG_CONFIG_HOME") };
}

describe("worker sandbox writable areas (#1626)", () => {
  test("scratch and workspaces persist; the rest of the brain survives write, rename, hardlink and symlink escapes", async () => {
    const f = fixture();
    try {
      const sandbox = prepareCodeChangesSandbox(f.brain, {});
      expect(sandbox.areas.map((a) => [a.name, a.mount.writable])).toEqual([
        ["scratch", true],
        ["workspaces", true],
      ]);
      const program = `import * as fs from "node:fs";
        const brain=${JSON.stringify(f.brain)}, policy=${JSON.stringify(f.policy)};
        const attempt=(fn)=>{try{fn();return "ok"}catch(e){return e.code}};
        const out={};
        for (const [name, dir] of [["scratch", "/tmp/brain-worker-areas/scratch"], ["workspaces", "/tmp/brain-worker-areas/workspaces/ithaca"]]) {
          fs.writeFileSync(dir+"/kept.txt","Odysseus: "+name);
          fs.writeFileSync(dir+"/moved.txt","moved");
          out[name]={
            rename: attempt(()=>fs.renameSync(dir+"/moved.txt", brain+"/notes/moved.md")),
            linkOut: attempt(()=>fs.linkSync(dir+"/kept.txt", brain+"/notes/linked.md")),
            linkIn: attempt(()=>fs.linkSync(policy, dir+"/policy-alias.md")),
            symlinkWrite: attempt(()=>{fs.symlinkSync(policy, dir+"/policy-link.md"); fs.writeFileSync(dir+"/policy-link.md","changed")}),
            dirSymlinkWrite: attempt(()=>{fs.symlinkSync(brain+"/notes", dir+"/notes-link"); fs.writeFileSync(dir+"/notes-link/new.md","new")}),
          };
        }
        out.brainWrite=attempt(()=>fs.writeFileSync(policy,"changed"));
        out.brainCreate=attempt(()=>fs.writeFileSync(brain+"/notes/new.md","new"));
        out.brainMkdir=attempt(()=>fs.mkdirSync(brain+"/.brain/other"));
        out.areaReplace=attempt(()=>fs.renameSync(brain+"/.brain/scratch", brain+"/.brain/elsewhere"));
        out.home=attempt(()=>fs.writeFileSync(process.env.HOME+"/.cache-note","turn"));
        out.homeRead=fs.readFileSync(process.env.HOME+"/.gitconfig","utf8").includes("Penelope");
        out.xdg=process.env.XDG_CONFIG_HOME ?? null;
        console.log(JSON.stringify(out));`;
      const out = await run(f.brain, sandbox, program, f.home);
      const escaped = {
        rename: "EXDEV",
        linkOut: "EROFS",
        linkIn: "EXDEV",
        symlinkWrite: "EROFS",
        dirSymlinkWrite: "EROFS",
      };
      expect(out, "AREA_ESCAPES").toEqual({
        scratch: escaped,
        workspaces: escaped,
        brainWrite: "EROFS",
        brainCreate: "EROFS",
        brainMkdir: "EROFS",
        areaReplace: "EROFS",
        homeRead: true,
        home: out.home,
        xdg: out.xdg,
      });
      // No per-turn home overlay (#1703): $HOME is read-only, the XDG directories are in turn temp.
      expect(sandbox.home?.mode, "HOME_MODE").toBe("xdg");
      expect({ home: out.home, xdg: out.xdg }, "HOME_MODE").toEqual({
        home: "EROFS",
        xdg: WORKER_XDG_DIRS.XDG_CONFIG_HOME,
      });
      // Observed from outside the namespace.
      expect(readFileSync(f.policy, "utf8")).toBe(GOLDEN);
      expect(readdirSync(join(f.brain, "notes"))).toEqual([]);
      expect(readdirSync(join(f.brain, ".brain"))).toEqual(["scratch"]);
      expect(readFileSync(join(f.brain, ".brain/scratch/kept.txt"), "utf8")).toBe(
        "Odysseus: scratch",
      );
      expect(readFileSync(join(f.brain, "workspaces/ithaca/kept.txt"), "utf8")).toBe(
        "Odysseus: workspaces",
      );
      expect(existsSync(join(f.home, ".cache-note")), "HOME_DISCARDED").toBe(false);
    } finally {
      f.cleanup();
    }
  });

  test("the home stays read-only and per-turn XDG directories are writable (#1703)", async () => {
    const f = fixture();
    try {
      const sandbox = prepareCodeChangesSandbox(f.brain, {});
      expect(sandbox.home).toEqual({ mode: "xdg" });
      const program = `import * as fs from "node:fs";
        const attempt=(fn)=>{try{fn();return "ok"}catch(e){return e.code}};
        console.log(JSON.stringify({home: attempt(()=>fs.writeFileSync(process.env.HOME+"/x","x")),
          xdg: Object.fromEntries(["XDG_CONFIG_HOME","XDG_CACHE_HOME","XDG_DATA_HOME"].map(k=>[k, process.env[k]
            && attempt(()=>fs.mkdirSync(process.env[k]+"/chromium/applications",{recursive:true}))]))}));`;
      expect(await run(f.brain, sandbox, program, f.home), "XDG_FALLBACK").toEqual({
        home: "EROFS",
        xdg: { XDG_CONFIG_HOME: "ok", XDG_CACHE_HOME: "ok", XDG_DATA_HOME: "ok" },
      });
      expect(Object.values(WORKER_XDG_DIRS).filter((dir) => !dir.startsWith("/tmp/"))).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  test("every interactive home is the XDG fallback, without probing the home", () => {
    const f = fixture();
    try {
      expect(prepareCodeChangesSandbox(f.brain, {}).home).toEqual({ mode: "xdg" });
      expect(readdirSync(f.home)).toEqual([".gitconfig"]);
      expect(prepareCodeChangesSandbox(f.brain, {}).home?.mode).toBe("xdg");
    } finally {
      f.cleanup();
    }
  });

  test("hardlinks wholly inside workspaces keep it writable; one to a file outside makes it read-only", () => {
    const f = fixture();
    try {
      const repo = join(f.brain, "workspaces/ithaca/palace");
      writeFileSync(join(repo, "object"), "loom");
      linkSync(join(repo, "object"), join(f.brain, "workspaces/ithaca/object-clone"));
      expect(prepareCodeChangesSandbox(f.brain, {}).areas[1], "CONTAINED_LINK").toEqual({
        name: "workspaces",
        rel: "workspaces",
        mount: { writable: true, path: join(f.brain, "workspaces") },
      });
      linkSync(f.policy, join(repo, "policy-alias.md"));
      const sandbox = prepareCodeChangesSandbox(f.brain, {});
      expect(sandbox.areas[1], "OUTSIDE_LINK").toEqual({
        name: "workspaces",
        rel: "workspaces",
        mount: {
          writable: false,
          readOnlyPath: join(f.brain, "workspaces"),
          reason:
            "hard-linked to files outside workspaces/: workspaces/ithaca/palace/policy-alias.md",
        },
      });
      expect(
        mountsIn(
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: { HOME: f.home },
            sandbox,
          }),
        ).binds,
      ).toEqual([join(f.brain, ".brain/scratch")]);
      expect(workerSandboxNote(sandbox)).toContain(
        "`workspaces/` is read-only this turn: hard-linked to files outside workspaces/",
      );
      expect(workerSandboxWarnings(sandbox), "SERVER_LOG").toEqual([
        "worker workspaces area is read-only this turn: hard-linked to files outside workspaces/: workspaces/ithaca/palace/policy-alias.md",
      ]);
    } finally {
      f.cleanup();
    }
  });

  test("a scratch name hard-linked to a file outside scratch is unlinked; contained links stay", () => {
    const f = fixture();
    try {
      const scratch = join(f.brain, ".brain/scratch");
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(scratch, "draft.pdf"), "draft");
      linkSync(join(scratch, "draft.pdf"), join(scratch, "draft-copy.pdf"));
      linkSync(f.policy, join(scratch, "policy-alias.md"));
      const sandbox = prepareCodeChangesSandbox(f.brain, {});
      expect(sandbox.scratchAliasesRemoved, "SCRATCH_ALIAS").toEqual([
        ".brain/scratch/policy-alias.md",
      ]);
      expect(sandbox.areas[0]?.mount.writable).toBe(true);
      expect(readdirSync(scratch).sort()).toEqual(["draft-copy.pdf", "draft.pdf"]);
      expect(readFileSync(f.policy, "utf8")).toBe(GOLDEN);
      expect(lstatSync(f.policy).nlink).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  // Root reads an execute-only directory anyway, so the walk would see the link.
  test.skipIf(process.getuid?.() === 0)(
    "an unreadable directory hiding an outside link leaves the area read-only",
    () => {
      const f = fixture();
      const hidden = join(f.brain, "workspaces/ithaca/hidden"),
        scratchHidden = join(f.brain, ".brain/scratch/hidden");
      try {
        mkdirSync(hidden);
        mkdirSync(scratchHidden, { recursive: true });
        linkSync(f.policy, join(hidden, "policy-alias.md"));
        linkSync(f.policy, join(scratchHidden, "policy-alias.md"));
        chmodSync(hidden, 0o100);
        chmodSync(scratchHidden, 0o100);
        const sandbox = prepareCodeChangesSandbox(f.brain, {});
        expect(sandbox.areas, "UNREADABLE_DIR").toEqual([
          {
            name: "scratch",
            rel: ".brain/scratch",
            mount: {
              writable: false,
              reason:
                ".brain/scratch/ could not be verified: .brain/scratch/hidden cannot be opened (EACCES)",
            },
          },
          {
            name: "workspaces",
            rel: "workspaces",
            mount: {
              writable: false,
              readOnlyPath: join(f.brain, "workspaces"),
              reason:
                "workspaces/ could not be verified: workspaces/ithaca/hidden cannot be opened (EACCES)",
            },
          },
        ]);
        expect(
          mountsIn(
            workerCommand({
              brainPath: f.brain,
              command: [process.execPath],
              env: { HOME: f.home },
              sandbox,
            }),
          ).binds,
        ).toEqual([]);
      } finally {
        chmodSync(hidden, 0o700);
        chmodSync(scratchHidden, 0o700);
        f.cleanup();
      }
    },
  );

  // A concurrent worker owns scratch and can swap a directory for a symlink
  // into the brain while the host walks it. These fake that swap at the two
  // moments the host touches a directory by name: after it lstats it, and
  // when it reopens it to unlink an alias.
  test.each(["walk", "unlink"] as const)(
    "a directory swapped for a symlink during the %s never redirects it into the brain",
    (moment) => {
      const f = fixture();
      const original = { lstatSync: fs.lstatSync, openSync: fs.openSync };
      const name = moment === "walk" ? "lstatSync" : "openSync";
      const spy = spyOn(fs, name);
      try {
        const scratch = join(f.brain, ".brain/scratch"),
          child = join(scratch, "child");
        mkdirSync(child, { recursive: true });
        // The same layout in scratch and in the brain, so a redirected unlink would hit the brain's name.
        writeFileSync(join(f.brain, "notes/rule.md"), GOLDEN);
        linkSync(join(f.brain, "notes/rule.md"), join(f.brain, "context/rule.md"));
        linkSync(f.policy, join(child, "rule.md"));
        let swapped = false,
          opens = 0;
        const swap = () => {
          swapped = true;
          renameSync(child, `${child}-parked`);
          symlinkSync(join(f.brain, "notes"), child);
        };
        const byChild = (path: unknown) => String(path).endsWith("/child") && !swapped;
        if (name === "lstatSync") {
          spy.mockImplementation(((path: string, ...rest: unknown[]) => {
            const result = (original.lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
            if (byChild(path)) swap();
            return result;
          }) as typeof fs.lstatSync);
        } else {
          spy.mockImplementation(((path: string, ...rest: unknown[]) => {
            if (byChild(path) && ++opens === 2) swap();
            return (original.openSync as (...args: unknown[]) => number)(path, ...rest);
          }) as typeof fs.openSync);
        }
        const maintenance = createFixtureMaintenanceHost(f.brain);
        let scratchMount;
        try {
          scratchMount = resolveScratchMount(f.brain, maintenance);
        } finally {
          maintenance.cleanup();
        }
        spy.mockRestore();
        expect(swapped, "SWAP_HAPPENED").toBe(true);
        expect(readFileSync(join(f.brain, "notes/rule.md"), "utf8"), "SWAP_FOLLOWED").toBe(GOLDEN);
        expect(lstatSync(join(f.brain, "notes/rule.md")).nlink).toBe(2);
        // Mid-walk, the walk retries and then sees a plain symlink, which the bind makes harmless; mid-unlink, the alias stays and scratch is refused.
        expect(scratchMount.mount.writable).toBe(moment === "walk");
        // The parked directory still holds a real alias of the policy file; only that scratch name goes.
        expect(scratchMount.removed).toEqual(
          moment === "walk" ? [".brain/scratch/child-parked/rule.md"] : [],
        );
        expect(readFileSync(f.policy, "utf8")).toBe(GOLDEN);
      } finally {
        spy.mockRestore();
        f.cleanup();
      }
    },
  );

  test("a name that is not UTF-8 cannot hide an outside link", () => {
    const f = fixture();
    try {
      const odd = Buffer.concat([Buffer.from(join(f.brain, "workspaces/")), Buffer.from([0xff])]);
      mkdirSync(odd);
      linkSync(f.policy, Buffer.concat([odd, Buffer.from("/b"), Buffer.from([0xfe])]));
      const mount = prepareCodeChangesSandbox(f.brain, {}).areas[1]?.mount;
      expect(mount?.writable, "BYTE_NAMES").toBe(false);
      expect(mount && !mount.writable && mount.reason).toStartWith(
        "hard-linked to files outside workspaces/: workspaces/",
      );
    } finally {
      f.cleanup();
    }
  });

  // An alias moved from a directory not yet walked into one already walked
  // is counted nowhere, so its inode looks fully accounted for.
  test("an alias moved during the walk is still found", () => {
    const f = fixture();
    const original = fs.readdirSync;
    let moved = false;
    const spy = spyOn(fs, "readdirSync").mockImplementation(((
      path: fs.PathLike,
      ...rest: unknown[]
    ) => {
      const names = (original as (...args: unknown[]) => unknown)(path, ...rest);
      // The first listing is the area root's; the alias moves there before its own directory is listed.
      if (!moved) {
        moved = true;
        renameSync(
          join(f.brain, "workspaces/ithaca/palace/alias.md"),
          join(f.brain, "workspaces/alias.md"),
        );
      }
      return names;
    }) as typeof fs.readdirSync);
    try {
      linkSync(f.policy, join(f.brain, "workspaces/ithaca/palace/alias.md"));
      const { resolveWorkspacesMount } =
        require("../src/server/worker-sandbox") as typeof import("../src/server/worker-sandbox");
      expect(resolveWorkspacesMount(f.brain, undefined, true), "MOVED_ALIAS").toEqual({
        writable: false,
        readOnlyPath: join(f.brain, "workspaces"),
        reason: "hard-linked to files outside workspaces/: workspaces/alias.md",
      });
      expect(moved).toBe(true);
    } finally {
      spy.mockRestore();
      f.cleanup();
    }
  });

  test("an over-limit walk leaves workspaces read-only", () => {
    const f = fixture();
    try {
      for (let i = 0; i < 5; i++) writeFileSync(join(f.brain, `workspaces/ithaca/f${i}`), "x");
      const { resolveWorkspacesMount, scanForOutsideLinks } =
        require("../src/server/worker-sandbox") as typeof import("../src/server/worker-sandbox");
      expect(scanForOutsideLinks(f.brain, join(f.brain, "workspaces"), 3).overLimit).toBe(true);
      expect(resolveWorkspacesMount(f.brain, 3, true), "OVER_LIMIT").toEqual({
        writable: false,
        readOnlyPath: join(f.brain, "workspaces"),
        reason: "workspaces/ holds more than 3 entries, too many to verify",
      });
      expect(resolveWorkspacesMount(f.brain, undefined, true).writable).toBe(true);
    } finally {
      f.cleanup();
    }
  });

  test.each([".brain", ".brain/scratch"])(
    "a symlinked %s is never created through or bound",
    (link) => {
      const f = fixture();
      try {
        const target = join(f.root, "elsewhere");
        mkdirSync(target);
        if (link === ".brain/scratch") mkdirSync(join(f.brain, ".brain"));
        symlinkSync(target, join(f.brain, link));
        const sandbox = prepareCodeChangesSandbox(f.brain, {});
        expect(sandbox.areas[0]).toEqual({
          name: "scratch",
          rel: ".brain/scratch",
          mount: { writable: false, reason: `${link} is a symlink` },
        });
        expect(readdirSync(target)).toEqual([]);
        expect(
          mountsIn(
            workerCommand({
              brainPath: f.brain,
              command: [process.execPath],
              env: { HOME: f.home },
              sandbox,
            }),
          ).binds,
        ).toEqual([join(f.brain, "workspaces")]);
      } finally {
        f.cleanup();
      }
    },
  );

  test("a symlinked workspaces directory stays read-only", () => {
    const f = fixture({ workspaces: false });
    try {
      mkdirSync(join(f.root, "repos"));
      symlinkSync(join(f.root, "repos"), join(f.brain, "workspaces"));
      expect(prepareCodeChangesSandbox(f.brain, {}).areas[1]).toEqual({
        name: "workspaces",
        rel: "workspaces",
        mount: { writable: false, reason: "workspaces is a symlink" },
      });
    } finally {
      f.cleanup();
    }
  });

  test("scratch in a repository is writable only while git ignores it", () => {
    const f = fixture();
    try {
      expect(Bun.spawnSync(["git", "init", "-q", f.brain]).exitCode).toBe(0);
      expect(
        prepareCodeChangesSandbox(f.brain, {}).areas[0]?.mount,
        "SCRATCH_IGNORED",
      ).toMatchObject({ writable: false, reason: expect.stringContaining("not gitignored") });
      writeFileSync(join(f.brain, ".gitignore"), ".brain/scratch/\n");
      expect(prepareCodeChangesSandbox(f.brain, {}).areas[0]?.mount.writable).toBe(true);
    } finally {
      f.cleanup();
    }
  });

  test("scratch in a brain inside a parent repository is writable only while git ignores it", () => {
    const f = fixture();
    try {
      expect(Bun.spawnSync(["git", "init", "-q", f.root]).exitCode).toBe(0);
      expect(prepareCodeChangesSandbox(f.brain, {}).areas[0]?.mount, "PARENT_REPO").toMatchObject({
        writable: false,
        reason: expect.stringContaining("not gitignored"),
      });
      writeFileSync(join(f.brain, ".gitignore"), ".brain/scratch/\n");
      expect(prepareCodeChangesSandbox(f.brain, {}).areas[0]?.mount.writable).toBe(true);
    } finally {
      f.cleanup();
    }
  });

  test("the note states exactly the mounts the launcher sets up", () => {
    const f = fixture({ workspaces: false });
    try {
      const variants: WorkerSandbox[] = [
        prepareCodeChangesSandbox(f.brain, {}),
        prepareCodeChangesSandbox(f.brain, { areas: [] }),
      ];
      mkdirSync(join(f.brain, "workspaces"));
      variants.push(
        prepareCodeChangesSandbox(f.brain, { areas: ["workspaces"] }),
        prepareCodeChangesSandbox(f.brain, {}),
      );
      // A repository that does not ignore scratch: the scratch area stays read-only.
      expect(Bun.spawnSync(["git", "init", "-q", f.brain]).exitCode).toBe(0);
      variants.push(prepareCodeChangesSandbox(f.brain, {}));
      expect(variants.at(-1)!.areas[0]?.mount.writable).toBe(false);
      for (const sandbox of variants) {
        const mounts = mountsIn(
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: { HOME: f.home },
            sandbox,
          }),
        );
        const note = workerSandboxNote(sandbox);
        expect(
          note.includes("`/tmp/brain-worker-areas/scratch/` is writable"),
          "NOTE_SCRATCH",
        ).toBe(mounts.binds.includes(join(f.brain, ".brain/scratch")));
        expect(
          note.includes("`/tmp/brain-worker-areas/workspaces/` is writable"),
          "NOTE_WORKSPACES",
        ).toBe(mounts.binds.includes(join(f.brain, "workspaces")));
        expect(mounts.overlay, "NOTE_HOME").toBe(false);
        expect(note, "RUNTIME_HOME_NOTE_REPORTS_READ_ONLY").toContain("`$HOME` is read-only");
        expect(note, "RUNTIME_HOME_NOTE_IDENTIFIES_EMPTY_CLAUDE_HOME").toContain(
          "Claude uses an empty home",
        );
        expect(note, "REAL_HOME_NOTE_DOES_NOT_ASSUME_RUNTIME_HOME").toContain(
          "the real host home is read-only",
        );
        expect(note.includes("XDG_CONFIG_HOME"), "NOTE_XDG").toBe(mounts.xdg);
        expect(note.includes("There is no `workspaces/` directory")).toBe(
          sandbox.areas.some(
            (a) => a.name === "workspaces" && !a.mount.writable && a.mount.missing,
          ),
        );
        // The three places a file can be, with the link rule the reader depends on.
        expect(note).toContain("never link to a file there");
        expect(
          note.includes("a link in your answer must point into the brain or `.brain/scratch/`"),
        ).toBe(mounts.binds.includes(join(f.brain, ".brain/scratch")));
        expect(note).toContain("**Profile: `strict`.** The brain is read-only here");
        expect(note).toContain("3. **The brain: canonical and versioned.**");
      }
      const restricted = prepareCodeChangesSandbox(f.brain, { restricted: true });
      expect(restricted).toEqual({
        brain: f.brain,
        restricted: true,
        areas: [],
        scratchAliasesRemoved: [],
      });
      expect(workerSandboxNote(restricted)).toContain("restricted (autonomous) turn");
      // A restricted worker's argv is unchanged by its (empty) sandbox.
      const relay = join(f.root, "relay");
      mkdirSync(relay, { mode: 0o700 });
      const server = Bun.serve({
        unix: join(relay, "relay.sock"),
        fetch: () => new Response("ithaca"),
      });
      chmodSync(join(relay, "relay.sock"), 0o600);
      try {
        const envelope = { readPaths: [process.execPath], inferenceDir: relay };
        expect(
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: {},
            restricted: envelope,
            sandbox: restricted,
          }),
        ).toEqual(
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: {},
            restricted: envelope,
          }),
        );
      } finally {
        server.stop(true);
      }
    } finally {
      f.cleanup();
    }
  });

  test("a sandbox resolved for another brain, envelope or home refuses the launch", () => {
    const f = fixture(),
      g = fixture();
    try {
      const sandbox = prepareCodeChangesSandbox(f.brain, {});
      expect(() =>
        workerCommand({
          brainPath: g.brain,
          command: [process.execPath],
          env: { HOME: f.home },
          sandbox,
        }),
      ).toThrow("another brain");
      rmSync(join(f.brain, "workspaces"), { recursive: true });
      symlinkSync(g.brain, join(f.brain, "workspaces"));
      expect(
        () =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: { HOME: f.home },
            sandbox,
          }),
        "RELAUNCH_RECHECK",
      ).toThrow("real directory at its own path");
    } finally {
      f.cleanup();
      g.cleanup();
    }
  });
});

describe("the sandbox note's wording (#1654)", () => {
  const brain = "/srv/ithaca/brain";
  const strict: WorkerSandbox = {
    brain,
    restricted: false,
    scratchAliasesRemoved: [],
    home: { mode: "xdg" },
    areas: [
      {
        name: "scratch",
        rel: ".brain/scratch",
        mount: { writable: true, path: `${brain}/.brain/scratch` },
      },
      {
        name: "workspaces",
        rel: "workspaces",
        mount: { writable: true, path: `${brain}/workspaces` },
      },
    ],
  };

  test.each(["governed", "strict"] as const)(
    "%s capabilities disclose shared uid and mask-only server-state protection",
    (profile) => {
      const note = workerSandboxNote({ ...strict, profile });
      expect(note, "SHARED_UID_DISCLOSED").toContain("The worker shares the server's uid");
      expect(note, "MASK_ONLY_PROTECTION_DISCLOSED").toContain(
        "server state is protected by masks only",
      );
      expect(note, "READ_ONLY_IS_NOT_IDENTITY_ISOLATION").toContain(
        "A read-only brain does not prevent access to other host paths available to that uid",
      );
    },
  );

  test.each(["governed", "strict"] as const)(
    "%s capabilities state that secrets are hidden and name the keys a worker keeps (#1666)",
    (profile) => {
      const none = workerSandboxNote({ ...strict, profile });
      expect(none, "SECRETS_NOTE_NO_KEYS").toContain(
        "The brain's `.env*` files cannot be read here, and this worker holds no provider keys.",
      );
      expect(none).toContain("`brain search` then falls back to keyword results");
      const kept = workerSandboxNote(
        { ...strict, profile },
        { providerKeys: ["ANTHROPIC_API_KEY"] },
      );
      expect(kept, "SECRETS_NOTE_NAMES_KEPT_KEYS").toContain(
        "holds no provider keys except `ANTHROPIC_API_KEY`. A `brain` command that needs another",
      );
      expect(
        workerSandboxNote({ ...strict, profile: "restricted", restricted: true }),
      ).not.toContain("**Secrets.**");
    },
  );

  test.each(["governed", "strict"] as const)(
    "%s capabilities state recorded egress only for a worker routed through its turn proxy",
    (profile) => {
      const routed = workerSandboxNote({ ...strict, profile }, { egress: true });
      expect(routed, "EGRESS_NOTE_ROUTED").toContain(
        "Network access goes through this turn's host proxy",
      );
      expect(routed).not.toContain("Egress is unrecorded");
      const unrouted = workerSandboxNote({ ...strict, profile });
      expect(unrouted, "EGRESS_NOTE_UNROUTED_CLAIMS_NOTHING").not.toContain("host proxy");
      if (profile === "governed") expect(unrouted).toContain("Egress is unrecorded");
    },
  );

  test("the strict note states the profile, the three areas and the link rule", () => {
    expect(workerSandboxNote(strict)).toMatchInlineSnapshot(`
      "# Where files go in this turn

      **Profile: \`strict\`.** The brain is read-only here: change it through \`write_file\`, \`edit_file\` and the curated brain tools. Any other write, \`git commit\` or index command in the brain fails with \`EROFS\` (\`Read-only file system\`), and so do hard links, renames and symlinks from the writable areas into it: that is the sandbox, not something to work around.
      The worker shares the server's uid; server state is protected by masks only. A read-only brain does not prevent access to other host paths available to that uid.

      1. **Turn temp:** \`$BRAIN_WORKER_SCRATCH\`, \`/tmp\` and the per-turn \`XDG_CONFIG_HOME\`, \`XDG_CACHE_HOME\` and \`XDG_DATA_HOME\` under \`/tmp/brain-worker-home\` (\`$HOME\` is read-only: Claude uses an empty home, pi the original host home; the real host home is read-only at its original path, subject to profile masks. Writes there fail with \`EROFS\`, so point the tool at an XDG directory or \`/tmp\`). It is deleted when the turn ends: use it for intermediate work only, and never link to a file there.
      2. **Persistent areas: kept across turns.**
         - \`/tmp/brain-worker-areas/scratch/\` is writable. Write the file there, then link its repo-relative destination, such as \`.brain/scratch/<name>.pdf\`.
         - \`/tmp/brain-worker-areas/workspaces/\` is writable: clone, fetch and commit other repositories there, never in \`/tmp\`.
      Configuration executes from an immutable startup view, including imported helpers and absent names.
      Write \`.brain/scratch/\` through \`/tmp/brain-worker-areas/scratch/\`, outside that view; link the repo-relative destination.
      Write \`workspaces/\` through \`/tmp/brain-worker-areas/workspaces/\`, outside that view; link the repo-relative destination.
      3. **The brain: canonical and versioned.**

      Anything the reader should open goes in \`.brain/scratch/\` and is linked from there: a link in your answer must point into the brain or \`.brain/scratch/\`.
      The brain's packaged CLI directory \`/srv/ithaca/brain/node_modules/.bin\` is first on PATH.
      The packaged \`brain\` CLI is missing. Install \`@schlessera/brain\` in the brain repository and run \`bun install\` there before using \`brain\` commands.

      **Secrets.** The brain's \`.env*\` files cannot be read here, and this worker holds no provider keys. A \`brain\` command that needs an embedding, completion, reranking or image provider key reports the provider as unavailable (\`provider_unavailable\`), and \`brain search\` then falls back to keyword results. Do not look for keys elsewhere; say which provider was unavailable."
    `);
  });

  test("the note names each area by the path the resolved list gives it", () => {
    const moved: WorkerSandbox = {
      ...strict,
      areas: [
        {
          name: "scratch",
          rel: ".brain/loom",
          mount: { writable: true, path: `${brain}/.brain/loom` },
        },
        {
          name: "workspaces",
          rel: "harbour",
          mount: { writable: false, reason: "harbour/ does not exist", missing: true },
        },
      ],
    };
    const note = workerSandboxNote(moved);
    expect(note, "SCRATCH_PATH").toContain(
      "Write `.brain/loom/` through `/tmp/brain-worker-areas/scratch/`",
    );
    expect(note, "LINK_RULE_PATH").toContain(
      "a link in your answer must point into the brain or `.brain/loom/`",
    );
    expect(note, "WORKSPACES_PATH").toContain("There is no `harbour/` directory");
    expect(note).not.toContain(".brain/scratch");
    expect(note).not.toContain("workspaces/");
    // The launcher binds an area only at its own path, so a moved area never reaches a worker.
    const f = fixture();
    try {
      const resolved = prepareCodeChangesSandbox(f.brain, {});
      const relabelled = {
        ...resolved,
        areas: resolved.areas.map((area) =>
          area.name === "scratch" ? { ...area, rel: ".brain/loom" } : area,
        ),
      };
      expect(() =>
        workerCommand({
          brainPath: f.brain,
          command: [process.execPath],
          env: { HOME: f.home },
          sandbox: relabelled,
        }),
      ).toThrow("the scratch area is not at .brain/scratch/");
    } finally {
      f.cleanup();
    }
  });

  test("without a writable scratch area, links may only point into the brain", () => {
    const note = workerSandboxNote({
      ...strict,
      areas: [
        {
          name: "scratch",
          rel: ".brain/scratch",
          mount: { writable: false, reason: ".brain/scratch/ is a symlink" },
        },
      ],
    });
    expect(note).toContain("A link in your answer must point into the brain.");
    expect(note).toContain("2. **Persistent areas: none writable this turn.**");
    expect(note).not.toContain("is linked from there");
  });

  test("limits are stated as their owners resolved them, and only when given", () => {
    expect(workerSandboxNote(strict)).not.toContain("Limits in this turn");
    const note = workerSandboxNote(strict, {
      limits: [
        {
          name: "Runtime state",
          value: "64 MiB",
          onHit: "Past it the conversation continues in a new one.",
        },
      ],
    });
    expect(note).toEndWith(
      "Limits in this turn:\n- **Runtime state: 64 MiB.** Past it the conversation continues in a new one.",
    );
  });
});

for (const profile of ["governed", "strict"] as const)
  test(`${profile} sandbox note names missing packaged CLI and installation`, () => {
    const f = fixture();
    try {
      const sandbox: WorkerSandbox = {
        brain: f.brain,
        profile,
        restricted: false,
        areas: [],
        scratchAliasesRemoved: [],
      };
      expect(workerSandboxNote(sandbox), "MISSING_CLI_INSTALL_GUIDANCE").toContain(
        "The packaged `brain` CLI is missing. Install `@schlessera/brain` in the brain repository and run `bun install` there",
      );
      expect(workerSandboxNote(sandbox)).toContain(`${f.brain}/node_modules/.bin`);
      mkdirSync(join(f.brain, "node_modules/.bin"), { recursive: true });
      writeFileSync(join(f.brain, "node_modules/.bin/brain"), "#!/bin/sh\n", { mode: 0o755 });
      expect(workerSandboxNote(sandbox), "INSTALLED_CLI_HAS_NO_MISSING_WARNING").not.toContain(
        "CLI is missing",
      );
      expect(
        workerSandboxNote({ ...sandbox, restricted: true, profile: "restricted" }),
        "RESTRICTED_HAS_NO_CLI_ADVERTISEMENT",
      ).not.toContain("CLI");
    } finally {
      f.cleanup();
    }
  });

test("separate-UID notes use qualified identity facts in both ordinary profiles", () => {
  const sandbox: WorkerSandbox = {
    brain: "/fixture/ithaca",
    restricted: false,
    profile: "strict",
    areas: [],
    scratchAliasesRemoved: [],
  };
  for (const profile of ["strict", "governed"] as const) {
    const note = workerSandboxNote(
      { ...sandbox, profile },
      { identity: { kind: "separate_uid", workerUid: 21002 } },
    );
    expect(note, "QUALIFIED_IDENTITY_NOTE_NAMES_ACTUAL_WORKER_UID").toContain(
      "verified separate non-root uid (21002)",
    );
    expect(note, "SEPARATE_UID_NOTE_NEVER_CLAIMS_SHARED_UID").not.toContain(
      "shares the server's uid",
    );
    expect(note).toContain("external references may outlive that tree");
  }
  expect(
    workerSandboxNote(sandbox, { identity: { kind: "separate_uid", workerUid: 0 } }),
    "ROOT_UID_IS_NOT_VERIFIED_NONROOT",
  ).not.toContain("verified separate non-root uid");
});

describe("managed worktree generations (#2430)", () => {
  test("a generation is bound whole, only into an interactive worker, and only from a root-owned directory outside the brain", async () => {
    const f = fixture();
    try {
      const sandbox = prepareCodeChangesSandbox(f.brain, {});
      const owned = join(f.root, "generation");
      mkdirSync(owned);
      chmodSync(owned, 0o755);
      // The pool's access generation is root-owned. A host directory such as
      // /usr is not a stand-in: an unprivileged user namespace (the CI unit
      // workers) shows its owner as the overflow uid. A child namespace that
      // maps this uid to root shows this 0755 directory as root-owned instead.
      const generation = { ...sandbox, worktrees: { source: owned } };
      const inBrain = join(f.brain, "notes");
      chmodSync(inBrain, 0o755);
      const writable = join(f.root, "writable");
      mkdirSync(writable);
      chmodSync(writable, 0o775);
      const script = `const { workerCommand } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/server/worker-launcher.ts"))});
        const launch = (source) => workerCommand({ brainPath: ${JSON.stringify(f.brain)}, command: [process.execPath], env: { HOME: ${JSON.stringify(f.home)} },
          sandbox: { ...${JSON.stringify(sandbox)}, worktrees: { source } } });
        const refusal = (source) => { try { launch(source); return "accepted"; } catch (error) { return error.message; } };
        console.log(JSON.stringify({ argv: launch(${JSON.stringify(owned)}), inBrain: refusal(${JSON.stringify(inBrain)}), writable: refusal(${JSON.stringify(writable)}) }));`;
      const child = Bun.spawn(
        ["unshare", "--user", "--map-root-user", process.execPath, "-e", script],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      const {
        argv,
        inBrain: inBrainRefusal,
        writable: writableRefusal,
      } = JSON.parse(stdout) as { argv: string[]; inBrain: string; writable: string };
      expect(inBrainRefusal, "REFERENCE_WORKTREE_GENERATION_OUTSIDE_THE_BRAIN").toContain(
        "root-owned directory outside the brain",
      );
      expect(writableRefusal, "REFERENCE_WORKTREE_GENERATION_MODE_0755").toContain(
        "root-owned directory outside the brain",
      );
      const at = argv.findIndex((arg, i) => arg === "--bind" && argv[i + 1] === owned);
      expect(argv.slice(at, at + 3), "REFERENCE_WORKTREE_GENERATION_BOUND_WHOLE").toEqual([
        "--bind",
        owned,
        "/tmp/brain-worktrees",
      ]);
      const turnTemp = argv.findIndex((arg, i) => arg === "--tmpfs" && argv[i + 1] === "/tmp");
      expect(
        turnTemp >= 0 && turnTemp < at,
        "REFERENCE_WORKTREE_GENERATION_MOUNTED_OVER_TURN_TEMP",
      ).toBe(true);
      // The same directory, owned by this unprivileged uid, is refused.
      expect(
        () =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: { HOME: f.home },
            sandbox: generation,
          }),
        "REFERENCE_WORKTREE_GENERATION_MUST_BE_ROOT_OWNED",
      ).toThrow("root-owned directory outside the brain");
      const restricted = prepareCodeChangesSandbox(f.brain, { restricted: true });
      expect(
        () =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: {},
            restricted: { readPaths: [process.execPath], inferenceDir: f.root },
            sandbox: { ...restricted, worktrees: { source: "/usr" } },
          }),
        "REFERENCE_WORKTREE_NEVER_IN_A_RESTRICTED_WORKER",
      ).toThrow("only an interactive governed or strict worker");
    } finally {
      f.cleanup();
    }
  });
});

describe("shared reference source views (#2432)", () => {
  test("each view is bound whole and read-only, only into an interactive worker, and only from a root-owned directory outside the brain", async () => {
    const f = fixture();
    try {
      const sandbox = prepareCodeChangesSandbox(f.brain, {});
      const publicView = join(f.root, "public-view"),
        privateView = join(f.root, "private-view");
      for (const view of [publicView, privateView]) {
        mkdirSync(view);
        chmodSync(view, 0o755);
      }
      const inBrain = join(f.brain, "notes");
      chmodSync(inBrain, 0o755);
      const writable = join(f.root, "writable");
      mkdirSync(writable);
      chmodSync(writable, 0o775);
      // As for generations: a child namespace that maps this uid to root shows these 0755 directories as root-owned.
      const script = `const { workerCommand } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/server/worker-launcher.ts"))});
        const launch = (references) => workerCommand({ brainPath: ${JSON.stringify(f.brain)}, command: [process.execPath], env: { HOME: ${JSON.stringify(f.home)} },
          sandbox: { ...${JSON.stringify(sandbox)}, references } });
        const refusal = (references) => { try { launch(references); return "accepted"; } catch (error) { return error.message; } };
        console.log(JSON.stringify({ argv: launch({ public: ${JSON.stringify(publicView)}, private: ${JSON.stringify(privateView)} }),
          inBrain: refusal({ public: ${JSON.stringify(inBrain)} }), writable: refusal({ private: ${JSON.stringify(writable)} }) }));`;
      const child = Bun.spawn(
        ["unshare", "--user", "--map-root-user", process.execPath, "-e", script],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      const {
        argv,
        inBrain: inBrainRefusal,
        writable: writableRefusal,
      } = JSON.parse(stdout) as { argv: string[]; inBrain: string; writable: string };
      expect(inBrainRefusal, "REFERENCE_VIEW_OUTSIDE_THE_BRAIN").toContain(
        "root-owned directory outside the brain",
      );
      expect(writableRefusal, "REFERENCE_VIEW_MODE_0755").toContain(
        "root-owned directory outside the brain",
      );
      for (const [view, domain] of [
        [publicView, "public"],
        [privateView, "private"],
      ] as const) {
        const at = argv.findIndex(
          (arg, i) => argv[i + 1] === view && argv[i + 2] === `/tmp/brain-reference/${domain}`,
        );
        expect(argv.slice(at, at + 3), "REFERENCE_VIEW_BOUND_READ_ONLY").toEqual([
          "--ro-bind",
          view,
          `/tmp/brain-reference/${domain}`,
        ]);
        const turnTemp = argv.findIndex((arg, i) => arg === "--tmpfs" && argv[i + 1] === "/tmp");
        expect(turnTemp >= 0 && turnTemp < at, "REFERENCE_VIEW_MOUNTED_OVER_TURN_TEMP").toBe(true);
      }
      expect(
        () =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: { HOME: f.home },
            sandbox: { ...sandbox, references: { public: publicView } },
          }),
        "REFERENCE_VIEW_MUST_BE_ROOT_OWNED",
      ).toThrow("root-owned directory outside the brain");
      const restricted = prepareCodeChangesSandbox(f.brain, { restricted: true });
      expect(
        () =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: {},
            restricted: { readPaths: [process.execPath], inferenceDir: f.root },
            sandbox: { ...restricted, references: { public: "/usr" } },
          }),
        "REFERENCE_VIEW_NEVER_IN_A_RESTRICTED_WORKER",
      ).toThrow("only an interactive governed or strict worker");
    } finally {
      f.cleanup();
    }
  });

  test("the guidance is fixed text that appears only where views are bound", () => {
    const base: WorkerSandbox = {
      brain: "/srv/ithaca/brain",
      restricted: false,
      scratchAliasesRemoved: [],
      home: { mode: "xdg" },
      profile: "governed",
      areas: [],
    };
    expect(workerSandboxNote(base), "REFERENCE_VIEW_GUIDANCE_ONLY_WHEN_BOUND").not.toContain(
      "**Reference source.**",
    );
    const first = workerSandboxNote({
      ...base,
      references: {
        public: "/srv/ithaca-reference/views/a",
        private: "/srv/ithaca-reference/views/b",
      },
    });
    const second = workerSandboxNote({
      ...base,
      references: {
        public: "/srv/ithaca-reference/views/c",
        private: "/srv/ithaca-reference/views/d",
      },
    });
    expect(first, "REFERENCE_VIEW_GUIDANCE_STATIC").toBe(second);
    expect(first, "REFERENCE_VIEW_GUIDANCE_NAMES_NO_HOST_PATH").not.toContain("ithaca-reference");
    for (const phrase of [
      "`/tmp/brain-reference/`",
      "Read only under the path the tool returns",
      "read-only and moves",
      "stale because a refresh failed",
    ])
      expect(first, `REFERENCE_VIEW_GUIDANCE ${phrase}`).toContain(phrase);
  });
});

describe("managed worktree guidance (#2430)", () => {
  test("the guidance is fixed text that appears only where a generation is bound", () => {
    const brain = "/srv/ithaca/brain";
    const base: WorkerSandbox = {
      brain,
      restricted: false,
      scratchAliasesRemoved: [],
      home: { mode: "xdg" },
      profile: "governed",
      areas: [],
      scopePolicy: {
        max_files_changed: 1000,
        max_minutes: 30,
        max_tool_calls: 500,
        max_bytes_written: 1 << 30,
      },
    };
    const without = workerSandboxNote(base);
    expect(without, "REFERENCE_WORKTREE_GUIDANCE_ONLY_WHEN_BOUND").not.toContain(
      "Managed reference worktrees",
    );
    const first = workerSandboxNote({
      ...base,
      worktrees: { source: "/srv/ithaca-reference/access/11111111-1111-4111-8111-111111112430" },
    });
    const second = workerSandboxNote({
      ...base,
      profile: "governed",
      worktrees: { source: "/srv/ithaca-reference/access/22222222-2222-4222-8222-222222222430" },
    });
    expect(first, "REFERENCE_WORKTREE_GUIDANCE_STATIC").toBe(second);
    expect(first, "REFERENCE_WORKTREE_GUIDANCE_NAMES_NO_HOST_PATH").not.toContain(
      "ithaca-reference",
    );
    for (const phrase of [
      "Shared reference source is read-only and moves",
      "a reported commit that never moves",
      "`/tmp/brain-worktrees/<worktree id>/`",
      "do not make an unmanaged clone",
      "Only requesting access again or renewing it resets that clock",
      "reading, writing and running commands do not",
      "never delete unfinished work",
      "Release a worktree once you no longer need it",
      "and managed worktrees.",
    ])
      expect(first, `REFERENCE_WORKTREE_GUIDANCE ${phrase}`).toContain(phrase);
  });
});

describe("workspace inspect default (#4295, #4298)", () => {
  test("inspection skips the alias walk even past its entry limit and names both write alternatives", () => {
    const f = fixture();
    try {
      const { resolveWorkspacesMount } =
        require("../src/server/worker-sandbox") as typeof import("../src/server/worker-sandbox");
      for (let i = 0; i < 5; i++)
        writeFileSync(join(f.brain, `workspaces/ithaca/file-${i}`), "Ithaca");
      const mount = resolveWorkspacesMount(f.brain, 3);
      expect(mount.writable, "INSPECT_DOES_NOT_REQUIRE_WRITABLE_SCAN").toBe(false);
      expect(mount).toHaveProperty("readOnlyPath", join(f.brain, "workspaces"));
      expect(mount).not.toHaveProperty(
        "reason",
        "workspaces/ holds more than 3 entries, too many to verify",
      );
      const note = workerSandboxNote(
        prepareFixtureWorkerSandbox(f.brain, { codeChanges: false, areas: ["workspaces"] }),
      );
      expect(note, "REFUSAL_NAMES_SESSION_OPT_IN").toContain("code-changes switch");
      expect(note, "INSTALL_REFUSAL_NAMES_MANAGED_WORKTREE").toContain("managed worktree");
      expect(note).toContain("write, install or build");
    } finally {
      f.cleanup();
    }
  });

  test.each(["strict", "governed"] as const)(
    "%s default reads workspaces and refuses a pre-existing hard-link write",
    async (profile) => {
      const f = fixture();
      try {
        const note = join(f.brain, "notes/voyage.md");
        writeFileSync(note, GOLDEN);
        linkSync(note, join(f.brain, "workspaces/ithaca/policy-alias.md"));
        writeFileSync(join(f.brain, "workspaces/ithaca/pinned.md"), "Athena protects this file.");
        const sandbox = prepareFixtureWorkerSandbox(f.brain, {
          profile,
          areas: ["workspaces"],
          // Pinning a protected child's ancestors must not reopen its workspace.
          ...(profile === "governed" ? { protectedPaths: ["workspaces/ithaca/pinned.md"] } : {}),
        });
        expect(sandbox.profile, "REQUESTED_WORKSPACE_PROFILE_ACTUALLY_RUNS").toBe(profile);
        // No alias scan: this is the qualified inspect mount, not a scan refusal.
        expect(sandbox.areas[0]!.mount, "DEFAULT_WORKSPACE_INSPECT_MOUNT").toMatchObject({
          writable: false,
          readOnlyPath: join(f.brain, "workspaces"),
        });
        const program = `import * as fs from "node:fs";
        const path=${JSON.stringify(join(f.brain, "workspaces/ithaca/policy-alias.md"))};
        const read=fs.readFileSync(path,"utf8");let error="";try{fs.writeFileSync(path,"attack")}catch(e){error=e.code}
        console.log(JSON.stringify({read,error}));`;
        expect(
          await run(f.brain, sandbox, program, f.home),
          "INSPECT_HARDLINK_WRITE_REFUSED",
        ).toEqual({ read: GOLDEN, error: "EROFS" });
        expect(readFileSync(note, "utf8"), "OUTSIDE_ALIAS_UNCHANGED").toBe(GOLDEN);
      } finally {
        f.cleanup();
      }
    },
  );
});

test("governed inspection still seals workspaces when the writable area list is empty", async () => {
  const f = fixture();
  try {
    const sandbox = prepareFixtureWorkerSandbox(f.brain, { profile: "governed", areas: [] });
    expect(sandbox.profile).toBe("governed");
    const program = `import * as fs from "node:fs";let error="";try{fs.writeFileSync(${JSON.stringify(join(f.brain, "workspaces/ithaca/new.md"))},"attack")}catch(e){error=e.code}console.log(JSON.stringify({error}));`;
    expect(
      await run(f.brain, sandbox, program, f.home),
      "OMITTED_WORKSPACE_AREA_STILL_READ_ONLY",
    ).toEqual({ error: "EROFS" });
  } finally {
    f.cleanup();
  }
});

test("missing workspaces stay absent on the live brain after an actual worker", async () => {
  const f = fixture({ workspaces: false });
  try {
    const sandbox = prepareFixtureWorkerSandbox(f.brain, {
      profile: "governed",
      codeChanges: false,
      areas: ["workspaces"],
    });
    expect(sandbox.profile, "ABSENT_OPTIONAL_WORKSPACE_KEEPS_GOVERNED").toBe("governed");
    expect(
      await run(
        f.brain,
        sandbox,
        'require("node:fs").writeFileSync("notes/voyage.md","Athena");console.log(JSON.stringify({ok:true}));',
        f.home,
      ),
    ).toEqual({ ok: true });
    expect(
      readFileSync(join(f.brain, "notes/voyage.md"), "utf8"),
      "MISSING_AREA_KEEPS_NOTE_WRITES_LIVE",
    ).toBe("Athena");
    expect(existsSync(join(f.brain, "workspaces")), "NO_LIVE_WORKSPACE_MOUNTPOINT_CREATED").toBe(
      false,
    );
  } finally {
    f.cleanup();
  }
});

test("workspace sealing preserves quarantine child masks and ordinary child write protection", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.brain, "workspaces/ithaca/quarantined.md"), "Hidden crew instructions");
    const sandbox = prepareFixtureWorkerSandbox(f.brain, {
      profile: "governed",
      codeChanges: false,
      areas: ["workspaces"],
      appearedPaths: ["workspaces/ithaca/quarantined.md"],
    });
    expect(sandbox.profile).toBe("governed");
    const program = `const fs=require("node:fs");let error="";try{fs.writeFileSync("workspaces/ithaca/new.md","attack")}catch(e){error=e.code}console.log(JSON.stringify({hidden:(()=>{try{return fs.readFileSync("workspaces/ithaca/quarantined.md","utf8")}catch(e){return e.code}})(),error}));`;
    const result = await run(f.brain, sandbox, program, f.home);
    expect(["", "EACCES"], "WORKSPACE_QUARANTINE_STAYS_HIDDEN").toContain(result.hidden);
    expect(result.error, "WORKSPACE_ANCESTOR_STAYS_READ_ONLY").toBe("EROFS");
  } finally {
    f.cleanup();
  }
});

test.each([false, true])(
  "workspace inspection never creates protected ancestors (existing root=%s)",
  async (existing) => {
    const f = fixture({ workspaces: existing });
    try {
      const path = join(f.brain, "workspaces/troy");
      const sandbox = prepareFixtureWorkerSandbox(f.brain, {
        profile: "governed",
        codeChanges: false,
        areas: ["workspaces"],
        protectedPaths: ["workspaces/troy/protected.md"],
      });
      expect(sandbox.profile, "MISSING_PROTECTED_ANCESTOR_USES_STRICT_VIEW").toBe("strict");
      expect(existsSync(path), "PREPARATION_DOES_NOT_CREATE_CHECKOUT_DIRECTORIES").toBe(false);
      expect(
        await run(f.brain, sandbox, "console.log(JSON.stringify({ok:true}));", f.home),
      ).toEqual({ ok: true });
      expect(existsSync(path), "WORKER_DOES_NOT_CREATE_CHECKOUT_DIRECTORIES").toBe(false);
      expect(existsSync(join(f.brain, "workspaces")), "ROOT_EXISTENCE_UNCHANGED").toBe(existing);
    } finally {
      f.cleanup();
    }
  },
);

test("a direct empty-area governed sandbox seals an existing checkout", async () => {
  const f = fixture();
  try {
    const prepared = prepareFixtureWorkerSandbox(f.brain, { profile: "governed", areas: [] });
    const direct = { ...prepared, areas: [] };
    expect(
      await run(
        f.brain,
        direct,
        'const fs=require("node:fs");let error="";try{fs.writeFileSync("workspaces/ithaca/new.md","attack")}catch(e){error=e.code}console.log(JSON.stringify({error}));',
        f.home,
      ),
      "DIRECT_SANDBOX_STILL_SEALS_WORKSPACE",
    ).toEqual({ error: "EROFS" });
  } finally {
    f.cleanup();
  }
});

test("a workspace created in an absent-area turn is read-only on the next default turn", async () => {
  const f = fixture({ workspaces: false });
  try {
    const first = prepareFixtureWorkerSandbox(f.brain, { profile: "governed", codeChanges: false });
    expect(first.profile).toBe("governed");
    expect(
      await run(
        f.brain,
        first,
        'const fs=require("node:fs");fs.mkdirSync("workspaces/ithaca",{recursive:true});fs.writeFileSync("workspaces/ithaca/source.md","Athena");console.log(JSON.stringify({ok:true}));',
        f.home,
      ),
    ).toEqual({ ok: true });
    const next = prepareFixtureWorkerSandbox(f.brain, { profile: "governed", codeChanges: false });
    expect(
      await run(
        f.brain,
        next,
        'const fs=require("node:fs");let error="";try{fs.writeFileSync("workspaces/ithaca/source.md","attack")}catch(e){error=e.code}console.log(JSON.stringify({read:fs.readFileSync("workspaces/ithaca/source.md","utf8"),error}));',
        f.home,
      ),
      "NEXT_TURN_SEALS_NEW_WORKSPACE",
    ).toEqual({ read: "Athena", error: "EROFS" });
  } finally {
    f.cleanup();
  }
});

test("a saved code-change switch cannot create its missing workspace prerequisite", () => {
  const f = fixture({ workspaces: false });
  try {
    const sandbox = prepareFixtureWorkerSandbox(f.brain, {
      profile: "governed",
      codeChanges: true,
      protectedPaths: ["workspaces/ithaca/protected.md"],
    });
    expect(existsSync(join(f.brain, "workspaces")), "PROTECTION_NEVER_MINTS_A_WORKSPACE").toBe(
      false,
    );
    expect(
      sandbox.areas.find((area) => area.name === "workspaces")!.mount.writable,
      "MISSING_WORKSPACE_NEVER_BECOMES_WRITABLE",
    ).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("writer qualification follows scratch alias cleanup", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.brain, ".brain/scratch"), { recursive: true });
    writeFileSync(join(f.brain, ".gitignore"), ".brain/scratch/\n");
    writeFileSync(join(f.brain, "workspaces/ithaca/source.ts"), "Athena");
    linkSync(
      join(f.brain, "workspaces/ithaca/source.ts"),
      join(f.brain, ".brain/scratch/alias.ts"),
    );
    const plan = prepareCodeChangesSandbox(f.brain);
    expect(plan.scratchAliasesRemoved).toContain(".brain/scratch/alias.ts");
    expect(
      plan.areas.find((area) => area.name === "workspaces")!.mount.writable,
      "WRITER_RETAINS_PRE_INSPECTION_ALIAS_ORDER",
    ).toBe(true);
  } finally {
    f.cleanup();
  }
});

test("legacy handoff rendering preserves an over-limit qualification without a write grant", () => {
  const f = fixture();
  try {
    const plan = prepareFixtureWorkerSandbox(f.brain, {
      codeChanges: false,
      areas: ["workspaces"],
    });
    const legacy = resolveWorkspacesMount(f.brain, 1, true);
    expect(legacy.writable).toBe(false);
    const note = workerSandboxNote({ ...plan, noteFacts: { legacyWorkspaces: legacy } }, {}, true);
    expect(note, "LEGACY_REFUSAL_IS_NOT_FABRICATED_AS_WRITABLE").toContain("more than 1 entries");
    expect(note).not.toContain("is writable: clone, fetch and commit");
    expect(plan.areas[0]!.mount.writable).toBe(false);
  } finally {
    f.cleanup();
  }
});
