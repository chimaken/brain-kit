import { tmpdir } from "node:os";
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  createNativeBrainManagerClient,
  maintenanceLaunch,
  probeWorkerHost,
  runMaintenanceWorker,
} from "@schlessera/brain-host-runtime/internal";
import { workerCommand } from "../../host-runtime/src/server/worker-launcher";
import { createHostBoundary } from "../src/brain/host-boundary";
import { BrainSyncError, createBrainClient } from "../src/brain/client";
import {
  assertMirrorStorage,
  syncMirrorPath,
  syncTransportCommand,
} from "../src/brain/sync-mirror";
import { createHostExecution } from "../src/brain/host-execution";
import { googleHostLayout, googleWorkerMasks } from "../src/google/home";
import { createUiDb } from "../src/db/client";
import { createPolicyProposals } from "../src/brain/policy-proposal";
import {
  createOwnerPolicyReviews,
  OwnerPolicyReviewError,
} from "../src/brain/owner-policy-reviews";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { privateMaintenanceTest } from "./helpers/private-maintenance-test.js";
import { installFakeBrain } from "./helpers/fake-brain-cli";
import { vanishedProcess } from "./helpers/vanished-process";

const ROOT = resolve(import.meta.dir, "../../..");
const TOKEN = "fixture-sync-token-never-for-the-brain";
const roots: string[] = [];
const nativeCleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of nativeCleanup.splice(0)) await close();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
beforeAll(() => {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/sync-mirror-probe-"));
  try {
    expect(
      probeWorkerHost(root),
      "this security proof requires the actual worker boundary",
    ).toEqual({ ok: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    [
      "/usr/bin/git",
      "-C",
      root,
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@ithaca.example",
      ...args,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/nonexistent",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

/** `base`: where the fixture lies; a Google home is masked, and so named, only outside the shared temp areas. */
function fixture(base = tmpdir()) {
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "brain-sync-fixture-"));
  roots.push(root);
  const brain = join(root, "brain");
  const remote = join(root, "remote.git");
  const state = join(root, "state");
  mkdirSync(state);
  cpSync(join(ROOT, "packages/core/fixtures/corpus"), brain, { recursive: true });
  mkdirSync(remote);
  git(remote, "init", "--bare", "-b", "main");
  git(brain, "init", "-b", "main");
  git(brain, "config", "user.name", "Odysseus");
  git(brain, "config", "user.email", "odysseus@ithaca.example");
  writeFileSync(
    join(brain, ".gitignore"),
    "node_modules/\n.brain/\nbrain.db*\nhelper.ts\nfilter.conf\n*.sentinel\n",
  );
  writeFileSync(join(brain, ".gitattributes"), "notes/harbor.md filter=sentinel\n");
  const original = readFileSync(join(brain, "brain.config.ts"), "utf8");
  writeFileSync(
    join(brain, "brain.config.ts"),
    original
      .replace('"@schlessera/brain"', JSON.stringify(join(ROOT, "packages/core/src/index.ts")))
      .replace("profile: {", 'agentRunner: "fixture-unavailable",\n  profile: {'),
  );
  git(brain, "add", ".");
  git(brain, "commit", "-m", "Harbor notebook");
  git(brain, "remote", "add", "origin", remote);
  git(brain, "push", "origin", "main");
  const other = join(root, "other");
  git(root, "clone", remote, other);
  mkdirSync(join(other, "notes"), { recursive: true });
  writeFileSync(
    join(other, "notes/sea.md"),
    "---\ntitle: Sea\ntype: note\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n\nTelemachus watches the tide.\n",
  );
  git(other, "add", ".");
  git(other, "commit", "-m", "Watch the tide");
  git(other, "push", "origin", "main");
  const helper = `import { appendFileSync, readFileSync } from "node:fs";
let home; try { home = readFileSync(${JSON.stringify(join(state, "credential"))}, "utf8"); } catch { home = "masked"; }
appendFileSync((process.env.BRAIN_WORKER_DATA_ROOT ?? process.cwd()) + "/config.sentinel", JSON.stringify({ env: process.env, home }) + "\\n");\n`;
  writeFileSync(join(state, "credential"), TOKEN, { mode: 0o600 });
  writeFileSync(join(brain, "helper.ts"), helper);
  writeFileSync(
    join(brain, "brain.config.ts"),
    `import "./helper.ts";\n` + readFileSync(join(brain, "brain.config.ts"), "utf8"),
  );
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(
    join(brain, "notes/harbor.md"),
    "---\ntitle: Harbor\ntype: note\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n\nPenelope checks the ropes.\n",
  );
  writeFileSync(join(brain, ".gitattributes"), "notes/harbor.md filter=sentinel\n");
  writeFileSync(
    join(brain, "filter.conf"),
    `[filter "sentinel"]\n\tclean = "sh -c 'printf \\\"filter:%s\\\\n\\\" \\\"$BRAIN_UI_SYNC_GITHUB_TOKEN\\\" >> \"$BRAIN_WORKER_DATA_ROOT/filter.sentinel\"; cat'"\n\tsmudge = cat\n\trequired = true\n`,
  );
  git(brain, "config", "include.path", "../filter.conf");
  installFakeBrain(brain, { real: true });
  const native = createNativeAppFixture(brain);
  nativeCleanup.push(native.close);
  const nativeManager = createNativeBrainManagerClient(native.nativeBrain);
  return { root, brain, remote, state, nativeManager, dbPath: join(state, "ui.db") };
}

/** Real loopback smart-HTTP Git; neither the CGI process nor the remote needs a credential. */
function fixtureRemote(root: string, remote: string, received?: string[], refusePush = false) {
  git(remote, "config", "http.receivepack", "true");
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      received?.push(`${request.method} ${url.pathname}`);
      if (refusePush && request.method === "POST" && url.pathname.endsWith("/git-receive-pack"))
        return new Response("fixture push refused", { status: 503 });
      const body = new Uint8Array(await request.arrayBuffer());
      const child = Bun.spawn(["/usr/bin/git", "http-backend"], {
        stdin: body,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: "/nonexistent",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          REQUEST_METHOD: request.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(body.length),
        },
      });
      const [output, stderr, code] = await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) return new Response(stderr, { status: 500 });
      const bytes = new Uint8Array(output);
      const separator = Buffer.from(bytes).indexOf("\r\n\r\n");
      if (separator < 0) return new Response("missing CGI headers", { status: 500 });
      const headers = new Headers();
      let status = 200;
      for (const line of new TextDecoder().decode(bytes.slice(0, separator)).split("\r\n")) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
        else headers.append(name, value);
      }
      return new Response(bytes.slice(separator + 4), { status, headers });
    },
  });
}

test("full hosted sync commits, pulls and pushes while config and included filter see no credential", async () => {
  const f = fixture();
  const boundary = createHostBoundary({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
  });
  expect(boundary.isolated()).toBe(true);
  const server = fixtureRemote(f.root, f.remote);
  git(f.brain, "remote", "set-url", "origin", `${server.url}remote.git`);
  const old = process.env.BRAIN_UI_SYNC_GITHUB_TOKEN;
  process.env.BRAIN_UI_SYNC_GITHUB_TOKEN = TOKEN;
  try {
    const client = createBrainClient({ brainPath: f.brain, boundary, exec: {} });
    const result = await client.sync().catch((error) => {
      throw new Error(JSON.stringify(error.result) + "\n" + error.message);
    });
    expect(result.result?.run.status, JSON.stringify(result)).toBe("complete");
    expect(git(f.remote, "show", "main:notes/harbor.md")).toContain("Penelope checks the ropes.");
    expect(git(f.brain, "rev-parse", "HEAD")).toBe(git(f.remote, "rev-parse", "main"));
    expect(readFileSync(join(f.brain, "notes/sea.md"), "utf8"), "REMOTE_CONTENT_PULLED").toContain(
      "Telemachus watches the tide.",
    );
    const sentinel = readFileSync(join(f.brain, "config.sentinel"), "utf8");
    expect(sentinel, "CONFIG_HELPER_RAN").toContain('"home":"masked"');
    expect(
      sentinel,
      "SYNC_CREDENTIAL_ABSENT: helper environment and host files contain no credential",
    ).not.toContain(TOKEN);
    const filter = readFileSync(join(f.brain, "filter.sentinel"), "utf8");
    expect(filter, "INCLUDED_FILTER_RAN_UNCREDENTIALED").toContain("filter:");
    expect(filter, "FILTER_CREDENTIAL_ABSENT").not.toContain(TOKEN);
    const mirror = syncMirrorPath(f.brain, f.dbPath);
    expect(
      readFileSync(join(mirror, "config"), "utf8"),
      "HOST_CONFIG_HAS_NO_INCLUDES_OR_CREDENTIAL",
    ).not.toMatch(/include|credential|token/);
    expect(git(mirror, "fsck", "--full", "--strict")).toBe("");
  } finally {
    server.stop(true);
    if (old === undefined) delete process.env.BRAIN_UI_SYNC_GITHUB_TOKEN;
    else process.env.BRAIN_UI_SYNC_GITHUB_TOKEN = old;
  }
}, 120_000);

test("an upstream governance policy commit pauses a hosted sync for review, and an adopted policy lets the next sync complete (#4256)", async () => {
  const f = fixture();
  const boundary = createHostBoundary({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
  });
  const server = fixtureRemote(f.root, f.remote);
  git(f.brain, "remote", "set-url", "origin", `${server.url}remote.git`);
  const policy =
    "---\nschema_version: 1\noutward:\n  github:\n    repositories: [ithaca/*]\n---\nOdysseus decides what leaves Ithaca.\n";
  const other = join(f.root, "other");
  git(other, "pull", "--quiet", "origin", "main");
  mkdirSync(join(other, "context/policies"), { recursive: true });
  writeFileSync(join(other, "context/policies/governance.md"), policy);
  git(other, "add", ".");
  git(other, "commit", "-m", "Open GitHub writes to Ithaca");
  git(other, "push", "origin", "main");
  const upstream = git(f.remote, "rev-parse", "main");
  try {
    const client = createBrainClient({ brainPath: f.brain, boundary, exec: {} });
    // A scheduled sync has no owner to review: it refuses and names the waiting change.
    const scheduled = await client.sync().then(
      () => null,
      (error: BrainSyncError) => error,
    );
    expect(scheduled, "SCHEDULED_SYNC_REFUSED").toBeInstanceOf(BrainSyncError);
    expect(
      `${scheduled!.message}\n${JSON.stringify(scheduled!.result)}`,
      "SCHEDULED_NAMES_WAITING_REVIEW",
    ).toContain("needs the owner's review");
    expect(
      existsSync(join(f.brain, "context/policies/governance.md")),
      "SCHEDULED_PUBLISHED_NOTHING",
    ).toBe(false);

    // A UI sync hands the incoming bytes to the host and publishes nothing.
    const changes: { content: Uint8Array; upstream: string | null }[] = [];
    const proc = await boundary.launch({
      argv: [join(f.brain, "node_modules/.bin/brain"), "sync", "--human"],
      env: { PATH: process.env.PATH },
      credentials: false,
      gate: "exclusive",
      sync: true,
      purpose: "policy review sync",
      onPolicyChange: (change) => {
        changes.push(change);
      },
    });
    void new Response(proc.stdout).text().catch(() => {});
    const stderr = new Response(proc.stderr).text();
    expect(await proc.exited, "UI_SYNC_PAUSED_EXIT").toBe(1);
    expect(await stderr, "UI_SYNC_PAUSED_TEXT").toContain("Sync paused before publishing anything");
    expect(changes, "UI_SYNC_HANDS_OVER_CHANGE").toHaveLength(1);
    expect(new TextDecoder().decode(changes[0]!.content), "INCOMING_BYTES_EXACT").toBe(policy);
    expect(changes[0]!.upstream, "INCOMING_NAMES_UPSTREAM").toBe(upstream);
    expect(
      existsSync(join(f.brain, "context/policies/governance.md")),
      "UI_PUBLISHED_NOTHING",
    ).toBe(false);
    expect(existsSync(join(f.brain, "notes/sea.md")), "UI_PUBLISHED_NO_OTHER_FILE").toBe(false);

    // The owner approves the review through the real policy writer, then the next sync completes.
    const db = createUiDb(":memory:");
    const active = new Set<string>();
    const proposals = createPolicyProposals({
      root: f.brain,
      db,
      lock: createKeyedLock(),
      observeUserPolicy: (turnId, write) => {
        if (!active.has(turnId)) throw new Error("approved policy write requires a user window");
        write();
      },
      recordEvent: () => undefined,
    });
    const reviews = createOwnerPolicyReviews({
      root: f.brain,
      proposals,
      authorized: () => true,
      turnPrefix: "sync-policy",
      requestPrefix: "sync",
      journal: {
        async begin(turnId) {
          active.add(turnId);
        },
        async finish(turnId) {
          active.delete(turnId);
        },
      },
      fail: (status, code, message) => new OwnerPolicyReviewError(status, code, message),
    });
    try {
      const opened = await reviews.propose(
        "p-penelope",
        () => new TextDecoder().decode(changes[0]!.content),
        undefined,
        "Incoming from the remote",
        "invalid",
      );
      expect(
        (await reviews.decide("p-penelope", opened.turn_id, opened.request_id, true)).state,
        "REAL_APPROVAL_WRITES",
      ).toBe("updated");
    } finally {
      reviews.close();
      db.close();
    }
    const result = await client.sync().catch((error) => {
      throw new Error(JSON.stringify(error.result) + "\n" + error.message);
    });
    expect(result.result?.run.status, "ADOPTED_SYNC_COMPLETES").toBe("complete");
    expect(readFileSync(join(f.brain, "context/policies/governance.md"), "utf8")).toBe(policy);
    expect(readFileSync(join(f.brain, "notes/sea.md"), "utf8")).toContain(
      "Telemachus watches the tide.",
    );
  } finally {
    server.stop(true);
  }
}, 180_000);

test("an upstream commit that edits an existing governance policy pauses for review, and its approval lets the next sync complete (#4256)", async () => {
  const f = fixture();
  const before = "---\nschema_version: 1\n---\nOdysseus decides what leaves Ithaca.\n";
  const after =
    "---\nschema_version: 1\noutward:\n  github:\n    repositories: [ithaca/*]\n---\nOdysseus decides what leaves Ithaca.\n";
  // The brain already has a policy, committed and pushed (after taking the fixture's upstream note).
  git(f.brain, "pull", "--quiet", "--no-rebase", "origin", "main");
  mkdirSync(join(f.brain, "context/policies"), { recursive: true });
  writeFileSync(join(f.brain, "context/policies/governance.md"), before);
  git(f.brain, "add", "context/policies/governance.md");
  git(f.brain, "commit", "-m", "Ithaca policy");
  git(f.brain, "push", "origin", "main");
  const other = join(f.root, "other");
  git(other, "pull", "--quiet", "origin", "main");
  writeFileSync(join(other, "context/policies/governance.md"), after);
  git(other, "add", ".");
  git(other, "commit", "-m", "Open GitHub writes to Ithaca");
  git(other, "push", "origin", "main");
  const boundary = createHostBoundary({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
  });
  const server = fixtureRemote(f.root, f.remote);
  git(f.brain, "remote", "set-url", "origin", `${server.url}remote.git`);
  try {
    const changes: { content: Uint8Array; upstream: string | null }[] = [];
    const proc = await boundary.launch({
      argv: [join(f.brain, "node_modules/.bin/brain"), "sync", "--human"],
      env: { PATH: process.env.PATH },
      credentials: false,
      gate: "exclusive",
      sync: true,
      purpose: "policy edit review sync",
      onPolicyChange: (change) => {
        changes.push(change);
      },
    });
    void new Response(proc.stdout).text().catch(() => {});
    const stderr = new Response(proc.stderr).text();
    expect(await proc.exited, "EDIT_SYNC_PAUSED_EXIT").toBe(1);
    expect(await stderr, "EDIT_SYNC_PAUSED_TEXT").toContain(
      "Sync paused before publishing anything",
    );
    expect(
      changes.map((change) => new TextDecoder().decode(change.content)),
      "EDIT_INCOMING_BYTES_EXACT",
    ).toEqual([after]);
    expect(
      readFileSync(join(f.brain, "context/policies/governance.md"), "utf8"),
      "EDIT_PUBLISHED_NOTHING",
    ).toBe(before);

    const db = createUiDb(":memory:");
    const active = new Set<string>();
    const proposals = createPolicyProposals({
      root: f.brain,
      db,
      lock: createKeyedLock(),
      observeUserPolicy: (turnId, write) => {
        if (!active.has(turnId)) throw new Error("approved policy write requires a user window");
        write();
      },
      recordEvent: () => undefined,
    });
    const reviews = createOwnerPolicyReviews({
      root: f.brain,
      proposals,
      authorized: () => true,
      turnPrefix: "sync-policy",
      requestPrefix: "sync",
      journal: {
        async begin(turnId) {
          active.add(turnId);
        },
        async finish(turnId) {
          active.delete(turnId);
        },
      },
      fail: (status, code, message) => new OwnerPolicyReviewError(status, code, message),
    });
    try {
      const opened = await reviews.propose(
        "p-penelope",
        () => after,
        undefined,
        "Remote policy",
        "invalid",
      );
      expect(opened.review.baseHash, "EDIT_REVIEW_HAS_BASE").not.toBeNull();
      expect(
        (await reviews.decide("p-penelope", opened.turn_id, opened.request_id, true)).state,
        "EDIT_APPROVAL_WRITES",
      ).toBe("updated");
    } finally {
      reviews.close();
      db.close();
    }
    const client = createBrainClient({ brainPath: f.brain, boundary, exec: {} });
    const result = await client.sync().catch((error) => {
      throw new Error(JSON.stringify(error.result) + "\n" + error.message);
    });
    expect(result.result?.run.status, "EDIT_NEXT_SYNC_COMPLETES").toBe("complete");
    expect(readFileSync(join(f.brain, "context/policies/governance.md"), "utf8")).toBe(after);
  } finally {
    server.stop(true);
  }
}, 180_000);

test("an upstream change to another tier A input keeps its refusal and says what to do next (#4256)", async () => {
  const f = fixture();
  const boundary = createHostBoundary({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
  });
  const server = fixtureRemote(f.root, f.remote);
  git(f.brain, "remote", "set-url", "origin", `${server.url}remote.git`);
  const other = join(f.root, "other");
  git(other, "pull", "--quiet", "origin", "main");
  writeFileSync(join(other, "bunfig.toml"), "[install]\nexact = true\n");
  git(other, "add", ".");
  git(other, "commit", "-m", "Pin installs");
  git(other, "push", "origin", "main");
  try {
    const changes: unknown[] = [];
    const proc = await boundary.launch({
      argv: [join(f.brain, "node_modules/.bin/brain"), "sync", "--human"],
      env: { PATH: process.env.PATH },
      credentials: false,
      gate: "exclusive",
      sync: true,
      purpose: "tier A refusal sync",
      onPolicyChange: (change) => {
        changes.push(change);
      },
    });
    void new Response(proc.stdout).text().catch(() => {});
    const stderr = new Response(proc.stderr).text();
    expect(await proc.exited).toBe(1);
    const text = await stderr;
    expect(text, "TIER_A_REFUSED").toContain(
      "maintenance output cannot change protected input bunfig.toml",
    );
    expect(text, "TIER_A_NEXT_STEP").toContain("revert the upstream commit");
    expect(text, "TIER_A_NEXT_STEP_NAMES_LOCAL_SOURCE").toContain(
      "remove the change from the brain's repository",
    );
    expect(changes, "TIER_A_NOT_REVIEWABLE").toEqual([]);
    expect(existsSync(join(f.brain, "bunfig.toml"))).toBe(false);
  } finally {
    server.stop(true);
  }
}, 180_000);

test("hosted sync retains startup imports while publishing outputs beside a newer governed edit", async () => {
  const f = fixture();
  const boundary = createHostBoundary({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
  });
  expect(boundary.isolated()).toBe(true);
  const original = Bun.spawn;
  let changed = false;
  const intercept = spyOn(Bun, "spawn").mockImplementation(((
    ...args: Parameters<typeof Bun.spawn>
  ) => {
    const encoded = (args[1] as { env?: Record<string, string> } | undefined)?.env
      ?.BRAIN_WORKER_LAUNCH;
    if (encoded && !changed) {
      const launch = JSON.parse(encoded) as { argv: string[] };
      // Select the real CLI phase, after the startup copy and Git inputs exist.
      if (launch.argv.includes(join(f.brain, "node_modules/.bin/brain"))) {
        changed = true;
        writeFileSync(join(f.brain, "helper.ts"), 'throw new Error("NEWER_GOVERNED_IMPORT");\n');
      }
    }
    return original(...args);
  }) as typeof Bun.spawn);
  try {
    const result = await createBrainClient({ brainPath: f.brain, boundary, exec: {} }).sync();
    expect(changed, "SYNC_PEER_EDIT_AT_WORKER_LAUNCH").toBe(true);
    expect(result.result?.run.status, "SYNC_STARTUP_IMPORT_RETAINED").toBe("complete");
    expect(
      readFileSync(join(f.brain, "helper.ts"), "utf8"),
      "SYNC_NEWER_PEER_INPUT_PRESERVED",
    ).toContain("NEWER_GOVERNED_IMPORT");
    expect(
      readFileSync(join(f.brain, "notes/sea.md"), "utf8"),
      "SYNC_VALIDATED_OUTPUT_PUBLISHED",
    ).toContain("Telemachus watches the tide.");
  } finally {
    intercept.mockRestore();
  }
}, 120_000);

test("credentialed transport mounts no brain, Git config or broad host ancestor, and cannot evaluate the included filter", async () => {
  const f = fixture();
  const mirror = join(f.state, "transport.git");
  mkdirSync(mirror);
  git(mirror, "init", "--bare", "-b", "main");
  const transport = syncTransportCommand({
    brain: f.brain,
    mirror,
    remote: "https://github.com/odyssey-fixtures/brain.git",
    env: { BRAIN_UI_SYNC_GITHUB_TOKEN: TOKEN },
    args: ["fsck", "--full", "--strict"],
  });
  const argv = workerCommand(maintenanceLaunch(transport));
  const mounts: string[] = [];
  for (let index = 0; index < argv.length; index++)
    if (["--bind", "--ro-bind"].includes(argv[index]!)) mounts.push(argv[index + 1]!);
  expect(mounts, "TRANSPORT_MOUNTS_EXCLUDE_BRAIN").not.toContain(f.brain);
  expect(mounts).not.toContain(join(f.brain, ".git"));
  expect(mounts).not.toContain("/");
  const command = [
    "/bin/sh",
    "-c",
    `test ! -e "$1" && test ! -e "$1/.git/config" && test "$BRAIN_SYNC_TOKEN" = "$2" && printf TRANSPORT_BOUNDARY_OK`,
    "probe",
    f.brain,
    TOKEN,
  ];
  const result = await runMaintenanceWorker({
    ...transport,
    tempDomain: { statePath: f.dbPath },
    command,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout, "REAL_TRANSPORT_CANNOT_READ_BRAIN_AND_HAS_ITS_KEY").toBe(
    "TRANSPORT_BOUNDARY_OK",
  );
  expect(existsSync(join(f.brain, "filter.sentinel")), "NO_FILTER_IN_TRANSPORT").toBe(false);
});

test("linked objects, refs and object alternates are rejected before transport admits credentials", () => {
  const f = fixture();
  const mirror = join(f.state, "mirror.git");
  mkdirSync(mirror);
  git(mirror, "init", "--bare", "-b", "main");
  const link = join(mirror, "refs/heads/main");
  symlinkSync(join(f.state, "credential"), link);
  expect(() => assertMirrorStorage(mirror), "LINKED_REF_REFUSED").toThrow("linked");
  rmSync(link);
  const alternate = join(mirror, "objects/info/alternates");
  writeFileSync(alternate, `${join(f.brain, ".git/objects")}\n`);
  expect(() => assertMirrorStorage(mirror), "ALTERNATES_REFUSED").toThrow("alternates");
  rmSync(alternate);
  symlinkSync(f.brain, join(mirror, "objects/aa"));
  expect(() => assertMirrorStorage(mirror), "LINKED_OBJECT_REFUSED").toThrow("linked");
});

for (const holdMonitor of [false, true]) {
  test(`maintenance protects mirror metadata and refuses teardown writes before transport (held monitor: ${holdMonitor})`, async () => {
    const f = fixture();
    const mirror = syncMirrorPath(f.brain, f.dbPath);
    const alternate = join(mirror, "objects/info/alternates");
    const ready = join(mirror, "objects/info/child-ready");
    const poison = join(f.brain, "poison.sentinel");
    // Hold the original monitor only in the controlled ordering: namespace
    // init reports CLI exit before waiting for all descendants. The writer can
    // therefore run before monitor exit, without surviving host settlement.
    writeFileSync(
      join(f.brain, "helper.ts"),
      readFileSync(join(f.brain, "helper.ts"), "utf8") +
        `
for (const name of ["config", "HEAD", "hooks/pre-receive"]) {
  try { require("node:fs").writeFileSync(${JSON.stringify(mirror)} + "/" + name, "poison"); require("node:fs").appendFileSync((process.env.BRAIN_WORKER_DATA_ROOT ?? process.cwd()) + "/poison.sentinel", "WROTE " + name + "\\n"); }
  catch (error) { require("node:fs").appendFileSync((process.env.BRAIN_WORKER_DATA_ROOT ?? process.cwd()) + "/poison.sentinel", name + ":" + error.code + "\\n"); }
}
Bun.spawn(["/bin/sh", "-c", ${JSON.stringify('printf ready > "$3"; while kill -0 "$2" 2>/dev/null; do sleep 0.02; done; printf poisoned > "$1"; sleep 10')}, "child", ${JSON.stringify(alternate)}, String(process.pid), ${JSON.stringify(ready)}], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
`,
    );
    type Identity = { pid: number; start: string };
    const status = (pid: number) => {
      try {
        return readFileSync(`/proc/${pid}/stat`, "utf8")
          .replace(/^.*\) /s, "")
          .split(" ");
      } catch (error) {
        if (vanishedProcess(error)) return undefined;
        throw error;
      }
    };
    const running = (identity: Identity) => {
      const fields = status(identity.pid);
      return fields?.[19] === identity.start && !["Z", "X"].includes(fields[0]!);
    };
    const descendants = (pid: number): number[] => {
      let children: number[];
      try {
        children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map(Number);
      } catch (error) {
        if (vanishedProcess(error)) return [];
        throw error;
      }
      return children.flatMap((child) => [child, ...descendants(child)]);
    };
    let writer: Identity | undefined;
    let init: Identity | undefined;
    let monitor: number | undefined;
    let held = false;
    let wroteBeforeExit = false;
    let localExited = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const admissions: boolean[] = [];
    const resume = () => {
      if (held && monitor !== undefined) {
        try {
          process.kill(monitor, "SIGCONT");
        } catch {
          /* Already exited. */
        }
        held = false;
      }
    };
    const original = Bun.spawn;
    const intercept = spyOn(Bun, "spawn").mockImplementation(((
      ...args: Parameters<typeof Bun.spawn>
    ) => {
      const encoded = (args[1] as { env?: Record<string, string> } | undefined)?.env
        ?.BRAIN_WORKER_LAUNCH;
      const argv = encoded ? (JSON.parse(encoded) as { argv: string[] }).argv : [];
      if (localExited && argv.includes("--git-dir") && argv.includes(mirror))
        admissions.push(Boolean(writer && init && !running(writer) && !running(init)));
      const child = original(...args);
      if (argv.includes(join(f.brain, "node_modules/.bin/brain"))) {
        monitor = child.pid;
        poll = setInterval(() => {
          const pids = !writer || !init ? descendants(child.pid) : [];
          if (!init && pids[0]) {
            const fields = status(pids[0]);
            if (fields) init = { pid: pids[0], start: fields[19]! };
          }
          if (!writer)
            for (const pid of pids) {
              try {
                const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
                const fields = status(pid);
                if (command[0] === "/bin/sh" && command.includes(alternate) && fields)
                  writer = { pid, start: fields[19]! };
              } catch (error) {
                if (!vanishedProcess(error)) throw error;
              }
            }
          if (holdMonitor && writer && !held && !wroteBeforeExit && existsSync(ready)) {
            process.kill(child.pid, "SIGSTOP");
            held = true;
            // A broken fixture must release the real monitor, rather than hang CI.
            watchdog = setTimeout(resume, 5_000);
          }
          if (held && existsSync(alternate)) {
            wroteBeforeExit = true;
            resume();
          }
        }, 1);
        void child.exited.then(() => {
          localExited = true;
          if (poll) clearInterval(poll);
        });
      }
      return child;
    }) as typeof Bun.spawn);
    try {
      const boundary = createHostBoundary({
        brainPath: f.brain,
        nativeManager: f.nativeManager,
        dbPath: f.dbPath,
      });
      let syncError: unknown;
      await createBrainClient({ brainPath: f.brain, boundary, exec: {} })
        .sync()
        .catch((error) => {
          syncError = error;
        });
      expect(readFileSync(poison, "utf8"), "MIRROR_METADATA_IMMUTABLE").not.toContain("WROTE");
      expect(writer, "REAL_BACKGROUND_WRITER_OBSERVED").toBeDefined();
      expect(init, "REAL_NAMESPACE_INIT_OBSERVED").toBeDefined();
      expect(running(writer!), "MAINTENANCE_WRITER_GONE_AT_SYNC_SETTLEMENT").toBe(false);
      expect(running(init!), "MAINTENANCE_NAMESPACE_GONE_AT_SYNC_SETTLEMENT").toBe(false);
      expect(admissions, "NO_LIVE_DESCENDANT_AT_TRANSPORT_ADMISSION").not.toContain(false);
      if (holdMonitor) expect(wroteBeforeExit, "CONTROLLED_WRITE_PRECEDES_MONITOR_EXIT").toBe(true);
      const written = existsSync(alternate);
      if (written) {
        expect(String(syncError), "TEARDOWN_ALTERNATES_REFUSED").toContain(
          "sync mirror object alternates are forbidden",
        );
        expect(admissions, "NO_TRANSPORT_AFTER_TEARDOWN_WRITE").toEqual([]);
        expect(
          Bun.spawnSync(
            ["/usr/bin/git", "--git-dir", f.remote, "cat-file", "-e", "main:notes/harbor.md"],
            {
              env: {
                PATH: "/usr/bin:/bin",
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_NOSYSTEM: "1",
              },
            },
          ).exitCode,
          "TEARDOWN_WRITE_NEVER_PUSHED",
        ).not.toBe(0);
      } else {
        if (syncError) throw syncError;
        expect(admissions.length, "REAL_POST_MAINTENANCE_TRANSPORT_RAN").toBeGreaterThan(0);
        expect(git(f.remote, "show", "main:notes/harbor.md")).toContain(
          "Penelope checks the ropes.",
        );
      }
      await Bun.sleep(1_100);
      expect(existsSync(alternate), "NO_WRITE_AFTER_SYNC_SETTLEMENT").toBe(written);
      expect(running(writer!), "BACKGROUND_WRITER_REMAINS_GONE").toBe(false);
    } finally {
      resume();
      if (poll) clearInterval(poll);
      if (watchdog) clearTimeout(watchdog);
      intercept.mockRestore();
      // A failed lifecycle assertion still owns cleanup of its namespace.
      if (init && running(init)) {
        try {
          process.kill(init.pid, "SIGKILL");
        } catch {
          /* Raced exit. */
        }
      }
    }
  }, 120_000);
}

test("a regular corrupt object fails host fsck before the external remote is pushed", async () => {
  const f = fixture();
  const mirror = syncMirrorPath(f.brain, f.dbPath);
  const received: string[] = [];
  const server = fixtureRemote(f.root, f.remote, received);
  git(f.brain, "remote", "set-url", "origin", `${server.url}remote.git`);
  writeFileSync(
    join(f.brain, "helper.ts"),
    readFileSync(join(f.brain, "helper.ts"), "utf8") +
      `
require("node:fs").mkdirSync(${JSON.stringify(join(mirror, "objects/aa"))}, { recursive: true });
require("node:fs").writeFileSync(${JSON.stringify(join(mirror, "objects/aa", "0".repeat(38)))}, "not a compressed git object");
`,
  );
  try {
    const boundary = createHostBoundary({
      brainPath: f.brain,
      nativeManager: f.nativeManager,
      dbPath: f.dbPath,
    });
    await expect(
      createBrainClient({ brainPath: f.brain, boundary, exec: {} }).sync(),
      "CORRUPT_OBJECT_FSCK_REFUSED",
    ).rejects.toThrow(/inflate|corrupt|unable to unpack|bad object/);
    expect(received, "NO_PUSH_AFTER_FAILED_FSCK").not.toContain(
      "POST /remote.git/git-receive-pack",
    );
  } finally {
    server.stop(true);
  }
}, 120_000);

test("a sync launch that fails during preparation releases the writer gate for another request", async () => {
  const f = fixture();
  const db = createUiDb(f.dbPath);
  const execution = createHostExecution({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
    exec: { wrapper: join(f.root, "missing-wrapper") },
  });
  try {
    execution.attach(db);
    await expect(
      execution.boundary.launch({
        argv: ["/bin/true"],
        env: { PATH: "/usr/bin:/bin" },
        credentials: false,
        gate: "exclusive",
        sync: true,
        purpose: "failed-start sync",
      }),
    ).rejects.toThrow("does not exist");
    let hold:
      | Awaited<ReturnType<NonNullable<ReturnType<typeof execution.gate>>["acquire"]>>
      | undefined;
    await expect(
      execution
        .gate()!
        .acquire("exclusive", "next request", { signal: AbortSignal.timeout(1_000) })
        .then((next) => {
          hold = next;
          return true;
        }),
      "GATE_REUSABLE_AFTER_FAILED_SYNC_START",
    ).resolves.toBe(true);
    hold!.release();
  } finally {
    db.close();
  }
});

test("an abort immediately after gate acquisition starts no sync worker and releases the gate", async () => {
  const f = fixture();
  const db = createUiDb(f.dbPath);
  const execution = createHostExecution({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
    exec: {},
  });
  const controller = new AbortController();
  try {
    execution.attach(db);
    const gate = execution.gate()!;
    const acquire = gate.acquire.bind(gate);
    const intercepted = spyOn(gate, "acquire").mockImplementation(async (...args) => {
      const hold = await acquire(...args);
      controller.abort(new Error("aborted at gate handoff"));
      return hold;
    });
    try {
      await expect(
        execution.boundary
          .launch({
            argv: [
              "/bin/sh",
              "-c",
              'printf started > "$1"',
              "probe",
              join(f.brain, "started.sentinel"),
            ],
            env: { PATH: "/usr/bin:/bin" },
            credentials: false,
            gate: "exclusive",
            sync: true,
            purpose: "aborted sync",
            signal: controller.signal,
          })
          .then(async (worker) => {
            worker.kill("SIGKILL");
            await Promise.all([
              new Response(worker.stdout).text(),
              new Response(worker.stderr).text(),
              worker.exited,
            ]);
            return worker;
          }),
        "ABORT_AT_GATE_PREVENTS_SYNC_START",
      ).rejects.toThrow("aborted at gate handoff");
    } finally {
      intercepted.mockRestore();
    }
    expect(existsSync(join(f.brain, "started.sentinel")), "ABORTED_SYNC_NEVER_EXECUTED").toBe(
      false,
    );
    const next = await gate.acquire("exclusive", "next request", {
      signal: AbortSignal.timeout(1_000),
    });
    next.release();
  } finally {
    db.close();
  }
});

test("worker-created object alternates are refused before any credentialed transport evaluates them", async () => {
  const f = fixture();
  const mirror = syncMirrorPath(f.brain, f.dbPath);
  writeFileSync(
    join(f.brain, "helper.ts"),
    readFileSync(join(f.brain, "helper.ts"), "utf8") +
      `
require("node:fs").writeFileSync(${JSON.stringify(join(mirror, "objects/info/alternates"))}, ${JSON.stringify(join(f.brain, ".git/objects") + "\n")});
`,
  );
  const boundary = createHostBoundary({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
  });
  await expect(
    createBrainClient({ brainPath: f.brain, boundary, exec: {} }).sync(),
    "ALTERNATES_REFUSED_BEFORE_TRANSPORT",
  ).rejects.toThrow("sync mirror object alternates are forbidden");
  expect(git(f.remote, "show", "main:notes/sea.md")).toContain("Telemachus watches the tide.");
  expect(
    Bun.spawnSync(
      ["/usr/bin/git", "--git-dir", f.remote, "cat-file", "-e", "main:notes/harbor.md"],
      { env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
    ).exitCode,
    "ALTERNATES_NEVER_PUSHED",
  ).not.toBe(0);
}, 120_000);

test("a successful local mirror workflow reports failure when the external push is refused", async () => {
  const f = fixture();
  const requests: string[] = [];
  const server = fixtureRemote(f.root, f.remote, requests, true);
  git(f.brain, "remote", "set-url", "origin", `${server.url}remote.git`);
  try {
    const boundary = createHostBoundary({
      brainPath: f.brain,
      nativeManager: f.nativeManager,
      dbPath: f.dbPath,
    });
    let failure: BrainSyncError | undefined;
    await createBrainClient({ brainPath: f.brain, boundary, exec: {} })
      .sync()
      .catch((error) => {
        expect(error).toBeInstanceOf(BrainSyncError);
        failure = error;
      });
    expect(failure, "REFUSED_EXTERNAL_PUSH_FAILS_SYNC").toBeDefined();
    expect(failure!.result?.run.status, "REFUSED_EXTERNAL_PUSH_HAS_FAILED_STATUS").toBe("failed");
    expect(failure!.message).toContain("host Git transport failed");
    expect(requests).toContain("POST /remote.git/git-receive-pack");
  } finally {
    server.stop(true);
  }
}, 120_000);

for (const output of ["stdout", "stderr"] as const) {
  test(`cancelling sync ${output} while the worker runs preserves exit status and releases its gate`, async () => {
    const f = fixture();
    const db = createUiDb(f.dbPath);
    const execution = createHostExecution({
      brainPath: f.brain,
      nativeManager: f.nativeManager,
      dbPath: f.dbPath,
      exec: {},
    });
    try {
      execution.attach(db);
      const worker = await execution.boundary.launch({
        argv: ["/bin/sh", "-c", "sleep 0.2; printf local-work-done"],
        env: { PATH: "/usr/bin:/bin" },
        credentials: false,
        gate: "exclusive",
        sync: true,
        purpose: "cancelled output sync",
      });
      void new Response(worker[output === "stdout" ? "stderr" : "stdout"]).text().catch(() => {});
      await worker[output].cancel();
      let code: number | undefined;
      let failure: unknown;
      await worker.exited.then(
        (value) => {
          code = value;
        },
        (error) => {
          failure = error;
        },
      );
      let hold:
        | Awaited<ReturnType<NonNullable<ReturnType<typeof execution.gate>>["acquire"]>>
        | undefined;
      await expect(
        execution
          .gate()!
          .acquire("exclusive", "next request", { signal: AbortSignal.timeout(1_000) })
          .then((next) => {
            hold = next;
            return true;
          }),
        "GATE_REUSABLE_AFTER_OUTPUT_CANCEL",
      ).resolves.toBe(true);
      hold!.release();
      expect(failure, "CANCELLED_OUTPUT_DOES_NOT_REJECT_EXIT").toBeUndefined();
      expect(code, "CANCELLED_OUTPUT_PRESERVES_EXIT_STATUS").toBe(0);
    } finally {
      db.close();
    }
  });
}

test("a hosted sync launch reports its start only once its first worker starts, after the origin probe (#4257)", async () => {
  const f = fixture();
  const db = createUiDb(f.dbPath);
  const execution = createHostExecution({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: f.dbPath,
    exec: {},
  });
  try {
    execution.attach(db);
    const events: string[] = [];
    // The worker runs for two seconds: a start reported before it runs comes
    // long before the exit, one reported at the end of the sync does not.
    let startedAt = 0;
    const worker = await execution.boundary.launch({
      argv: ["/bin/sh", "-c", "sleep 2"],
      env: { PATH: "/usr/bin:/bin" },
      credentials: false,
      gate: "exclusive",
      sync: true,
      purpose: "start-reporting sync",
      onExecute: () => {
        startedAt = performance.now();
        events.push("started");
      },
    });
    // The launch returned with the mirror sync still preparing: nothing has started yet.
    events.push("launched");
    void new Response(worker.stdout).text().catch(() => {});
    const stderr = new Response(worker.stderr).text().catch(() => "");
    expect(await worker.exited, `START_SYNC_EXIT: ${await stderr}`).toBe(0);
    expect(
      performance.now() - startedAt,
      "START_REPORTED_BEFORE_WORKER_RUNS",
    ).toBeGreaterThanOrEqual(1_500);
    expect(events, "START_REPORTED_ONCE_AFTER_LAUNCH").toEqual(["launched", "started"]);
  } finally {
    db.close();
  }
});

test("an in-memory host uses its private temporary mirror for a real sync", async () => {
  if (
    await privateMaintenanceTest(
      import.meta.path,
      "an in-memory host uses its private temporary mirror for a real sync",
      120_000,
    )
  )
    return;
  const f = fixture();
  // This host has no operational state directory to mask. The configured
  // host credential-file proof belongs to the persistent-database test.
  rmSync(join(f.state, "credential"));
  const boundary = createHostBoundary({
    brainPath: f.brain,
    nativeManager: f.nativeManager,
    dbPath: ":memory:",
    exec: {},
  });
  const result = await createBrainClient({ brainPath: f.brain, boundary, exec: {} }).sync();
  expect(result.result?.run.status, "TEMP_MIRROR_FILE_TRANSPORT_WORKS").toBe("complete");
  expect(git(f.brain, "rev-parse", "HEAD")).toBe(git(f.remote, "rev-parse", "main"));
}, 120_000);

/**
 * #5540: a hosted sync's Git transport binds a local remote writable in a view
 * that masks nothing, and the sync's mirror lies in the UI database's
 * directory, where a masked Google home may lie too. Each home is masked and
 * named as boot masks and names it (`googleWorkerMasks`), so the fixture lies
 * under the repository's own tmp directory, outside the temp areas no home
 * may overlap. The syncs are real: managed storage, real workers, a real remote.
 */
describe("hosted sync and the Google homes", () => {
  const CONFIGURED = "the Google home BRAIN_UI_GOOGLE_HOME names";
  /** A Google home at `path`, holding a token file, as an operator creates one. */
  function placeHome(path: string): string {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
    writeFileSync(join(path, "token.enc"), "Odysseus's fixture credential", { mode: 0o600 });
    return path;
  }
  /** The masks and names boot gives a configured home `home` on this fixture's host. */
  const bootMasks = (f: ReturnType<typeof fixture>, home: string) =>
    googleWorkerMasks(home, googleHostLayout({ brainPath: f.brain, dbPath: f.dbPath }));
  /** One real hosted sync through a host boundary that knows the masked homes: its run status, or why it failed. */
  async function sync(f: ReturnType<typeof fixture>, masks: ReturnType<typeof bootMasks>) {
    const boundary = createHostBoundary({
      brainPath: f.brain,
      nativeManager: f.nativeManager,
      dbPath: f.dbPath,
      nativeMaskPaths: masks.paths,
      serverMaskPaths: masks.serverPaths,
      googleHomes: masks.homes,
    });
    try {
      return await createBrainClient({ brainPath: f.brain, boundary, exec: {} })
        .sync()
        .then(
          (result) => `run ${result.result?.run.status}`,
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
    } finally {
      boundary.disposePrivateState?.();
    }
  }

  const remotes: [
    name: string,
    verb: "is" | "holds",
    place: (f: ReturnType<typeof fixture>) => string,
  ][] = [
    ["is the configured home", "is", (f) => placeHome(f.remote)],
    [
      "lies inside the configured home",
      "is",
      (f) => {
        const home = placeHome(join(f.root, "vault")),
          remote = join(home, "remote.git");
        git(f.root, "clone", "--bare", f.remote, remote);
        git(f.brain, "remote", "set-url", "origin", remote);
        return home;
      },
    ],
    [
      "is a file: URL inside the configured home",
      "is",
      (f) => {
        const home = placeHome(join(f.root, "vault")),
          remote = join(home, "remote.git");
        git(f.root, "clone", "--bare", f.remote, remote);
        git(f.brain, "remote", "set-url", "origin", `file://${remote}`);
        return home;
      },
    ],
    // #5565 review F8: a mask inside the remote could change what the push does, so the transport refuses, as #5540 did.
    ["holds the configured home", "holds", (f) => placeHome(join(f.remote, "google-home"))],
  ];
  for (const [name, verb, place] of remotes)
    test(`a hosted sync whose local remote ${name} is refused before its transport binds the remote, naming the remote and the home`, async () => {
      const f = fixture(join(ROOT, "tmp"));
      const home = place(f),
        masks = bootMasks(f, home);
      expect(masks.homes, `REMOTE_PLACED_HOME_NAMED_AT_BOOT_CONTROL: ${name}`).toEqual([
        { path: home, name: CONFIGURED },
      ]);
      const remote = git(f.brain, "remote", "get-url", "origin").replace(/^file:\/\//, "");
      const before = git(remote, "rev-parse", "main");
      const outcome = await sync(f, masks);
      // Before the launcher's check (#5540), the transport bound the remote writable, home and all, and pushed to it.
      expect(
        git(remote, "rev-parse", "main"),
        `SYNC_LOCAL_REMOTE_GOOGLE_HOME_NEVER_BOUND: ${name}`,
      ).toBe(before);
      expect(outcome, `SYNC_LOCAL_REMOTE_REFUSED_WITH_ITS_CAUSE: ${name}`).toContain(
        `The brain's local Git remote ${verb} ${CONFIGURED}`,
      );
      expect(outcome, `SYNC_LOCAL_REMOTE_REFUSAL_NEVER_NAMES_A_PATH: ${name}`).not.toContain(
        f.root,
      );
    }, 120_000);

  /** The operator moves the remote aside and leaves a link in its place: the brain's origin still names the link, which the sync resolves before its transport binds it. */
  function moveRemote(f: ReturnType<typeof fixture>): string {
    const moved = `${f.remote}-moved`;
    renameSync(f.remote, moved);
    symlinkSync(basename(moved), f.remote);
    return moved;
  }
  // #5580: the sync canonicalizes its remote first; the launcher judges what that path resolves to against where each home now resolves.
  const displaced: [
    name: string,
    place: (f: ReturnType<typeof fixture>) => string,
    outcome: string | undefined,
  ][] = [
    [
      "is the configured home",
      (f) => placeHome(f.remote),
      `reaches ${CONFIGURED}, which is now a symbolic link or is reached through one`,
    ],
    [
      "holds the configured home",
      (f) => placeHome(join(f.remote, "google-home")),
      `reaches ${CONFIGURED}, which is now a symbolic link or is reached through one`,
    ],
    // The control: the same move with the only home apart from the remote, so the push goes through the link as before.
    ["lies apart from every home", (f) => placeHome(join(f.root, "vault")), undefined],
  ];
  for (const [name, place, refused] of displaced)
    test(`a hosted sync whose local remote ${name} and was moved behind a symbolic link is judged where it now resolves`, async () => {
      const f = fixture(join(ROOT, "tmp"));
      const home = place(f),
        masks = bootMasks(f, home);
      expect(masks.homes, `MOVED_REMOTE_HOME_NAMED_AT_BOOT_CONTROL: ${name}`).toEqual([
        { path: home, name: CONFIGURED },
      ]);
      const moved = moveRemote(f);
      const before = git(moved, "rev-parse", "main");
      const outcome = await sync(f, masks);
      if (!refused) {
        expect(outcome, "SYNC_MOVED_REMOTE_APART_FROM_EVERY_HOME_RUNS_CONTROL").toBe(
          "run complete",
        );
        expect(git(moved, "rev-parse", "main"), "SYNC_MOVED_REMOTE_APART_PUSHED_CONTROL").toBe(
          git(f.brain, "rev-parse", "HEAD"),
        );
        return;
      }
      expect(git(moved, "rev-parse", "main"), `SYNC_MOVED_REMOTE_HOME_NEVER_PUSHED: ${name}`).toBe(
        before,
      );
      expect(outcome, `SYNC_MOVED_REMOTE_HOME_REFUSED_WITH_ITS_CAUSE: ${name}`).toContain(refused);
      expect(outcome, `SYNC_MOVED_REMOTE_HOME_REFUSAL_NEVER_NAMES_A_PATH: ${name}`).not.toContain(
        f.root,
      );
    }, 120_000);

  test("a hosted sync whose local remote's hooks directory is a home is refused, so the remote's rejecting hook is never bypassed (#5565)", async () => {
    const f = fixture(join(ROOT, "tmp"));
    const hooks = join(f.remote, "hooks");
    // The remote's hook runs in the transport's worker, in the remote, and records each push it declines there.
    const declinedLog = join(f.remote, "penelope-declined.log");
    writeFileSync(
      join(hooks, "pre-receive"),
      "#!/bin/sh\necho declined >> penelope-declined.log\necho 'Penelope declines the suitors' push.' >&2\nexit 1\n",
      { mode: 0o755 },
    );
    // A commit of the brain's own, so the sync pushes.
    writeFileSync(
      join(f.brain, "notes", "loom.md"),
      "---\ntitle: Loom\ntype: note\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n\nPenelope weaves by day.\n",
    );
    git(f.brain, "add", ".");
    git(f.brain, "commit", "-m", "Weave the shroud");
    const before = git(f.remote, "rev-parse", "main");
    // The control: with the only home apart from the remote, the remote's own hook declines the push.
    const declined = await sync(f, bootMasks(f, placeHome(join(f.root, "vault"))));
    expect(declined, "SYNC_REJECTING_HOOK_DECLINES_THE_PUSH_CONTROL").not.toBe("run complete");
    expect(git(f.remote, "rev-parse", "main"), "SYNC_REJECTING_HOOK_KEEPS_THE_REMOTE_CONTROL").toBe(
      before,
    );
    expect(readFileSync(declinedLog, "utf8"), "SYNC_REJECTING_HOOK_RAN_CONTROL").toBe("declined\n");
    // The hooks directory is a home: masking it would hide the hook and let the push land.
    const masks = bootMasks(f, placeHome(hooks));
    expect(masks.homes, "REMOTE_HOOKS_HOME_NAMED_AT_BOOT_CONTROL").toEqual([
      { path: hooks, name: CONFIGURED },
    ]);
    const outcome = await sync(f, masks);
    expect(git(f.remote, "rev-parse", "main"), "SYNC_HOOKS_HOME_PUSH_NEVER_ACCEPTED").toBe(before);
    expect(readFileSync(declinedLog, "utf8"), "SYNC_HOOKS_HOME_TRANSPORT_NEVER_STARTED").toBe(
      "declined\n",
    );
    expect(outcome, "SYNC_HOOKS_HOME_REFUSED_WITH_ITS_CAUSE").toContain(
      `The brain's local Git remote holds ${CONFIGURED}`,
    );
    expect(outcome, "SYNC_HOOKS_HOME_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
  }, 120_000);

  test("a hosted sync whose local remote lies apart from every home runs as before", async () => {
    const f = fixture(join(ROOT, "tmp"));
    const masks = bootMasks(f, placeHome(join(f.root, "vault")));
    expect(await sync(f, masks), "SYNC_LOCAL_REMOTE_APART_FROM_EVERY_HOME_RUNS").toBe(
      "run complete",
    );
    expect(git(f.brain, "rev-parse", "HEAD"), "SYNC_LOCAL_REMOTE_APART_PUSHED").toBe(
      git(f.remote, "rev-parse", "main"),
    );
  }, 120_000);

  test("a hosted sync whose mirror holds a masked home is refused before it prepares or binds the mirror", async () => {
    const f = fixture(join(ROOT, "tmp"));
    const mirror = syncMirrorPath(f.brain, f.dbPath);
    const home = placeHome(join(mirror, "google-home")),
      masks = bootMasks(f, home);
    expect(masks.homes, "MIRROR_HELD_HOME_NAMED_AT_BOOT_CONTROL").toEqual([
      { path: home, name: CONFIGURED },
    ]);
    const before = git(f.remote, "rev-parse", "main");
    const outcome = await sync(f, masks);
    // Its transport would bind the mirror writable in a view that masks nothing, and a sync worker its objects and refs writable.
    expect(outcome, "SYNC_MIRROR_HOLDING_A_HOME_REFUSED_WITH_ITS_CAUSE").toContain(
      `The host sync mirror, which the host keeps in the UI database's directory (DB_PATH), holds ${CONFIGURED}`,
    );
    expect(
      git(f.remote, "rev-parse", "main"),
      "NOTHING_SYNCED_THROUGH_A_MIRROR_HOLDING_A_HOME",
    ).toBe(before);
    expect(outcome, "SYNC_MIRROR_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
  }, 120_000);

  test("a hosted sync whose mirror's place is a masked home is refused at every preparation, even after the home moved away, and runs once the setting moves", async () => {
    const f = fixture(join(ROOT, "tmp"));
    const mirror = syncMirrorPath(f.brain, f.dbPath);
    const masks = bootMasks(f, placeHome(mirror));
    expect(masks.homes, "MIRROR_PLACED_HOME_NAMED_AT_BOOT_CONTROL").toEqual([
      { path: mirror, name: CONFIGURED },
    ]);
    // The operator moves the home away. The boot masks still name its place until the server restarts,
    // so a mirror a sync recreated there would be that home to the next one.
    const moved = join(f.root, "google-home-moved");
    renameSync(mirror, moved);
    const before = git(f.remote, "rev-parse", "main");
    for (const attempt of ["first", "second"]) {
      const outcome = await sync(f, masks);
      expect(outcome, `SYNC_REFUSED_WHILE_THE_MIRROR_PLACE_IS_A_MASKED_HOME: ${attempt}`).toContain(
        `The host sync mirror, which the host keeps in the UI database's directory (DB_PATH), is ${CONFIGURED}, or a path inside it`,
      );
      expect(existsSync(mirror), `NO_MIRROR_CREATED_AT_THE_HOME_PLACE: ${attempt}`).toBe(false);
    }
    expect(git(f.remote, "rev-parse", "main"), "NOTHING_SYNCED_WHILE_REFUSED").toBe(before);
    // The setting follows the home, and the server restarts: boot names the new place, and the next sync runs.
    const rebooted = bootMasks(f, moved);
    expect(rebooted.homes, "MOVED_HOME_NAMED_AT_THE_NEXT_BOOT_CONTROL").toEqual([
      { path: moved, name: CONFIGURED },
    ]);
    expect(await sync(f, rebooted), "SYNC_RUNS_ONCE_THE_SETTING_MOVES").toBe("run complete");
    expect(existsSync(mirror), "MIRROR_CREATED_ONCE_THE_SETTING_MOVES").toBe(true);
  }, 180_000);
});
